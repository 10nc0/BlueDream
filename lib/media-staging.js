'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { assertValidSchemaName } = require('./validators');
const policy = require('./delivery-policy');

const fail = code => Object.assign(new Error(code), { code });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
let mediaWork = 0;
const signatures = {
    'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    'image/png': b => b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])),
    'image/gif': b => /^GIF8[79]a/.test(b.subarray(0, 6).toString()),
    'image/webp': b => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP',
    'video/mp4': b => b.subarray(4, 8).toString() === 'ftyp',
    'video/quicktime': b => b.subarray(4, 8).toString() === 'ftyp' || b.subarray(4, 8).toString() === 'moov',
    'video/3gpp': b => b.subarray(4, 8).toString() === 'ftyp',
    'video/webm': b => b.subarray(0, 4).equals(Buffer.from([26,69,223,163])),
    'application/pdf': b => b.subarray(0, 5).toString() === '%PDF-'
};

// Retry-only references into the EXISTING limbo thread. Transport delegates to
// the existing Hermes publisher and Thoth reader; this is not another queue.
class MediaStaging {
    constructor(coordinator, transport) {
        this.queue = coordinator;
        this.transport = transport;
    }
    async withSlot(work) {
        // Keep the slot until the real work settles, even if its foreground
        // deadline already released the queue lease.
        if (mediaWork >= policy.MAX_ACTIVE) throw fail('INPIPE_MEDIA_BUSY');
        mediaWork++;
        try { return await work(); }
        finally { mediaWork--; }
    }
    hasReceipt(row) {
        const staged=row.delivery_state.staged;
        return row.delivery_state.deliveries?.[`staging:${staged?.threadId}`]?.state==='done';
    }
    async reserve(row, tenant) {
        assertValidSchemaName(tenant);
        if (row.delivery_state.entry?.tenant !== tenant) throw fail('INPIPE_MEDIA_TENANT');
        const previous = row.delivery_state.staged;
        if (previous && previous.tenant !== tenant) throw fail('INPIPE_MEDIA_TENANT');
        if (previous && ['deleted','deleting','released'].includes(previous.state)) throw fail('INPIPE_MEDIA_EXPIRED');
        if (previous) return previous;
        const staged = {
            tenant, key: `inpipe-staging/${tenant}/${randomUUID()}`,
            threadId: this.transport?.threadId,
            state: 'reserved', bytes: policy.MAX_MEDIA_BYTES,
            expiresAt: new Date(Date.now() + policy.RETENTION_MS).toISOString()
        };
        if (!/^\d+$/.test(String(staged.threadId || ''))) throw fail('INPIPE_LIMBO_UNAVAILABLE');
        await this.queue.transaction(async client => {
            await client.query('SELECT pg_advisory_xact_lock(708285)');
            const used = await client.query(`SELECT
                COALESCE(SUM((delivery_state->'staged'->>'bytes')::bigint),0) AS total,
                COALESCE(SUM((delivery_state->'staged'->>'bytes')::bigint)
                    FILTER(WHERE delivery_state->'staged'->>'tenant'=$1),0) AS tenant
                FROM core.message_queue WHERE delivery_state->'staged'->>'state' IN ('reserved','ready','deleting','unconfirmed')
                AND delivery_state->'staged'->>'kind' IS DISTINCT FROM 'ledger'`, [tenant]);
            if (Number(used.rows[0].total) + staged.bytes > policy.MAX_STAGED_BYTES ||
                Number(used.rows[0].tenant) + staged.bytes > policy.MAX_TENANT_BYTES)
                throw fail('INPIPE_STAGING_CAPACITY');
            const state = { ...row.delivery_state, staged };
            const updated = await client.query(`UPDATE core.message_queue SET delivery_state=$3
                WHERE id=$1 AND lease_token=$2 AND status='processing' AND lease_until>NOW() RETURNING id`,
            [row.id, row.lease_token, state]);
            if (!updated.rows.length) throw fail('INPIPE_FENCED');
            row.delivery_state = state;
        });
        return staged;
    }
    metadata(media) {
        if (!Buffer.isBuffer(media?.buffer) || !media.buffer.length || media.buffer.length > policy.MAX_MEDIA_BYTES)
            throw fail('INPIPE_MEDIA_SIZE');
        const contentType = String(media.contentType || 'application/octet-stream').split(';')[0].toLowerCase();
        if (!/^[\w.+-]+\/[\w.+-]+$/.test(contentType) || /^(text\/html|application\/xhtml\+xml)$/.test(contentType))
            throw fail('INPIPE_MEDIA_TYPE');
        if (/^\s*(<!doctype\s+html|<html\b)/i.test(media.buffer.subarray(0, 512).toString()) ||
            (signatures[contentType] && !signatures[contentType](media.buffer))) throw fail('INPIPE_MEDIA_TYPE');
        return {
            bytes: media.buffer.length, sha256: digest(media.buffer),
            contentType, filename: String(media.filename || 'attachment.bin').split(/[\\/]/).pop().replace(/[\r\n"]/g, '_').slice(0, 180)
        };
    }
    async save(row, tenant, media) {
        let staged = await this.reserve(row, tenant);
        if (Date.now() >= new Date(staged.expiresAt).getTime()) throw fail('INPIPE_MEDIA_EXPIRED');
        staged = {...staged,...this.metadata(media)};
        await this.queue.checkpoint(row,{...row.delivery_state,staged});
        const receipt = await this.transport.upload(row,media);
        return this.remember(row,staged,receipt);
    }
    async remember(row, staged, receipt) {
        const attachment=receipt?.data?.attachments?.[0];
        if (!/^\d+$/.test(String(receipt?.data?.id || '')) || !/^\d+$/.test(String(attachment?.id || '')))
            throw fail('INPIPE_HELD');
        const ready={...staged,state:'ready',messageId:String(receipt.data.id),attachmentId:String(attachment.id)};
        await this.queue.checkpoint(row, { ...row.delivery_state, staged: ready });
        return ready;
    }
    async retainLedger(row,tenant,media,threadId,receipt) {
        if (row.delivery_state.entry?.tenant!==tenant) throw fail('INPIPE_MEDIA_TENANT');
        assertValidSchemaName(tenant);
        return this.remember(row,{tenant,kind:'ledger',threadId,key:`inpipe-staging/${tenant}/${randomUUID()}`,
            ...this.metadata(media),expiresAt:new Date(Date.now()+policy.RETENTION_MS).toISOString()},receipt);
    }
    async recoverLedger(row,tenant,{threadId,receipt}) {
        if(row.delivery_state.entry?.tenant!==tenant) throw fail('INPIPE_MEDIA_TENANT');
        const attachment=receipt.data.attachments[0];
        const buffer=await this.transport.read({kind:'ledger',threadId,
            messageId:String(receipt.data.id),attachmentId:String(attachment.id)});
        const media={buffer,contentType:attachment.content_type || row.payload?.rawPayload?.mediaContentType || 'application/octet-stream',
            filename:attachment.filename || 'attachment.bin'};
        await this.retainLedger(row,tenant,media,threadId,receipt);
        return media;
    }
    async read(row, tenant) {
        let staged = row.delivery_state.staged;
        if (row.delivery_state.entry?.tenant !== tenant || !staged || staged.tenant !== tenant || !staged.key?.startsWith(`inpipe-staging/${tenant}/`))
            throw fail('INPIPE_MEDIA_TENANT');
        assertValidSchemaName(tenant);
        if (staged.state==='reserved' && this.hasReceipt(row)) {
            await this.remember(row,staged,row.delivery_state.deliveries[`staging:${staged.threadId}`].receipt);
            staged=row.delivery_state.staged;
        }
        if (staged.state !== 'ready' || Date.now() >= new Date(staged.expiresAt).getTime())
            throw fail('INPIPE_MEDIA_EXPIRED');
        // Thoth resolves a fresh attachment URL from message/attachment IDs.
        // The shared downloader bounds bytes/DNS/redirects before allocation.
        const buffer = await this.transport.read(staged);
        if (buffer.length !== staged.bytes || digest(buffer) !== staged.sha256) throw fail('INPIPE_MEDIA_CORRUPT');
        return { buffer, filename: staged.filename, contentType: staged.contentType };
    }
    // Once the canonical ledger copy is confirmed, retries read that copy and
    // the temporary Limbo message is only waiting to be removed.
    adoptLedger(staged, { threadId, receipt }) {
        const attachment = receipt?.data?.attachments?.[0];
        if (!staged || staged.kind === 'ledger' || staged.state !== 'ready' ||
            !/^\d+$/.test(String(receipt?.data?.id || '')) || !/^\d+$/.test(String(attachment?.id || ''))) return null;
        return {
            staged: { ...staged, kind: 'ledger', threadId, messageId: String(receipt.data.id),
                attachmentId: String(attachment.id) },
            limboCleanup: { threadId: staged.threadId, messageId: staged.messageId, key: staged.key }
        };
    }
    async cleanupLimbo(limit) {
        const rows = await this.queue.pool.query(`SELECT id,delivery_state->'limboCleanup' AS target
            FROM core.message_queue WHERE delivery_state ? 'limboCleanup' ORDER BY id LIMIT $1`, [limit]);
        for (const { id, target } of rows.rows) {
            await this.transport.remove(target);
            await this.queue.pool.query(`UPDATE core.message_queue SET delivery_state=delivery_state-'limboCleanup'
                WHERE id=$1 AND delivery_state->'limboCleanup'=$2::jsonb`, [id, target]);
        }
        return rows.rows.length;
    }
    async cleanup({ authority = false, limit = 20 } = {}) {
        if (!authority) return 0;
        const adopted = await this.cleanupLimbo(limit);
        // Reserve cleanup using the SAME coordinator lease, so an active read
        // cannot race object deletion. A crash leaves an idempotent delete job.
        const rows = await this.queue.transaction(async client => {
            const result = await client.query(`UPDATE core.message_queue q SET
                lease_token=$1,lease_until=NOW()+INTERVAL '120 seconds',
                delivery_state=jsonb_set(delivery_state,'{staged,state}','"deleting"')
                WHERE id IN (SELECT id FROM core.message_queue
                    WHERE status<>'processing' AND (lease_until IS NULL OR lease_until<NOW())
                    AND delivery_state->'staged'->>'state' IN ('reserved','ready','deleting')
                    AND (status='done' OR (delivery_state->'staged'->>'expiresAt')::timestamptz<NOW())
                    ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING *`,
            [randomUUID(), limit]);
            return result.rows;
        });
        for (const row of rows) {
            const staged = row.delivery_state.staged;
            if (!/^inpipe-staging\/tenant_[0-9]+\/[a-f0-9-]+$/.test(staged.key)) continue;
            const receipt=row.delivery_state.deliveries?.[`staging:${staged.threadId}`];
            const messageId=staged.messageId || receipt?.receipt?.data?.id;
            if (staged.kind!=='ledger' && !messageId && receipt?.state==='started') {
                await this.queue.pool.query(`UPDATE core.message_queue SET
                    delivery_state=jsonb_set(delivery_state,'{staged,state}','"unconfirmed"'),
                    lease_token=NULL,lease_until=NULL WHERE id=$1 AND lease_token=$2`,[row.id,row.lease_token]);
                continue; // Retain quota/evidence; never guess which limbo post to delete.
            }
            // Never delete the canonical book attachment. Only temporary limbo
            // messages with a known Hermes receipt belong to this cleanup.
            if (staged.kind!=='ledger' && messageId) await this.transport.remove({...staged,messageId});
            await this.queue.pool.query(`UPDATE core.message_queue SET
                delivery_state=jsonb_set(delivery_state,'{staged,state}','"deleted"'),
                lease_token=NULL,lease_until=NULL
                WHERE id=$1 AND lease_token=$2`, [row.id, row.lease_token]);
        }
        return adopted + rows.length;
    }
}

module.exports = { MediaStaging };
