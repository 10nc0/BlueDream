'use strict';

// Operator edits use the coordinator's transaction and claim gate, never a
// second worker. No transport publication or attachment deletion happens here.
const { createHash } = require('node:crypto');
const { assertValidSchemaName } = require('./validators');

const fail = code => { throw Object.assign(new Error(code), { code }); };
const token = value => /^[\w:-]{1,100}$/.test(String(value || '')) ? value : null;
const iso = value => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const stageLabel = stage => /^[\w:-]{1,150}$/.test(stage)
    ? stage.replace(/\d{6,}/g, '[id]').slice(0, 100) : 'unknown';
function clock(value) {
    if (!value) return null;
    return {
        runtime: ['development', 'production'].includes(value.runtime) ? value.runtime : null,
        instanceBootId: token(value.instanceBootId),
        sequence: Number.isSafeInteger(value.sequence) ? value.sequence : null,
        breathCount: Number.isSafeInteger(value.breathCount) ? value.breathCount : null,
        eventAtLocal: iso(value.eventAtLocal), breathObservedAt: iso(value.breathObservedAt),
        breathFresh: value.breathFresh === true
    };
}
function summary(row) {
    const state = row.delivery_state || {}, payload = row.payload || {};
    const sender = row.conversation_key || payload.msg?.phone;
    return {
        id: row.id, status: row.status, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
        channel: token(payload.channel), retryCount: row.retry_count,
        tenant: token(state.entry?.tenant || payload.msg?.tenantSchema),
        book: token(state.entry?.book || payload.msg?.fractalId),
        senderRef: sender ? createHash('sha256').update(sender).digest('hex').slice(0, 16) : null,
        disposition: token(state.disposition), gap: state.gap === true,
        failure: state.failure ? {
            code: token(state.failure.code), stage: stageLabel(String(state.failure.stage || 'unknown')),
            httpStatus: Number.isInteger(state.failure.httpStatus) ? state.failure.httpStatus : null
        } : { code: /^[A-Z_]{2,50}(?=:|$)/.exec(row.last_error || '')?.[0] || null },
        inpipe: clock(payload.acceptance?.inpipe),
        outpipe: Object.entries(state.deliveries || {}).map(([stage, value]) => ({
            stage: stageLabel(stage), state: token(value.state),
            hasReceipt: !!value.receipt, attempt: clock(value.outpipe?.attempt),
            confirmed: clock(value.outpipe?.confirmed),
            breathDelta: Number.isSafeInteger(value.outpipe?.inpipeToAttemptBreathDelta)
                ? value.outpipe.inpipeToAttemptBreathDelta : null
        })),
        staging: state.staged ? {
            state: token(state.staged.state), bytes: state.staged.bytes,
            kind: state.staged.kind === 'ledger' ? 'ledger' : 'temporary',
            expiresAt: iso(state.staged.expiresAt)
        } : null,
        operatorHistory: (state.operatorHistory || []).map(event => ({
            action: event.action, actor: event.actor, reason: event.reason, at: event.at,
            replayRiskAccepted: event.replayRiskAccepted === true
        }))
    };
}

function validateId(id) {
    if (!/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id))) fail('OPS_INVALID_ID');
}
function validateNote(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 300 || /[\x00-\x1f\x7f]/.test(value))
        fail('OPS_ACTOR_AND_REASON_REQUIRED');
    return value.trim();
}
async function inspect(queue, id) {
    validateId(id);
    const result = await queue.pool.query('SELECT * FROM core.message_queue WHERE id=$1', [id]);
    if (!result.rows[0]) fail('OPS_NOT_FOUND');
    return summary(result.rows[0]);
}
async function list(queue, { state, tenant, book, sender, olderThanMs = 0, limit = 50 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
        !Number.isSafeInteger(olderThanMs) || olderThanMs < 0) fail('OPS_INVALID_FILTER');
    if (tenant) assertValidSchemaName(tenant);
    const states = {
        pending: "status='pending'", active: "status='processing'", done: "status='done'",
        failed: "status='failed'", held: "status='failed' AND delivery_state->>'disposition' IS DISTINCT FROM 'skipped'",
        skipped: "delivery_state->>'disposition'='skipped'", gap: "delivery_state->>'gap'='true'",
        unconfirmed: `(delivery_state->>'disposition'='unconfirmed'
            OR delivery_state->'staged'->>'state'='unconfirmed'
            OR (delivery_state->'staged'->>'state'='reserved' AND
                delivery_state->'deliveries'->('staging:' || (delivery_state->'staged'->>'threadId'))->>'state'='started'))`
    };
    if (state && !states[state]) fail('OPS_INVALID_STATE');
    const where = [state ? `(${states[state]})` : 'TRUE'];
    const params = [];
    const add = (sql, value) => { params.push(value); where.push(sql.replaceAll('?', `$${params.length}`)); };
    if (tenant) add("COALESCE(delivery_state->'entry'->>'tenant',payload->'msg'->>'tenantSchema',delivery_state->'routing'->'bookRecord'->>'tenant_schema')=?", tenant);
    if (book) add("(delivery_state->'entry'->>'book'=? OR delivery_state->'entry'->>'fractalId'=? OR payload->'msg'->>'fractalId'=?)", book);
    if (sender) add("(payload->'msg'->>'phone'=? OR conversation_key=?)", sender);
    add("created_at<=NOW()-(?::bigint*INTERVAL '1 millisecond')", olderThanMs);
    params.push(limit);
    const result = await queue.pool.query(`SELECT * FROM core.message_queue
        WHERE ${where.join(' AND ')} ORDER BY id LIMIT $${params.length}`, params);
    return result.rows.map(summary);
}

function mutation(row, options, now) {
    if (row.status === 'processing' || (row.lease_until && new Date(row.lease_until).getTime() > now))
        fail('OPS_BUSY');
    if (!['pending', 'failed'].includes(row.status)) fail('OPS_TERMINAL');
    const previous = row.delivery_state || {};
    if (previous.compacted) fail('OPS_COMPACTED');
    const state = structuredClone(previous);
    const event = {
        action: options.action, actor: validateNote(options.actor), reason: validateNote(options.reason),
        at: new Date(now).toISOString(), previousStatus: row.status,
        previousDisposition: previous.disposition || null
    };
    if ((state.operatorHistory || []).length >= 100) fail('OPS_HISTORY_FULL');
    if (options.action === 'requeue') {
        if (state.disposition === 'skipped') fail('OPS_TERMINAL');
        const started = Object.entries(state.deliveries || {}).filter(([, value]) => value.state === 'started');
        const risky = state.flow !== 2 || started.length > 0 || state.disposition === 'unconfirmed';
        if (risky && !options.confirmReplayRisk) fail('OPS_REPLAY_CONFIRMATION_REQUIRED');
        // Staging uncertainty must be reconciled separately. A replay override
        // never authorizes repeating an unknown temporary upload.
        if (started.some(([stage]) => stage.startsWith('staging:')) ||
            state.staged?.state === 'unconfirmed') fail('OPS_RESOLVE_STAGING_FIRST');
        event.replayRiskAccepted = risky;
        event.clearedAttempts = Object.fromEntries(started);
        for (const [stage] of started) delete state.deliveries[stage];
        state.gap = true;
        if (state.flow === 2 || row.payload?.acceptance?.flow === 2)
            state.phase = state.entry ? 'deliver' : 'route';
        else delete state.phase; // Legacy executor has no modern routing phase.
        state.routeBarrier = false;
        state.escalated = false;
        state.disposition = 'delayed';
        delete state.operatorAttempt;
        // One explicit foreground attempt, not a renewed 30-minute automatic
        // retry budget. claim consumes this permit; original deadlines stay put.
        state.operatorRetry = true;
    } else if (options.action === 'skip') {
        state.gap = true;
        state.disposition = 'skipped';
        state.phase = 'quarantined';
        state.routeBarrier = false;
        state.escalated = true;
        delete state.operatorRetry;
    } else if (['staging-confirm', 'staging-release'].includes(options.action)) {
        const staged = state.staged;
        const uncertainReserved = staged?.state === 'reserved' &&
            state.deliveries?.[`staging:${staged.threadId}`]?.state === 'started';
        if (!staged || (!uncertainReserved && staged.state !== 'unconfirmed') ||
            staged.kind === 'ledger') fail('OPS_STAGING_NOT_UNCONFIRMED');
        assertValidSchemaName(staged.tenant);
        if (state.entry?.tenant !== staged.tenant || !staged.key?.startsWith(`inpipe-staging/${staged.tenant}/`))
            fail('OPS_STAGING_TENANT');
        const stage = `staging:${staged.threadId}`;
        if (options.action === 'staging-release') {
            if (!options.confirmMediaLoss) fail('OPS_MEDIA_LOSS_CONFIRMATION_REQUIRED');
            // Logical quota release only; never guess or delete a Discord post.
            state.staged = { ...staged, state: 'released' };
            event.releasedAttempt = state.deliveries?.[stage] || null;
            if (state.deliveries?.[stage]?.state === 'started') delete state.deliveries[stage];
        } else {
            if (!/^\d{6,25}$/.test(options.messageId || '') || !/^\d{6,25}$/.test(options.attachmentId || ''))
                fail('OPS_INVALID_RECEIPT');
            if (!/^[a-f0-9]{64}$/.test(staged.sha256 || '') || !Number.isSafeInteger(staged.bytes) ||
                staged.bytes < 1 || !iso(staged.expiresAt) || Date.parse(staged.expiresAt) <= now)
                fail('OPS_STAGING_EXPIRED_OR_INCOMPLETE');
            state.staged = { ...staged, state: 'ready', messageId: options.messageId, attachmentId: options.attachmentId };
            state.deliveries = { ...state.deliveries, [stage]: {
                ...state.deliveries?.[stage], state: 'done',
                receipt: { data: { id: options.messageId, attachments: [{ id: options.attachmentId }] } }
            } };
        }
    } else fail('OPS_INVALID_ACTION');
    state.operatorHistory = [...(state.operatorHistory || []), event];
    return state;
}

async function act(queue, options, { staging } = {}) {
    validateId(options.id);
    const load = async client => {
        const result = await client.query('SELECT * FROM core.message_queue WHERE id=$1 FOR UPDATE', [options.id]);
        if (!result.rows[0]) fail('OPS_NOT_FOUND');
        return result.rows[0];
    };
    let verified;
    if (options.apply && options.action === 'staging-confirm') {
        // Read-back can be slow: do not hold the global claim gate or a row lock
        // across Discord/network work. Recheck the exact staging state at commit.
        const result = await queue.pool.query('SELECT * FROM core.message_queue WHERE id=$1', [options.id]);
        const row = result.rows[0];
        if (!row) fail('OPS_NOT_FOUND');
        const proposed = mutation(row, options, Date.now());
        if (!staging || row.delivery_state.staged.threadId !== staging.transport?.threadId)
            fail('OPS_STAGING_READER_REQUIRED');
        await staging.read({ ...row, delivery_state: proposed }, proposed.staged.tenant);
        verified = JSON.stringify(row.delivery_state);
    }
    return queue.transaction(async client => {
        // Same lock ordering as worker claim. Row locks also fence cleanup.
        await client.query('SELECT pg_advisory_xact_lock(708284)');
        if (options.action === 'requeue')
            await client.query('SELECT pg_advisory_xact_lock(708283)');
        const row = await load(client);
        if (verified && JSON.stringify(row.delivery_state) !== verified) fail('OPS_CHANGED_DURING_VERIFICATION');
        const state = mutation(row, options, Date.now());
        const status = options.action === 'requeue' ? 'pending' : options.action === 'skip' ? 'failed' : row.status;
        if (options.action === 'requeue' && row.status !== 'pending') {
            const depth = await client.query("SELECT COUNT(*) AS count FROM core.message_queue WHERE status IN ('pending','processing')");
            if (Number(depth.rows[0].count) >= require('./queue-admission').MAX_QUEUE_SIZE) fail('OPS_QUEUE_FULL');
        }
        if (options.apply) {
            await client.query(`UPDATE core.message_queue SET delivery_state=$2,status=$3,
                lease_token=NULL,lease_until=NULL,updated_at=NOW(),
                next_attempt_at=CASE WHEN $4 THEN NOW() ELSE next_attempt_at END,
                last_error=CASE WHEN $5 THEN 'OPERATOR_SKIPPED' ELSE last_error END WHERE id=$1`,
            [row.id, state, status, options.action === 'requeue', options.action === 'skip']);
        }
        return {
            applied: options.apply === true, action: options.action,
            packet: summary({ ...row, delivery_state: state, status }),
            ...(options.action === 'staging-confirm' ? { storageReadBackVerified: !!verified } : {})
        };
    });
}

// Read-only evidence for held rows whose sends were never confirmed. Each
// uncertain destination is read back through Thoth by its frozen reference:
// found (the post exists), absent (the whole window was read without it) or
// unknown. Nothing is written, sent or deleted; changes need owner approval.
const REPORT_WINDOW_MS = 6 * 3600_000;
function stageChannel(row, stage) {
    const thread = /^thread:(\d{6,25})$/.exec(stage)?.[1];
    if (thread) return { kind: 'ledger', channelId: thread };
    const index = /^outpipe:(\d+)(?::|$)/.exec(stage)?.[1];
    if (index === undefined) return null;
    const state = row.delivery_state || {};
    const config = state.outpipePlan?.configs?.[Number(index)] ||
        state.routing?.bookRecord?.outpipes_user?.[Number(index)];
    return config?.url ? { kind: 'mirror', url: config.url } : { kind: 'mirror' };
}
async function legacyReport(queue, { limit = 200 } = {}, { reader, resolveChannel }) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) fail('OPS_INVALID_FILTER');
    const rows = (await queue.pool.query(`SELECT * FROM core.message_queue WHERE status='failed'
        AND EXISTS(SELECT 1 FROM jsonb_each(COALESCE(delivery_state->'deliveries','{}'::jsonb)) d
            WHERE d.key NOT LIKE 'staging:%' AND d.value->>'state'='started')
        ORDER BY id LIMIT $1`, [limit])).rows;
    const report = [];
    for (const row of rows) {
        const reference = row.delivery_state?.messageRef;
        const from = new Date(new Date(row.created_at).getTime() - 60_000).toISOString();
        const to = new Date(new Date(row.updated_at).getTime() + REPORT_WINDOW_MS).toISOString();
        const destinations = [];
        for (const [stage, value] of Object.entries(row.delivery_state.deliveries)) {
            if (stage.startsWith('staging:') || value.state !== 'started') continue;
            const target = stageChannel(row, stage);
            let result;
            try {
                const channelId = target?.channelId ||
                    (target?.url ? (new URL(target.url).searchParams.get('thread_id') || await resolveChannel(target.url)) : null);
                result = !reference ? { state: 'unknown', reason: 'no_reference' }
                    : !channelId ? { state: 'unknown', reason: 'destination_unavailable' }
                        : await reader.findReference({ channelId, reference, from, to });
            } catch (error) {
                result = { state: 'unknown', reason: 'read_failed' };
            }
            destinations.push({ stage: stageLabel(stage), kind: target?.kind || 'other',
                result: result.state, reason: result.reason || null });
        }
        const { id, status, createdAt, tenant, book, disposition } = summary(row);
        report.push({ id, status, createdAt, tenant, book, disposition, flow: row.delivery_state?.flow === 2 ? 2 : 1,
            ledgerConfirmed: Object.entries(row.delivery_state.deliveries)
                .some(([stage, value]) => stage.startsWith('thread:') && value.state === 'done'),
            destinations });
    }
    const totals = { found: 0, absent: 0, unknown: 0 };
    for (const entry of report) for (const destination of entry.destinations) totals[destination.result]++;
    return { readOnly: true, rows: report.length, destinations: totals, report };
}

module.exports = { list, inspect, act, summary, legacyReport };
