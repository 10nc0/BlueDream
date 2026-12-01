'use strict';

const axios = require('axios');
const logger = require('./logger');
const { orderedDelivery, deliveryContext } = require('./ordered-inpipe');
const { retryDiscord } = require('./discord-retry');
const {createHash}=require('node:crypto');

const MESSAGE_CHUNK_SIZE = 3800;

function freezeDiscordPayloads(stage,create) {
    const context=deliveryContext.getStore();
    return context?.row.delivery_state.flow===2
        ? context.memo('discordChunks',create,stage) : create();
}

function splitMessageIntoChunks(text, chunkSize = MESSAGE_CHUNK_SIZE) {
    if (text.length <= chunkSize) {
        return [text];
    }
    
    const chunks = [];
    let remaining = text;
    
    while (remaining.length > 0) {
        if (remaining.length <= chunkSize) {
            chunks.push(remaining);
            break;
        }
        
        let splitIndex = remaining.lastIndexOf('\n', chunkSize);
        if (splitIndex === -1 || splitIndex < chunkSize * 0.5) {
            splitIndex = remaining.lastIndexOf(' ', chunkSize);
            if (splitIndex === -1 || splitIndex < chunkSize * 0.5) {
                splitIndex = chunkSize;
            }
        }
        
        chunks.push(remaining.substring(0, splitIndex));
        remaining = remaining.substring(splitIndex).trimStart();
    }
    
    return chunks;
}

async function postPayloadToWebhook(url, payload, options = {}) {
    if (!url) throw new Error('Webhook URL required');
    const context=deliveryContext.getStore();
    const modern=context?.row.delivery_state.flow===2;
    const post=(body,headers={})=>{
        if(context?.lost || context?.signal?.aborted)
            throw Object.assign(new Error('Publication authority expired'),{code:'INPIPE_FENCED'});
        return axios.post(url,body,{headers,
            timeout:modern ? (options.mediaBuffer || options.isMedia ? 15000:5000):45000,
            signal:context?.signal,maxBodyLength:27*1024*1024});
    };
    
    try {
        let response;
        
        if (options.mediaBuffer) {
            const FormData = require('form-data');
            const form = new FormData();
            form.append('files[0]', options.mediaBuffer, {
                filename: options.mediaFilename || 'attachment',
                contentType: options.mediaContentType || 'application/octet-stream'
            });
            form.append('payload_json', JSON.stringify(payload));
            response = await post(form,form.getHeaders());
        } 
        else if (options.isMedia && options.mediaBufferId && options.tenantSchema && options.pool) {
            const mediaClient = await options.pool.connect();
            try {
                const mediaResult = await mediaClient.query(`
                    SELECT media_data, media_type, filename 
                    FROM ${options.tenantSchema}.media_buffer 
                    WHERE id = $1
                `, [options.mediaBufferId]);
                
                if (mediaResult.rows.length === 0) {
                    throw new Error(`Media buffer ID ${options.mediaBufferId} not found`);
                }
                
                const { media_data, media_type, filename } = mediaResult.rows[0];
                const FormData = require('form-data');
                const form = new FormData();
                form.append('file', media_data, {
                    filename: filename,
                    contentType: media_type
                });
                form.append('payload_json', JSON.stringify(payload));
                response = await post(form,form.getHeaders());
            } finally {
                mediaClient.release();
            }
        }
        else {
            response = await post(payload);
        }
        
        return response;
    } catch (error) {
        logger.error({ err: error }, '❌ Webhook POST failed');
        throw error;
    }
}

function createSendToLedger(pool, fallbackWebhookUrl) {
    return async function sendToLedger(payload, options = {}, book = null) {
        let ledgerUrl = book?.output_01_url;
        
        if (!ledgerUrl || !ledgerUrl.trim()) {
            ledgerUrl = fallbackWebhookUrl;
        }
        
        if (!ledgerUrl) {
            if (deliveryContext.getStore()) throw Object.assign(new Error('Ledger destination missing'), { code: 'INPIPE_HELD' });
            logger.debug('📌 Output #01: no ledger configured — skipping');
            return null;
        }

        try {
            const output = options.output;
            const destinationType = output?.type || 'unknown';
            const destinationId = output?.type === 'thread' ? output?.thread_id : output?.channel_id;
            
            logger.debug({ destinationType, destinationId: destinationId || null }, '📌 Output #01 routing');
            
            const url = new URL(ledgerUrl);
            url.searchParams.set('wait', 'true');
            
            if (output?.type === 'thread' && output?.thread_id) {
                url.searchParams.set('thread_id', output.thread_id);
                logger.debug({ threadId: output.thread_id }, '📌 Output #01 targeting thread');
            } else if (output?.type === 'channel') {
                logger.debug({ channelId: output.channel_id }, '📌 Output #01 targeting channel');
            }

            // Chunk content at Discord's 2 000-char webhook limit.
            // Media options pass through on the first chunk only; subsequent
            // chunks are plain text so Discord doesn't reject them for size.
            const stage=options.orderedStage || 'ledger';
            const chunks = await freezeDiscordPayloads(stage,()=>splitMessageIntoChunks(payload.content || '',2000)
                .map((content,i)=>({...payload,content,embeds:i===0?payload.embeds:[]})));
            let response;
            for (let i = 0; i < chunks.length; i++) {
                const chunkPayload = chunks[i];
                const chunkOptions = i === 0
                    ? { mediaBuffer: options.mediaBuffer, mediaFilename: options.mediaFilename, mediaContentType: options.mediaContentType, isMedia: options.isMedia, mediaBufferId: options.mediaBufferId, tenantSchema: options.tenantSchema, pool }
                    : { tenantSchema: options.tenantSchema, pool };
                const send=()=>postPayloadToWebhook(url.toString(),chunkPayload,chunkOptions);
                response = await orderedDelivery(`${stage}:chunk:${i}`,
                    () => deliveryContext.getStore()?.row.delivery_state.flow===2 ? send():retryDiscord(send),
                    { requireReceipt: true,
                        destination:`discord:${createHash('sha256').update(ledgerUrl).digest('hex')}` });
            }

            const _deliveredTo = (output?.type === 'thread' && output?.thread_id)
                ? `thread:${output.thread_id}`
                : (output?.channel_id ? `channel:${output.channel_id}` : 'channel');
            logger.info({ deliveredTo: _deliveredTo, chunks: chunks.length }, '📌 Output #01 (Ledger) delivered');
            return response?.data?.channel_id || null;
        } catch (error) {
            logger.error({ err: error, urlPrefix: ledgerUrl?.substring(0, 50) }, '❌ Output #01 failed');
            if (deliveryContext.getStore()) throw error;
            return null;
        }
    };
}

module.exports = {
    MESSAGE_CHUNK_SIZE,
    splitMessageIntoChunks,
    freezeDiscordPayloads,
    postPayloadToWebhook,
    createSendToLedger
};
