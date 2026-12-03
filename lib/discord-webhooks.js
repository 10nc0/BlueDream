'use strict';

const axios = require('axios');
const logger = require('./logger');
const { orderedDelivery, deliveryContext } = require('./ordered-inpipe');
const { retryDiscord } = require('./discord-retry');
const {createHash}=require('node:crypto');

const MESSAGE_CHUNK_SIZE = 3800;

// Older builds froze bare Discord payloads; current builds freeze
// { payload, marker, reference }. A retry must read either shape, or the
// legacy row would send `payload_json` as undefined (Discord: HTTP 400).
const normalizeFrozenChunk = chunk =>
    chunk && typeof chunk === 'object' && 'payload' in chunk
        ? chunk : { payload: chunk, marker: null, reference: null };

async function freezeDiscordPayloads(stage,create) {
    const context=deliveryContext.getStore();
    const chunks = context?.row.delivery_state.flow===2
        ? await context.memo('discordChunks',create,stage) : await create();
    return chunks.map(normalizeFrozenChunk);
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

// Visible header is the entry label alone. The reference stays internal: it
// keys the publication attempt and is never printed (it encodes tenant/breath).
// Any legacy "Ref:" line already frozen into a capsule is dropped here.
function splitIndexedText(text, marker, reference, limit = 2000) {
    const source = String(text || '');
    if (!marker || !reference)
        return splitMessageIntoChunks(source, limit).map(content => ({ content, marker: null, reference: null }));
    const body = source.split('\n').filter(line =>
        line.trim() !== marker && !line.trim().startsWith('Ref: ')).join('\n').trim();
    let count = 1, chunks = [];
    for (let pass = 0; pass < 4; pass++) {
        const headerLength = `${marker} · part ${count}/${count}`.length;
        chunks = splitMessageIntoChunks(body, Math.max(1, limit - headerLength - 1));
        if (chunks.length === count) break;
        count = chunks.length;
    }
    return chunks.map((part, index) => {
        const partMarker = chunks.length > 1 ? `${marker} · part ${index + 1}/${chunks.length}` : marker;
        const partReference = chunks.length > 1 ? `${reference}/part-${index + 1}` : reference;
        return { content: part ? `${partMarker}\n${part}` : partMarker, marker: partMarker, reference: partReference };
    });
}

async function postPayloadToWebhook(url, payload, options = {}) {
    if (!url) throw new Error('Webhook URL required');
    const context=deliveryContext.getStore();
    const modern=context?.row.delivery_state.flow===2;
    const post=(body,headers={})=>{
        if(context?.lost || context?.signal?.aborted)
            throw Object.assign(new Error('Publication authority expired'),{code:'INPIPE_FENCED'});
        return axios.post(url,body,{headers,
            timeout:modern ? (options.mediaBuffer || options.mediaBufferId
                ? require('./delivery-policy').BINARY_UPLOAD_MS
                : require('./delivery-policy').TEXT_PUBLICATION_MS):45000,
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
        logger.error({
            errorCode: error.code || null,
            httpStatus: error.response?.status || null,
            errorType: error.name || 'Error'
        }, '❌ Webhook POST failed');
        throw error;
    }
}

// A webhook's own URL answers GET with its channel_id (no bot token needed).
// Memoized per process by URL digest; the URL itself is never logged or stored.
const webhookChannels = new Map();
async function resolveWebhookChannel(url) {
    const key = createHash('sha256').update(String(url)).digest('hex');
    if (webhookChannels.has(key)) return webhookChannels.get(key);
    const parsed = new URL(url);
    parsed.search = '';
    try {
        const response = await axios.get(parsed.toString(), { timeout: 5000, maxRedirects: 0 });
        const channelId = String(response.data?.channel_id || '');
        if (!/^\d{6,25}$/.test(channelId)) return null;
        if (webhookChannels.size >= 500) webhookChannels.clear();
        webhookChannels.set(key, channelId);
        return channelId;
    } catch (error) {
        // Deleted or revoked webhook: there is nothing left to read back.
        if ([401, 403, 404].includes(error.response?.status)) return null;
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
            const context = deliveryContext.getStore();
            const entryMarker = context ? require('./delivery-policy').entryLabel(context.row) : null;
            const reference = options.reconcileReference ? String(options.reconcileReference) : null;
            const chunks = await freezeDiscordPayloads(stage,() => {
                const parts = entryMarker && reference
                    ? splitIndexedText(payload.content || '', entryMarker, reference, 2000)
                    : splitMessageIntoChunks(payload.content || '', 2000)
                        .map(content => ({ content, marker: null, reference: null }));
                return parts.map((part, i) => ({
                    payload: { ...payload, content: part.content, embeds: i === 0 ? payload.embeds : [] },
                    marker: part.marker, reference: part.reference
                }));
            });
            let response, mediaResponse;
            for (let i = 0; i < chunks.length; i++) {
                const chunk = chunks[i];
                const chunkPayload = chunk.payload;
                const chunkOptions = i === 0
                    ? { mediaBuffer: options.mediaBuffer, mediaFilename: options.mediaFilename, mediaContentType: options.mediaContentType, isMedia: options.isMedia, mediaBufferId: options.mediaBufferId, tenantSchema: options.tenantSchema, pool }
                    : { tenantSchema: options.tenantSchema, pool };
                const send=()=>postPayloadToWebhook(url.toString(),chunkPayload,chunkOptions);
                const webhookId = /^\/api\/webhooks\/(\d+)\//.exec(url.pathname)?.[1] || null;
                const destination = output?.thread_id ? { kind:'thread', threadId:String(output.thread_id) }
                    : output?.channel_id ? { kind:'channel', channelId:String(output.channel_id) } : null;
                const reconcile = require('./delivery-policy').reconcileTarget(destination, {
                    publisherId:webhookId, marker:chunk.marker, reference:chunk.reference,
                    media: i === 0 && options.mediaBuffer ? { buffer:options.mediaBuffer,
                        filename:options.mediaFilename, contentType:options.mediaContentType } : null
                });
                response = await orderedDelivery(`${stage}:chunk:${i}`,
                    () => deliveryContext.getStore()?.row.delivery_state.flow===2 ? send():retryDiscord(send),
                    { requireReceipt: true,
                        destination:`discord:${createHash('sha256').update(ledgerUrl).digest('hex')}`,
                        transportTimeoutMs:i===0 && options.mediaBuffer
                            ? require('./delivery-policy').BINARY_UPLOAD_MS
                            : require('./delivery-policy').TEXT_PUBLICATION_MS,
                        reconcile });
                if (i === 0 && options.mediaBuffer) mediaResponse = response;
            }

            const _deliveredTo = (output?.type === 'thread' && output?.thread_id)
                ? `thread:${output.thread_id}`
                : (output?.channel_id ? `channel:${output.channel_id}` : 'channel');
            logger.info({ deliveredTo: _deliveredTo, chunks: chunks.length }, '📌 Output #01 (Ledger) delivered');
            return mediaResponse || response || null;
        } catch (error) {
            logger.error({
                errorCode: error.code || null,
                httpStatus: error.response?.status || null,
                errorType: error.name || 'Error'
            }, '❌ Output #01 failed');
            if (deliveryContext.getStore()) throw error;
            return null;
        }
    };
}

module.exports = {
    MESSAGE_CHUNK_SIZE,
    splitMessageIntoChunks,
    splitIndexedText,
    freezeDiscordPayloads,
    postPayloadToWebhook,
    resolveWebhookChannel,
    createSendToLedger
};
