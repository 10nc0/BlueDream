// thoth-bot.js
// THOTH (0) - THE MIRROR
// Permissions: READ_MESSAGE_HISTORY only (NO WRITE)
// Security: Can only read messages, cannot create/modify/delete

const logger = require('../lib/logger');
const { initializeDiscordClient, shutdownDiscordClient } = require('../lib/discord-client-lifecycle');
const { createHash } = require('node:crypto');
const { fetchMediaBytes } = require('../lib/outpipes/fetch-bytes');

class ThothBot {
    constructor({ fetchAttachmentBytes = fetchMediaBytes } = {}) {
        this.client = null;
        this.ready = false;
        this.initializing = null;
        this.fetchAttachmentBytes = fetchAttachmentBytes;
    }

    initialize() {
        return initializeDiscordClient(this, {
            token: process.env.THOTH_TOKEN, name: 'Thoth', label: '👁️ Thoth (0)', logger,
            missingMessage: '⚠️ THOTH_TOKEN not set — message reading disabled',
            createClient: () => {
                const { Client, GatewayIntentBits } = require('discord.js');
                return new Client({
                    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
                });
            }
        });
    }

    async fetchMessagesFromThread(threadId, bridgeCreatedAt, limit = 100) {
        if (!this.client || !this.ready) {
            throw new Error('Thoth bot not initialized');
        }

        try {
            const thread = await this.client.channels.fetch(threadId);
            if (!thread || !thread.isThread()) {
                throw new Error(`Thread ${threadId} not found or not a thread`);
            }

            const messages = await thread.messages.fetch({ limit });
            const bridgeTimestamp = new Date(bridgeCreatedAt).getTime();

            const filtered = messages
                .filter(msg => msg.createdTimestamp >= bridgeTimestamp)
                .map(msg => ({
                    id: msg.id,
                    sender_name: msg.author.username,
                    sender_avatar: msg.author.displayAvatarURL(),
                    message_content: msg.content,
                    timestamp: msg.createdAt.toISOString(),
                    has_media: msg.attachments.size > 0,
                    media_url: msg.attachments.size > 0 ? msg.attachments.first().url : null,
                    media_type: msg.attachments.size > 0 ? msg.attachments.first().contentType : null,
                    embeds: msg.embeds.map(embed => ({
                        title: embed.title,
                        description: embed.description,
                        color: embed.color,
                        fields: embed.fields
                    }))
                }))
                .reverse();

            logger.info({ count: filtered.length, threadId }, '📜 Thoth fetched messages from thread');
            return filtered;
        } catch (error) {
            logger.error({
                errorCode: error.code || null, httpStatus: error.response?.status || null,
                errorType: error.name || 'Error'
            }, '❌ Thoth failed to fetch messages from thread');
            throw error;
        }
    }

    async fetchAttachment(threadId,messageId,attachmentId,marker=null) {
        if (!this.isReady()) throw new Error('Thoth bot not initialized');
        const thread=await this.client.channels.fetch(threadId);
        const message=await thread.messages.fetch({message:messageId,force:true,cache:false});
        if (marker && !message.content.includes(marker))
            throw Object.assign(new Error('Attachment marker mismatch'),{code:'INPIPE_MEDIA_CORRUPT'});
        const attachment=message.attachments.get(attachmentId);
        if (!attachment) throw Object.assign(new Error('Attachment no longer exists'),{code:'INPIPE_MEDIA_EXPIRED'});
        return {url:attachment.url,size:attachment.size,contentType:attachment.contentType};
    }

    // Read-only proof for one publication in a thread OR a plain channel
    // (threadless mirror webhooks post to their channel). Discord may rename
    // uploads, so attachments are matched by size + SHA-256, not filename.
    // Read-only lookup for operator reports on rows written before read-back
    // targets existed: is a post carrying this reference in [from, to]?
    // "absent" only when the whole window was read; anything else is unknown.
    async findReference({ channelId, reference, from, to, maxMessages = 1000 }) {
        if (!this.isReady()) throw new Error('Thoth bot not initialized');
        const start = Date.parse(from), end = Date.parse(to);
        if (!/^\d{6,25}$/.test(String(channelId || '')) || typeof reference !== 'string' || reference.length < 8 ||
            !Number.isFinite(start) || !(end > start)) return { state: 'unknown', reason: 'identity_incomplete' };
        let channel;
        try { channel = await this.client.channels.fetch(channelId); }
        catch (error) {
            if ([10003, 50001, 50013].includes(Number(error?.code))) return { state: 'unknown', reason: 'destination_unavailable' };
            throw error;
        }
        if (typeof channel?.messages?.fetch !== 'function') return { state: 'unknown', reason: 'destination_unavailable' };
        const carries = message => [message.content, ...(message.embeds || []).flatMap(embed =>
            [embed.description, embed.footer?.text, ...(embed.fields || []).map(field => field.value)])]
            .some(text => String(text || '').includes(reference));
        let after = String((BigInt(start) - 1420070400000n) << 22n), scanned = 0;
        while (scanned < maxMessages) {
            const page = [...(await channel.messages.fetch({ limit: 100, after })).values()]
                .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
            for (const message of page) {
                if (message.createdTimestamp > end) return { state: 'absent', scanned };
                scanned++;
                if (carries(message)) return { state: 'found', messageId: message.id, at: message.createdAt.toISOString() };
            }
            // A short page reached the present: the window has been read in full.
            if (page.length < 100) return { state: 'absent', scanned };
            after = page.at(-1).id;
        }
        return { state: 'unknown', reason: 'window_too_large', scanned };
    }

    async reconcileMessages({ channelId, threadId, marker, reference, attemptStartedAt, transportSettledAt,
        transportTimeoutMs, settleGraceMs, expectedPublisherId, attachment = null, maxMessages = 500 }) {
        if (!this.isReady()) throw new Error('Thoth bot not initialized');
        const destinationId = channelId || threadId;
        if (!/^\d{6,25}$/.test(String(destinationId || '')) ||
            !/^\d{6,25}$/.test(String(expectedPublisherId || '')) ||
            typeof marker !== 'string' || !marker || typeof reference !== 'string' ||
            !reference || !Number.isFinite(Date.parse(attemptStartedAt)) ||
            !Number.isFinite(Date.parse(transportSettledAt)) ||
            Date.parse(transportSettledAt) < Date.parse(attemptStartedAt))
            return { state: 'inconclusive', reason: 'identity_incomplete' };
        const settleAt = Date.parse(attemptStartedAt) + Number(transportTimeoutMs) + Number(settleGraceMs);
        if (!Number.isFinite(settleAt) || Number(transportTimeoutMs) <= 0 ||
            Number(settleGraceMs) < 15_000 || Date.now() < settleAt)
            return { state: 'inconclusive', reason: 'settle_window' };

        let thread;
        try { thread = await this.client.channels.fetch(destinationId); }
        catch (error) {
            // Missing access / unknown channel: Thoth cannot see it. Not absence.
            if ([10003, 50001, 50013].includes(Number(error?.code)))
                return { state: 'inconclusive', reason: 'destination_unavailable' };
            throw error;
        }
        if (typeof thread?.messages?.fetch !== 'function')
            return { state: 'inconclusive', reason: 'destination_unavailable' };
        const startedAt = Date.parse(attemptStartedAt);
        const boundary = startedAt - 5000;
        const pageSize = 100;
        let before;
        let scanned = 0;
        const matches = [];
        let identityCandidates = 0;
        let complete = false;

        for (let page = 0; page < Math.ceil(Math.min(maxMessages, 500) / pageSize); page++) {
            const messages = await thread.messages.fetch({ limit: pageSize, ...(before ? { before } : {}) });
            if (!messages.size) break;
            const ordered = [...messages.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
            for (const message of ordered) {
                scanned++;
                if (message.createdTimestamp < boundary) {
                    complete = true;
                    continue;
                }
                const lines = String(message.content || '').split('\n').map(line => line.trim());
                // The visible label is the match key; publisher identity, the time
                // window and attachment digests below narrow it. Posts that still
                // carry a Ref (older builds; ledger embeds) must carry this one.
                const refLines = lines.filter(line => line.startsWith('Ref: '));
                const contentMatch = lines[0] === marker &&
                    (!refLines.length || refLines.includes(`Ref: ${reference}`));
                const fields = (message.embeds || []).flatMap(embed => embed.fields || []);
                const refFields = fields.filter(field => field.name === 'Ref');
                const embedMatch = fields.some(field => field.name === 'Entry' && field.value === marker) &&
                    (!refFields.length || refFields.some(field => field.value === reference));
                if (!contentMatch && !embedMatch) continue;
                if (String(message.author?.id || '') !== String(expectedPublisherId) &&
                    String(message.webhookId || '') !== String(expectedPublisherId)) continue;
                identityCandidates++;

                const files = [...(message.attachments?.values?.() || [])];
                if (attachment) {
                    const expected = Array.isArray(attachment) ? attachment : [attachment];
                    if (files.length !== expected.length) continue;
                    const expectedKeys = expected.map(item => `${item.bytes}\n${item.sha256}`);
                    const actual = await Promise.all(files.map(async file => {
                        const candidates = expected.filter(item =>
                            item.bytes === file.size &&
                            /^[a-f0-9]{64}$/i.test(item.sha256 || '') &&
                            (!item.contentType || !file.contentType ||
                                item.contentType.toLowerCase() === file.contentType.toLowerCase()));
                        if (!candidates.length) return { mismatch: true };
                        try {
                            const downloaded = await this.fetchAttachmentBytes(file.url);
                            const digest = createHash('sha256').update(downloaded.buffer).digest('hex');
                            return {
                                key: `${file.size}\n${digest}`
                            };
                        } catch {
                            return { unreadable: true };
                        }
                    }));
                    if (actual.some(result => result.unreadable)) {
                        identityCandidates++;
                        continue;
                    }
                    if (actual.some(result => !result.key)) {
                        identityCandidates++;
                        continue;
                    }
                    if (expectedKeys.sort().join('\0') !== actual.map(result => result.key).sort().join('\0')) {
                        identityCandidates++;
                        continue;
                    }
                    matches.push({ message, files });
                } else if (files.length === 0) {
                    matches.push({ message, files: [] });
                }
            }
            if (complete) break;
            const oldest = ordered[0];
            if (messages.size < pageSize) {
                // A non-empty short page means we reached the beginning of
                // history; an empty thread is not evidence of non-delivery.
                complete = scanned > 0;
                break;
            }
            before = oldest.id;
            if (scanned >= maxMessages) break;
        }

        if (matches.length === 1) {
            const { message, files } = matches[0];
            const reconciledAttachments = files.map(file => ({
                id: file.id, filename: file.name, size: file.size, content_type: file.contentType || null
            }));
            return { state: 'found', receipt: {
                id: message.id,
                ...(reconciledAttachments.length === 1 ? { attachment: reconciledAttachments[0] } : {}),
                ...(reconciledAttachments.length > 1 ? { attachments: reconciledAttachments } : {})
            } };
        }
        if (matches.length > 1) return { state: 'inconclusive', reason: 'multiple_matches' };
        if (identityCandidates > 0) return { state: 'inconclusive', reason: 'attachment_mismatch' };
        if (complete) return { state: 'absent', scanned };
        return { state: 'inconclusive', reason: 'history_incomplete', scanned };
    }

    isReady() {
        return this.ready && this.client !== null;
    }

    async shutdown() {
        await shutdownDiscordClient(this, logger, 'Thoth');
    }
}

module.exports = ThothBot;
