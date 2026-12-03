'use strict';

const { BaseOutpipe } = require('./base');
const { fetchMediaBytes } = require('./fetch-bytes');
const { orderedDelivery } = require('../ordered-inpipe');
const deliveryPolicy = require('../delivery-policy');
const { createHash } = require('node:crypto');
const logger = require('../logger');
const { EMAIL } = require('../../config/constants');

const MIME_EXTENSIONS = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'text/plain': '.txt'
};

function safeAttachmentFilename(capsule, options, contentType) {
    let filename = options.mediaFilename || '';
    if (!filename && capsule.media_url) {
        try {
            filename = decodeURIComponent(new URL(capsule.media_url).pathname.split('/').pop() || '');
        } catch {}
    }

    filename = String(filename).replace(/\\/g, '/').split('/').pop()
        .replace(/[\u0000-\u001f\u007f"]/g, '_').trim();
    if (!filename || filename === '.' || filename === '..') filename = 'attachment';
    if (!/\.[a-z0-9]{1,10}$/i.test(filename)) {
        filename += MIME_EXTENSIONS[String(contentType).split(';', 1)[0].toLowerCase()] || '.bin';
    }
    return filename.slice(0, 255);
}

// ── Email = a distinct transport, NOT a webhook ───────────────────────────────
//
// Email does not POST a payload to a URL — it calls the Resend API and builds
// MIME (subject / html / attachments). The transport is different, so this
// extends BaseOutpipe directly rather than WebhookOutpipe. (SMS via Twilio
// would follow the same pattern: different transport → extend BaseOutpipe.)

class EmailOutpipe extends BaseOutpipe {
    constructor(config) {
        super(config);
        if (!config.to) throw new Error('EmailOutpipe: to (email address) required');
    }

    async deliver(capsule, options = {}) {
        const { Resend } = require('resend');
        const resend = new Resend(process.env.RESEND_API_KEY);

        const prefix = this.config.subject_prefix || '[NyanBook]';
        const preview = (capsule.text || '').substring(0, 60);
        const ellipsis = (capsule.text || '').length > 60 ? '…' : '';
        const subject = `${prefix} ${capsule.sender || 'Message'}: ${preview}${ellipsis}`;

        let html = `<p><strong>${capsule.sender || 'Anonymous'}</strong></p>`;
        if (capsule.book_name) html += `<p style="color:#888;font-size:12px">Book: ${capsule.book_name}</p>`;
        if (capsule.text) html += `<p>${capsule.text.replace(/\n/g, '<br>')}</p>`;
        if (capsule.media_url) {
            html += `<p><a href="${capsule.media_url}">📎 Attached media</a></p>`;
        } else if (options.isMedia) {
            html += `<p style="color:#888;font-size:12px">📎 Media attached</p>`;
        }
        html += `<hr><p style="color:#aaa;font-size:11px">Delivered by NyanBook~</p>`;

        // Resolve bytes: prefer options.mediaBuffer (fast-path) then fresh GET
        // (outbox retry). On success the file is attached inline so the email
        // is a self-contained record independent of Discord CDN.
        let buffer      = options.mediaBuffer      || null;
        let contentType = options.mediaContentType || 'application/octet-stream';
        const mediaRequired = !!(options.isMedia || capsule.hasMedia || capsule.media_url);

        if (!buffer && capsule.media_url) {
            const fetched = await fetchMediaBytes(capsule.media_url);
            if (fetched) {
                buffer      = fetched.buffer;
                contentType = fetched.contentType;
            }
        }

        if (buffer && !buffer.length) {
            buffer = null;
        }
        if (mediaRequired && !buffer) throw new Error('Email media bytes are unavailable; delivery remains retryable');
        const filename = buffer ? safeAttachmentFilename(capsule, options, contentType) : null;

        const sendParams = {
            from:    `${EMAIL.FROM_NAME} <${EMAIL.FROM_ADDRESS}>`,
            to:      this.config.to,
            subject,
            html
        };

        if (buffer && filename) {
            // Byte-forward: attach the actual file so the email stands alone
            // without a Discord CDN dependency. The <a href> link above is kept
            // in the HTML body as a fallback for clients that suppress attachments.
            sendParams.attachments = [{
                filename,
                content:     buffer,
                contentType
            }];

            const result = await orderedDelivery(`${options.orderedStage || 'outpipe:email'}:send`, async () => {
                const response = await resend.emails.send(sendParams);
                if (response.error || !response.data?.id) throw new Error('Email publication was not acknowledged');
                return response;
            }, {
                requireReceipt: true,
                destination: `email:${createHash('sha256').update(this.config.to).digest('hex')}`,
                transportTimeoutMs: deliveryPolicy.BINARY_UPLOAD_MS
            });

            logger.info({
                mode:      'byte-forward',
                byteLength: buffer.length,
                endpoint:  this.displayName
            }, `  ✅ Outpipe [email] → "${this.displayName}" <${this.config.to}>`);
            return { data: { id: result.data.id } };

        } else {
            // Text-only email is valid only when the accepted packet had no media.
            const result = await orderedDelivery(`${options.orderedStage || 'outpipe:email'}:send`, async () => {
                const response = await resend.emails.send(sendParams);
                if (response.error || !response.data?.id) throw new Error('Email publication was not acknowledged');
                return response;
            }, {
                requireReceipt: true,
                destination: `email:${createHash('sha256').update(this.config.to).digest('hex')}`,
                transportTimeoutMs: deliveryPolicy.TEXT_PUBLICATION_MS
            });

            logger.info({
                mode:     'url-pointer',
                hasMedia: !!capsule.media_url,
                endpoint: this.displayName
            }, `  ✅ Outpipe [email] → "${this.displayName}" <${this.config.to}>`);
            return { data: { id: result.data.id } };
        }
    }

    static validateConfig(config) {
        const base = super.validateConfig(config);
        if (!base.valid) return base;
        if (!config.to || !config.to.includes('@')) {
            return { valid: false, error: 'valid email address required for email outpipe' };
        }
        return { valid: true };
    }
}

module.exports = { EmailOutpipe };
