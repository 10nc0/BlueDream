'use strict';

const axios     = require('axios');
const FormData  = require('form-data');
const { fetchMediaBytes } = require('./fetch-bytes');
const { splitMessageIntoChunks, splitIndexedText, freezeDiscordPayloads } = require('../discord-webhooks');
const { orderedDelivery, deliveryContext } = require('../ordered-inpipe');
const { retryDiscord } = require('../discord-retry');

// Discord hard limit for webhook `content` field.
// Embed description has a higher limit (4 096) — this constant is for content only.
const DISCORD_CONTENT_LIMIT = 2000;

// ── Shared helpers (mycelium root) ────────────────────────────────────────────
//
// buildSenderLabel — canonical label for all Discord-bound sender fields.
//                    phone (fact) + [senderName] (claim) on one line when both
//                    are available and differ. Deduplicates when name === phone.
//                    Single definition — any format change lives here only.
//                    Used by: postToDiscord (outpipe), packet-queue discordPayload (ledger).
//
// resolveMedia   — resolves bytes once regardless of source (fast-path buffer
//                  from router, or fresh fetch from capsule.media_url).
//                  Returns { buffer, contentType } or null.
//
// postToDiscord  — single function for all Discord webhook delivery.
//                  Text and media are the same packet; transport branches only
//                  on whether bytes are available (multipart vs JSON).
//                  Callers pass the result of resolveMedia directly.

function buildSenderLabel(sender, senderName) {
    if (senderName && senderName !== sender) return `${sender} [${senderName}]`;
    return sender || 'NyanBook';
}

function isVideoMedia(capsule = {}, options = {}) {
    const mimeType = String(options.mediaContentType || capsule.media_type || capsule.mediaContentType || '')
        .split(';', 1)[0].trim().toLowerCase();
    if (mimeType.startsWith('video/')) return true;

    const source = options.mediaFilename || capsule.media_url || '';
    let pathname = source;
    try { pathname = new URL(source).pathname; } catch {}
    return /\.(?:3gp|avi|m4v|mkv|mov|mp4|mpeg|mpg|webm)$/i.test(pathname);
}

function videoUploadOptions(capsule, media, fallbackMimeType) {
    if (!media?.buffer) return {};
    const mediaContentType = media.contentType || fallbackMimeType;
    if (!isVideoMedia(capsule, { mediaContentType, mediaFilename: media.filename })) return {};
    return mediaUploadOptions(media, fallbackMimeType);
}

function mediaUploadOptions(media, fallbackMimeType) {
    if (!media?.buffer) return {};
    return {
        mediaBuffer: media.buffer,
        mediaContentType: media.contentType || fallbackMimeType || 'application/octet-stream',
        ...(media.filename ? { mediaFilename: media.filename } : {})
    };
}

async function resolveMedia(capsule, options = {}) {
    if (options.mediaBuffer) {
        return { buffer: options.mediaBuffer, contentType: options.mediaContentType || 'application/octet-stream' };
    }
    if (capsule.media_url) {
        const fetched = await fetchMediaBytes(capsule.media_url);
        if (fetched) return { buffer: fetched.buffer, contentType: fetched.contentType };
    }
    return null;
}

async function postToDiscord(url, capsule, media, options = {}) {
    const context = deliveryContext.getStore();
    // Chunk at the content limit so callers never need to think about it.
    // Media + CDN embed are attached to the first chunk only; subsequent chunks
    // are plain text so Discord does not reject them for combined size.
    // Freeze actual chunk payloads before the first send. Changing a recovered
    // entry's label must never shift text under an already-confirmed chunk ID.
    // Recovery status is carried by the independent gap/recovery notice.
    const prefix=options.orderedStage || 'discord:' + require('node:crypto').createHash('sha256').update(url).digest('hex');
    const marker = context ? require('../delivery-policy').entryLabel(context.row) : null;
    const chunks = await freezeDiscordPayloads(prefix,() => {
        const parts = marker && capsule.packet_ref
            ? splitIndexedText(capsule.text || '', marker, String(capsule.packet_ref), DISCORD_CONTENT_LIMIT)
            : splitMessageIntoChunks(capsule.text || '', DISCORD_CONTENT_LIMIT)
                .map(content => ({ content, marker: null, reference: null }));
        return parts.map((part, i) => {
            const payload={
                username:buildSenderLabel(capsule.sender,capsule.senderName),
                avatar_url:'https://cdn.discordapp.com/embed/avatars/0.png',
                content:part.content,embeds:[]
            };
            if(i===0 && capsule.media_url && !media?.buffer) {
                const mediaUrl=require('./fetch-bytes').validateMediaUrl(capsule.media_url).href;
                const isImage=/\.(?:png|jpe?g|gif|webp)$/i.test(new URL(mediaUrl).pathname);
                payload.embeds.push(isImage ? {image:{url:mediaUrl}}:{description:`[Attachment](${mediaUrl})`});
            }
            return { payload, marker: part.marker, reference: part.reference };
        });
    });
    const dest   = new URL(url);
    dest.searchParams.set('wait', 'true');
    const webhookId = /^\/api\/webhooks\/(\d+)\//.exec(dest.pathname)?.[1] || null;
    const threadId = dest.searchParams.get('thread_id');

    let lastResponse;
    for (let i = 0; i < chunks.length; i++) {
        const chunkMedia = i === 0 ? media : null;
        const chunk = chunks[i];
        const payload = chunk.payload;

        const sendChunk = async () => {
        if (chunkMedia?.buffer) {
            const rawFilename = options.mediaFilename || capsule.media_url?.split('/').pop()?.split('?')[0] || 'attachment.bin';
            const filename = rawFilename.split(/[\\/]/).pop().replace(/[\r\n"]/g, '_').slice(0, 255) || 'attachment.bin';
            const form = new FormData();
            form.append('files[0]', chunkMedia.buffer, { filename, contentType: chunkMedia.contentType });
            form.append('payload_json', JSON.stringify(payload));
            return axios.post(dest.toString(), form, {
                headers: form.getHeaders(),
                timeout: context?.row.delivery_state.flow === 2
                    ? require('../delivery-policy').BINARY_UPLOAD_MS : 15_000,
                signal: context?.signal
            });
        } else {
            return axios.post(dest.toString(), payload, {
                headers: { 'Content-Type': 'application/json' },
                timeout: context?.row.delivery_state.flow === 2
                    ? (chunkMedia?.buffer ? require('../delivery-policy').BINARY_UPLOAD_MS : require('../delivery-policy').TEXT_PUBLICATION_MS)
                    : 5_000,
                signal: context?.signal
            });
        }
        };
        const stage = `${prefix}:chunk:${i}`;
        // A threadless mirror webhook is resolved to its channel at read-back
        // time from the frozen outpipe plan, so no credential is persisted here.
        const reconcile = context ? require('../delivery-policy').reconcileTarget(
            threadId ? { kind: 'thread', threadId } : { kind: 'webhook' }, {
                publisherId: webhookId, marker: chunk.marker, reference: chunk.reference,
                media: chunkMedia?.buffer ? { ...chunkMedia, filename: options.mediaFilename ||
                    capsule.media_url?.split('/').pop()?.split('?')[0] || 'attachment.bin' } : null
            }) : null;
        lastResponse = await orderedDelivery(stage, () => context?.row.delivery_state.flow === 2
            ? sendChunk() : retryDiscord(sendChunk), {
            requireReceipt: true,
            destination: `discord:${require('node:crypto').createHash('sha256').update(url).digest('hex')}`,
            transportTimeoutMs: chunkMedia?.buffer ? require('../delivery-policy').BINARY_UPLOAD_MS
                : require('../delivery-policy').TEXT_PUBLICATION_MS,
            reconcile
        });
    }
    return lastResponse;
}

// ── Base class ────────────────────────────────────────────────────────────────
//
// Outpipe taxonomy — two orthogonal axes, kept deliberately separate:
//
//   TRANSPORT (how bytes physically move) — defines the class hierarchy:
//     • WebhookOutpipe  → HTTP POST to a URL          (webhook.js)
//     • EmailOutpipe    → Resend API + MIME           (email.js)
//     • (future) Sms    → Twilio API                  — would extend BaseOutpipe
//
//   GRAMMAR (how the payload is shaped) — varies WITHIN a transport:
//     • on webhook: 'discord' (username/content/embeds/files[]) | 'generic' (HMAC envelope)
//     • on email:   MIME (subject/html/attachments)
//
// Discord is an *application* of the webhook transport (a grammar), so
// DiscordOutpipe extends WebhookOutpipe — it is NOT a sibling transport.
// Email/SMS are genuinely different transports, so they extend BaseOutpipe.
// When adding a destination, first ask: same transport, new grammar? → extend
// the transport class. New transport? → extend BaseOutpipe.

class BaseOutpipe {
    constructor(config) {
        this.config      = config;
        this.type        = config.type;
        this.displayName = config.name || config.type;
    }

    async deliver(capsule, options = {}) {
        throw new Error(`${this.type}: deliver() not implemented`);
    }

    static validateConfig(config) {
        if (!config || !config.type) return { valid: false, error: 'type required' };
        return { valid: true };
    }
}

module.exports = { BaseOutpipe, resolveMedia, postToDiscord, buildSenderLabel, isVideoMedia, videoUploadOptions, mediaUploadOptions };
