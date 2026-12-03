'use strict';

const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { admit, MAX_QUEUE_SIZE } = require('./queue-admission');
const policy = require('./delivery-policy');
const deliveryContext = new AsyncLocalStorage();
const LEASE_MS = 120000;
const MAX_ACTIVE = policy.MAX_ACTIVE;
const MAX_ATTEMPTS = 3;
const startedSql = extra => `EXISTS(SELECT 1 FROM jsonb_each(
    COALESCE(delivery_state->'deliveries','{}'::jsonb)) d
    WHERE d.key NOT LIKE 'staging:%' AND d.value->>'state'='started'${extra})`;
// SQL mirrors of delivery-policy: isMirrorStage / hasLedgerUncertainty.
const mirrorStageSql = `d.key ~ '^outpipe:[0-9]+(:|$)'`;
const uncertainSendSql = startedSql('');
const ledgerUncertainSql = startedSql(` AND NOT (delivery_state ? 'ledger_confirmed_at' AND ${mirrorStageSql})`);
const reconcilableSendSql = startedSql(` AND d.value->'attempt'->'reconcile'->>'kind' IN ('thread','channel','webhook')`);
// Ledger confirmed and only mirrors remain uncertain: per-mirror follow-up.
const mirrorOnlySql = `(delivery_state ? 'ledger_confirmed_at' AND NOT ${ledgerUncertainSql})`;
// The entry is delivered once its ledger is confirmed; late means the ledger
// itself confirmed after a gap (older rows fall back to the gap flag).
const deliveredSql = `CASE WHEN COALESCE(delivery_state->>'ledger_late',delivery_state->>'gap')='true'
    THEN 'delivered_late' ELSE 'delivered' END`;
// At the end of the window, an unread mirror is recorded as "sent" (never resent).
const settleMirrorsSql = `COALESCE((SELECT jsonb_object_agg(d.key, CASE
        WHEN ${mirrorStageSql} AND d.value->>'state'='started'
        THEN d.value || jsonb_build_object('state','sent')
        ELSE d.value END)
    FROM jsonb_each(COALESCE(delivery_state->'deliveries','{}'::jsonb)) d),'{}'::jsonb)`;
// Legacy packets use the same conservative sender scope. It intentionally spans
// books: a sender's book switch must finish before that sender's next attachment.
const conversationSql = alias => `COALESCE(${alias}.conversation_key,
    COALESCE(${alias}.payload->>'channel','unknown') || ':' ||
    COALESCE(${alias}.payload->'msg'->>'phone', ${alias}.payload->'msg'->>'fractalId','unknown'))`;

function settleWithin(promise, timeoutMs, timers) {
    let timer;
    const settled = Promise.resolve(promise).then(() => true, () => true);
    const deadline = new Promise(resolve => {
        timer = timers.setTimeout(() => resolve(false), timeoutMs);
    });
    return Promise.race([settled, deadline]).finally(() => timers.clearTimeout(timer));
}

function identity(item) {
    const channel = item.channel || 'unknown';
    const sender = item.msg?.phone || item.msg?.fractalId || 'unknown';
    const sid = item.messageSid || item.msg?.messageId;
    const scope = channel === 'webhook'
        ? `${item.msg?.tenantSchema}:${item.msg?.fractalId}`
        : channel === 'outbox'
            ? `${item.msg?.tenantSchema}:${item.msg?.fractalId}:${sender}` : sender;
    return {
        conversation: `${channel}:${scope}`,
        provider: sid ? `${channel}:${sid}` : null
    };
}
function fenceError() {
    return Object.assign(new Error('Queue lease lost; publication stopped'), { code: 'INPIPE_FENCED' });
}

class DeliveryCoordinator {
    constructor(pool, { timers = { setTimeout, clearTimeout }, breathSnapshot = null } = {}) {
        this.pool = pool;
        this.timers = timers;
        this.breathSnapshot = breathSnapshot;
    }
    async transaction(fn) {
        let client;
        let phase = 'connect';
        try {
            client = await this.pool.connect();
            phase = 'begin';
            await client.query("BEGIN; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='5s'");
            phase = 'transaction';
            const value = await fn(client);
            phase = 'commit';
            await client.query('COMMIT');
            return value;
        } catch (error) {
            error.dbPhase = phase;
            if (client) await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally { client?.release(); }
    }
    enqueue(item, maxDepth = MAX_QUEUE_SIZE, acceptanceMetadata) {
        return admit(this, item, identity(item), maxDepth, acceptanceMetadata);
    }
    async previousRoute(row) {
        const result = await this.pool.query(`SELECT delivery_state->'routing'->'bookRecord' AS book
            FROM core.message_queue WHERE conversation_key=$1 AND id<$2
                AND delivery_state->'entry' IS NOT NULL
                AND delivery_state->'routing'->'bookRecord' IS NOT NULL
            ORDER BY id DESC LIMIT 1`,[identity(row.payload).conversation,row.id]);
        return result.rows[0]?.book || null;
    }
    async compactDone() {
        // Queue indexes/receipts are durable; repeated text, credentials and
        // cached capsule copies are not a second permanent book archive.
        return this.pool.query(`UPDATE core.message_queue q SET
            payload=jsonb_build_object('channel',payload->'channel','acceptance',payload->'acceptance'),
            delivery_state=(delivery_state-ARRAY['outpipePlan','bookSnapshot','webhookBookSnapshot',
                'provenanceCapsule','engagement','remainingDestinations','cooldowns','discordChunks']) ||
                jsonb_build_object('compacted',true,'routing',jsonb_build_object('bookRecord',
                    CASE WHEN delivery_state->'routing'->'bookRecord' IS NOT NULL THEN
                        jsonb_build_object('id',delivery_state->'routing'->'bookRecord'->'id',
                            'tenant_schema',delivery_state->'routing'->'bookRecord'->'tenant_schema',
                            'fractal_id',delivery_state->'routing'->'bookRecord'->'fractal_id')
                    ELSE NULL END))
            WHERE id IN (SELECT id FROM core.message_queue WHERE status='done'
                AND delivery_state->>'flow'='2' AND delivery_state->>'compacted' IS DISTINCT FROM 'true'
                AND (delivery_state->'staged' IS NULL OR delivery_state->'staged'->>'state'='deleted')
                AND (lease_until IS NULL OR lease_until<NOW())
                AND updated_at<NOW()-INTERVAL '7 days'
                ORDER BY id LIMIT 2000 FOR UPDATE SKIP LOCKED) RETURNING id`);
    }
    async quarantineLegacyOutbox() {
        // Old fast-path sends can have succeeded before their status was saved.
        // No receipt exists to prove non-delivery, even when attempts = 0.
        return this.pool.query(`UPDATE core.outbox_jobs SET status='failed',
            last_error='HELD: legacy publication outcome unknown; reconcile before shared-queue admission',
            updated_at=NOW() WHERE id IN (
                SELECT id FROM core.outbox_jobs WHERE status='pending'
                ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED) RETURNING id`);
    }
    async recover(client = this.pool) {
        // An expired sender that might have posted must NEVER be auto-replayed.
        // A legacy worker has no checkpoints, so its outcome is also unknown.
        return client.query(`UPDATE core.message_queue SET
            status=CASE
                WHEN delivery_state->>'operatorAttempt'='true' THEN 'failed'
                WHEN delivery_state->>'flow'='2' AND ${reconcilableSendSql}
                    AND COALESCE((delivery_state->>'recoveryDeadline')::timestamptz,
                        (payload->'acceptance'->>'at')::timestamptz+INTERVAL '30 minutes')>NOW()
                    THEN 'pending'
                WHEN delivery_state->>'flow'='2' AND ${mirrorOnlySql} THEN 'pending'
                WHEN delivery_state->>'flow'='2' AND delivery_state->>'remainingDestinations'='true'
                    AND retry_count<${policy.MAX_ATTEMPTS}
                    AND COALESCE((delivery_state->>'recoveryDeadline')::timestamptz,
                        (payload->'acceptance'->>'at')::timestamptz+INTERVAL '30 minutes')>NOW()
                    THEN 'pending'
                WHEN lease_token IS NULL OR ${uncertainSendSql} THEN 'failed' ELSE 'pending' END,
            last_error=CASE WHEN delivery_state->>'operatorAttempt'='true'
                THEN 'HELD: operator attempt expired; reconciliation required'
                WHEN delivery_state->>'flow'='2' AND ${reconcilableSendSql}
                    THEN 'Reconcile expired publication before resuming mirrors'
                WHEN delivery_state->>'flow'='2' AND ${mirrorOnlySql}
                    THEN 'Ledger confirmed; mirror follow-up resumed'
                WHEN lease_token IS NULL OR ${uncertainSendSql}
                THEN 'HELD: expired publication outcome unknown; operator reconciliation required'
                ELSE 'Recovered expired preparation lease' END,
            delivery_state=CASE WHEN delivery_state->>'flow'='2' THEN
                delivery_state || jsonb_build_object('gap',true,'disposition',
                    CASE WHEN ${mirrorOnlySql} AND ${uncertainSendSql} THEN 'mirror_pending'
                        WHEN ${ledgerUncertainSql} THEN 'unconfirmed' ELSE 'delayed' END,
                    'mirrorFollowUp',(${mirrorOnlySql} AND ${uncertainSendSql})
                        OR delivery_state->>'mirrorFollowUp'='true',
                    'phase',CASE WHEN ${reconcilableSendSql} OR (${mirrorOnlySql} AND ${uncertainSendSql})
                        THEN 'reconcile' ELSE delivery_state->>'phase' END)
                ELSE delivery_state END,
            lease_token=NULL,lease_until=NULL,updated_at=NOW()
            WHERE status='processing' AND (lease_until IS NULL OR lease_until<NOW()) RETURNING id,status`);
    }
    async claim() {
        return this.transaction(async client => {
            // Keep the cross-instance cap, but do not queue idle workers behind
            // the current claimant. They yield and poll again on the next tick.
            // The next statement still gets a fresh READ COMMITTED snapshot.
            const lock = await client.query('SELECT pg_try_advisory_xact_lock(708284) AS acquired');
            if (!lock.rows[0].acquired) return null;
            await this.recover(client);
            await this.escalate(client);
            const result = await client.query(`WITH
                active AS MATERIALIZED (
                    SELECT delivery_state->'entry'->>'book' AS book
                    FROM core.message_queue WHERE status='processing' AND lease_until>NOW()),
                route_heads AS MATERIALIZED (
                    SELECT ${conversationSql('r')} AS conversation,
                        MIN(id) AS active_id,
                        MIN(id) AS id
                    FROM core.message_queue r WHERE status IN ('pending','processing')
                        AND delivery_state->>'entry' IS NULL
                        AND (COALESCE(delivery_state->>'phase','route')='route'
                            OR delivery_state->>'routeBarrier'='true')
                    GROUP BY ${conversationSql('r')}),
                legacy_heads AS MATERIALIZED (
                    SELECT ${conversationSql('l')} AS conversation,MIN(id) AS id
                    FROM core.message_queue l WHERE status IN ('pending','processing')
                        AND delivery_state->>'flow' IS DISTINCT FROM '2'
                    GROUP BY ${conversationSql('l')}),
                book_heads AS MATERIALIZED (
                    SELECT delivery_state->'entry'->>'book' AS book,MIN(id) AS id
                    FROM core.message_queue WHERE status IN ('pending','processing')
                        AND delivery_state->>'gap' IS DISTINCT FROM 'true'
                        AND delivery_state->'entry'->>'book' IS NOT NULL
                    GROUP BY delivery_state->'entry'->>'book')
                UPDATE core.message_queue q SET
                status='processing',lease_token=$1,lease_until=NOW()+INTERVAL '120 seconds',updated_at=NOW(),
                delivery_state=(q.delivery_state-'operatorRetry') ||
                    CASE WHEN q.delivery_state->>'operatorRetry'='true'
                        THEN '{"operatorAttempt":true}'::jsonb ELSE '{}'::jsonb END
                WHERE q.id=(SELECT h.id FROM core.message_queue h
                    WHERE h.status='pending'
                    AND (h.delivery_state->>'operatorRetry'='true' OR h.delivery_state->>'operatorAttempt'='true' OR
                        h.delivery_state->>'phase'='reconcile' OR
                        h.retry_count<CASE WHEN h.delivery_state->>'flow'='2' THEN ${policy.MAX_ATTEMPTS} ELSE $2 END)
                    AND h.next_attempt_at<=NOW()
                    AND (h.lease_until IS NULL OR h.lease_until<NOW())
                    AND (SELECT COUNT(*) FROM active)<$3
                    AND (h.delivery_state->'entry'->>'book' IS NULL OR
                        (SELECT COUNT(*) FROM active WHERE active.book=h.delivery_state->'entry'->>'book')<2)
                    AND (
                        (h.delivery_state->>'flow'='2' AND h.delivery_state->>'phase'='reconcile')
                        OR
                        (h.delivery_state->>'flow'='2' AND h.delivery_state->>'phase'='deliver'
                            AND NOT EXISTS(SELECT 1 FROM book_heads b
                                WHERE b.book=h.delivery_state->'entry'->>'book' AND b.id<h.id))
                        OR
                        ((h.delivery_state->>'flow' IS DISTINCT FROM '2' OR h.delivery_state->>'phase'='route')
                            AND NOT EXISTS(SELECT 1 FROM route_heads r WHERE r.conversation=${conversationSql('h')}
                                AND CASE WHEN h.payload->'msg'->>'joinCode' IS NOT NULL
                                    AND h.payload->'acceptance'->>'flow'='2'
                                    THEN r.active_id ELSE r.id END<h.id)
                            AND (h.delivery_state->>'flow'='2' OR h.payload->'acceptance'->>'flow'='2' OR NOT EXISTS(
                                SELECT 1 FROM legacy_heads l WHERE l.conversation=${conversationSql('h')} AND l.id<h.id)))
                    )
                    -- First attempts cannot starve behind recovery retries.
                    ORDER BY (h.delivery_state->>'gap'='true') ASC NULLS FIRST,
                        h.next_attempt_at,h.id LIMIT 1 FOR UPDATE OF h SKIP LOCKED)
                RETURNING q.*`, [randomUUID(), MAX_ATTEMPTS, MAX_ACTIVE]);
            return result.rows[0] || null;
        });
    }
    async renew(row) {
        const result = await this.pool.query(`UPDATE core.message_queue
            SET lease_until=NOW()+INTERVAL '120 seconds',updated_at=NOW()
            WHERE id=$1 AND lease_token=$2 AND status='processing' AND lease_until>NOW() RETURNING id`,
        [row.id, row.lease_token]);
        if (!result.rows.length) throw fenceError();
    }
    async checkpoint(row, value) {
        const result = await this.pool.query(`UPDATE core.message_queue SET delivery_state=$3,updated_at=NOW()
            WHERE id=$1 AND lease_token=$2 AND status='processing' AND lease_until>NOW() RETURNING id`,
        [row.id, row.lease_token, value]);
        if (!result.rows.length) throw fenceError();
        row.delivery_state = value;
    }
    // Number an entry once per book, at its first delivery claim. Book delivery is
    // claimed in accepted order, so each book counts 1, 2, 3… in arrival order. One statement: the
    // counter only advances when this lease still owns an unnumbered entry.
    async numberEntry(row) {
        const entry = row.delivery_state?.entry;
        if (!entry || entry.kind === 'notice' || entry.number != null) return entry?.number ?? null;
        const result = await this.pool.query(`WITH target AS (
                SELECT id FROM core.message_queue WHERE id=$1 AND lease_token=$2 AND status='processing'
                    AND lease_until>NOW() AND delivery_state->'entry'->>'number' IS NULL FOR UPDATE),
            n AS (INSERT INTO core.book_entry_counters(book_key,last_number) SELECT $3,1 FROM target
                ON CONFLICT(book_key) DO UPDATE SET last_number=core.book_entry_counters.last_number+1
                RETURNING last_number)
            UPDATE core.message_queue q SET delivery_state=jsonb_set(q.delivery_state,'{entry,number}',to_jsonb(n.last_number)),
                updated_at=NOW() FROM n WHERE q.id=$1 RETURNING n.last_number`, [row.id, row.lease_token, entry.book]);
        if (!result.rows.length) throw fenceError();
        row.delivery_state = { ...row.delivery_state, entry: { ...entry, number: Number(result.rows[0].last_number) } };
        return row.delivery_state.entry.number;
    }
    async finish(row) {
        if (policy.hasUncertainPublications(row.delivery_state || {}))
            throw Object.assign(new Error('Unresolved publication cannot be completed'), { code: 'INPIPE_HELD' });
        const result = await this.pool.query(`UPDATE core.message_queue SET status='done',lease_token=NULL,
            delivery_state=CASE WHEN delivery_state->>'flow'='2' THEN
                delivery_state || jsonb_build_object('all_confirmed_at',NOW()::text,'disposition',${deliveredSql})
                ELSE delivery_state END,
            lease_until=NULL,updated_at=NOW() WHERE id=$1 AND lease_token=$2
            AND status='processing' AND lease_until>NOW() RETURNING id`, [row.id, row.lease_token]);
        if (!result.rows.length) throw fenceError();
        row.status='done';
        if(row.delivery_state.flow===2) row.delivery_state.disposition=policy.deliveredDisposition(row.delivery_state);
    }
    async advance(row, phase, extra = {}) {
        await this.checkpoint(row, { ...row.delivery_state, ...extra, phase });
        const result = await this.pool.query(`UPDATE core.message_queue SET
            status='pending',lease_token=NULL,lease_until=NULL,next_attempt_at=NOW(),updated_at=NOW()
            WHERE id=$1 AND lease_token=$2 AND status='processing' RETURNING id`,
        [row.id, row.lease_token]);
        if (!result.rows.length) throw fenceError();
    }
    async beginRecovery(row, error) {
        const state = { ...row.delivery_state, ...policy.disposition(row,error), phase: 'deliver' };
        const result = await this.pool.query(`UPDATE core.message_queue SET delivery_state=$3,
            lease_token=$4,lease_until=NOW()+INTERVAL '120 seconds',updated_at=NOW()
            WHERE id=$1 AND lease_token=$2 AND status='processing' AND lease_until>NOW() RETURNING *`,
        [row.id,row.lease_token,state,randomUUID()]);
        if (!result.rows.length) throw fenceError();
        return result.rows[0];
    }
    async supersedeFailedRoutes(row) {
        if (!row.payload.msg?.joinCode) return;
        await this.pool.query(`UPDATE core.message_queue old SET
            delivery_state=delivery_state || jsonb_build_object('phase','quarantined',
                'routeBarrier',false,'routeSupersededBy',$2::int),updated_at=NOW()
            WHERE ${conversationSql('old')}=$1 AND id<$2 AND status='failed'
                AND delivery_state->>'entry' IS NULL
                AND (delivery_state->>'flow' IS DISTINCT FROM '2' OR delivery_state->>'gap'='true')`,
        [identity(row.payload).conversation, row.id]);
    }
    async escalate(client = this.pool) {
        // A confirmed ledger entry is complete when its window ends; only its
        // unresolved mirrors are recorded per mirror. Ledger gaps are held.
        return client.query(`UPDATE core.message_queue SET
            status=CASE WHEN ${mirrorOnlySql} THEN 'done' ELSE 'failed' END,
            delivery_state=CASE WHEN ${mirrorOnlySql} THEN
                delivery_state || jsonb_build_object('deliveries',${settleMirrorsSql},
                    'disposition',${deliveredSql},'mirrorFollowUp',false,'all_confirmed_at',NOW()::text)
            ELSE delivery_state || jsonb_build_object('escalated',true,
                'recoveryDeadline',COALESCE(delivery_state->>'recoveryDeadline',
                    ((payload->'acceptance'->>'at')::timestamptz+INTERVAL '30 minutes')::text),
                'disposition',CASE WHEN ${ledgerUncertainSql} THEN 'unconfirmed' ELSE 'unrecoverable' END) END,
            last_error=CASE WHEN ${mirrorOnlySql} THEN 'Ledger confirmed; mirror follow-up window ended'
                ELSE 'RECOVERY_DEADLINE_EXCEEDED: retained for reconciliation' END,
            lease_token=NULL,lease_until=NULL,updated_at=NOW()
            WHERE status='pending' AND delivery_state->>'flow'='2'
                AND delivery_state->>'operatorRetry' IS DISTINCT FROM 'true'
                AND delivery_state->>'operatorAttempt' IS DISTINCT FROM 'true'
                AND delivery_state->>'gap'='true'
                AND COALESCE((delivery_state->>'recoveryDeadline')::timestamptz,
                    (payload->'acceptance'->>'at')::timestamptz+INTERVAL '30 minutes')<=NOW()
            RETURNING id`);
    }
    async defer(row, error) {
        const next = policy.disposition(row, error);
        const state = { ...row.delivery_state, ...next };
        // Ledger confirmed, only mirrors failed: the entry is delivered and its
        // mirrors are followed up (read back, resent once on proven absence).
        const mirrorOnly = !!state.mirrorFollowUp;
        if (mirrorOnly) state.deliveries = policy.settleMirrors(state, { final: next.escalated });
        const uncertain = policy.hasUncertainPublications(state);
        const started = policy.startedPublications(state).map(([, value]) => value);
        const reconcilable = uncertain && started.every(value =>
            ['thread', 'channel', 'webhook'].includes(value.attempt?.reconcile?.kind));
        if (reconcilable && !next.escalated) {
            state.phase = 'reconcile';
            state.gap = true;
            state.disposition = mirrorOnly ? 'mirror_pending' : 'unconfirmed';
            const due = started.map(value => Date.parse(value.attempt.startedAt) +
                Number(value.attempt.timeoutMs || policy.BINARY_UPLOAD_MS) +
                Number(value.attempt.graceMs || policy.RECONCILE_GRACE_MS));
            next.retryAt = new Date(Math.max(Date.now() + Number(error.retryAfterMs || 0),
                Math.min(...due))).toISOString();
        }
        // A failed destination need not prevent other untouched destinations
        // from getting their first attempt on the next run.
        const remaining = !!state.remainingDestinations &&
            Date.now() < new Date(next.recoveryDeadline).getTime() &&
            (row.retry_count || 0) + 1 < policy.MAX_ATTEMPTS;
        if (mirrorOnly && !uncertain) state.phase = 'deliver';
        if (mirrorOnly && next.escalated) Object.assign(state, { mirrorFollowUp: false,
            disposition: policy.deliveredDisposition(state), all_confirmed_at: new Date().toISOString() });
        const status = mirrorOnly && !row.delivery_state.operatorAttempt
            ? (next.escalated ? 'done' : 'pending')
            : row.delivery_state.operatorAttempt || row.payload?.rawPayload?.isGapNotice ||
            (uncertain && !reconcilable) || (next.escalated && !remaining) ? 'failed' : 'pending';
        const result = await this.pool.query(`UPDATE core.message_queue SET status=$3,
            retry_count=retry_count+CASE WHEN $7 THEN 0 ELSE 1 END,
            next_attempt_at=$4,last_error=$5,delivery_state=$6,
            lease_token=NULL,lease_until=NULL,updated_at=NOW()
            WHERE id=$1 AND lease_token=$2 AND status='processing' RETURNING status`,
        [row.id, row.lease_token, status, next.retryAt,
            `${next.disposition.toUpperCase()}: ${next.failure.stage} ${next.failure.code}${next.failure.httpStatus ? ' HTTP_'+next.failure.httpStatus : ''}`,
            state, reconcilable]);
        row.delivery_state = state;
        return result.rows[0]?.status || 'fenced';
    }
    async diagnostics(bookKey = null) {
        const result = await this.pool.query(`SELECT
            COUNT(*) FILTER(WHERE q.status='pending')::int AS pending,
            COUNT(*) FILTER(WHERE q.status='processing')::int AS active,
            COUNT(*) FILTER(WHERE q.status='failed'
                AND q.delivery_state->>'disposition' IS DISTINCT FROM 'skipped')::int AS held,
            COUNT(*) FILTER(WHERE q.delivery_state->>'gap'='true')::int AS gaps,
            COUNT(*) FILTER(WHERE q.status='pending' AND (
                EXISTS(SELECT 1 FROM core.message_queue predecessor
                    WHERE predecessor.id<q.id
                        AND predecessor.delivery_state->'entry'->>'book'=q.delivery_state->'entry'->>'book'
                        AND predecessor.status IN ('pending','processing')
                        AND predecessor.delivery_state->>'gap' IS DISTINCT FROM 'true')
                OR ((q.delivery_state->>'flow' IS DISTINCT FROM '2' OR q.delivery_state->>'phase'='route')
                    AND EXISTS(SELECT 1 FROM core.message_queue predecessor
                        WHERE predecessor.id<q.id
                            AND ${conversationSql('predecessor')}=${conversationSql('q')}
                            AND predecessor.status IN ('pending','processing')
                            AND predecessor.delivery_state->'entry' IS NULL
                            AND (COALESCE(predecessor.delivery_state->>'phase','route')='route'
                                OR predecessor.delivery_state->>'routeBarrier'='true')))
                OR (q.delivery_state->>'flow' IS DISTINCT FROM '2'
                    AND q.payload->'acceptance'->>'flow' IS DISTINCT FROM '2'
                    AND EXISTS(SELECT 1 FROM core.message_queue predecessor
                        WHERE predecessor.id<q.id
                            AND ${conversationSql('predecessor')}=${conversationSql('q')}
                            AND predecessor.status IN ('pending','processing')
                            AND predecessor.delivery_state->>'flow' IS DISTINCT FROM '2')
            )))::int AS blocked_successors,
            COUNT(*) FILTER(WHERE q.status<>'done'
                AND q.delivery_state->>'disposition' IS DISTINCT FROM 'skipped'
                AND q.created_at<NOW()-INTERVAL '30 minutes')::int AS overdue,
            COUNT(*) FILTER(WHERE q.status<>'done' AND ${uncertainSendSql})::int AS unresolved,
            EXTRACT(EPOCH FROM NOW()-MIN(q.created_at) FILTER(
                WHERE q.status<>'done' AND ${uncertainSendSql})) AS oldest_unresolved_seconds,
            EXTRACT(EPOCH FROM NOW()-MIN(q.created_at) FILTER(WHERE q.status IN ('pending','processing'))) AS oldest_seconds
            FROM core.message_queue q WHERE ($1::text IS NULL OR q.delivery_state->'entry'->>'book'=$1)`,
        [bookKey]);
        return result.rows[0];
    }
    async retry(row, error) {
        if (row.delivery_state?.flow === 2) return this.defer(row, error);
        const uncertain = Object.values(row.delivery_state?.deliveries || {}).some(value => value.state === 'started');
        const held = row.delivery_state?.operatorAttempt || uncertain || error.code === 'INPIPE_HELD' || error.code === 'INPIPE_FENCED';
        const result = await this.pool.query(`UPDATE core.message_queue SET retry_count=retry_count+1,
            status=CASE WHEN $3 OR retry_count+1>=$4 THEN 'failed' ELSE 'pending' END,
            next_attempt_at=NOW()+INTERVAL '1 millisecond'*$6,
            last_error=$5,lease_token=NULL,lease_until=NULL,updated_at=NOW()
            WHERE id=$1 AND lease_token=$2 AND status='processing' RETURNING status`,
        [row.id, row.lease_token, held, MAX_ATTEMPTS,
            `${held ? 'HELD: reconciliation required; ' : ''}${error.code || 'PROCESSING_FAILED'}`,
            Math.max(5000 * ((row.retry_count || 0) + 1), Number(error.retryAfterMs) || 0)]);
        return result.rows[0]?.status || 'fenced';
    }
    context(row) {
        const queue = this;
        return {
            row, coordinator: queue, lost: false, signal: null, errors: [],
            async bounded(stage, timeoutMs, work) {
                if (this.lost || this.signal?.aborted) throw fenceError();
                if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work();
                let timer;
                const workPromise = Promise.resolve().then(work);
                const startedAt = new Date().toISOString();
                const startedMs = Date.now();
                const recordTiming = async outcome => {
                    if (this.lost) return;
                    const stageTimings = { ...row.delivery_state.stageTimings,
                        [stage]: {
                            startedAt, completedAt: new Date().toISOString(),
                            durationMs: Math.max(0, Date.now() - startedMs), outcome
                        } };
                    await queue.checkpoint(row, { ...row.delivery_state, stageTimings });
                };
                const deadline = new Promise((_, reject) => {
                    timer = queue.timers.setTimeout(() => {
                        this.controller?.abort();
                        reject(Object.assign(new Error(`Delivery stage ${stage} exceeded its deadline`), {
                            code: 'INPIPE_STAGE_TIMEOUT', deliveryStage: stage
                        }));
                    }, timeoutMs);
                });
                try {
                    const value = await Promise.race([workPromise, deadline]);
                    await recordTiming('confirmed');
                    return value;
                } catch (error) {
                    if (error.code === 'INPIPE_STAGE_TIMEOUT')
                        await settleWithin(workPromise, policy.ABORT_SETTLE_MS, queue.timers);
                    await recordTiming(error.code === 'INPIPE_STAGE_TIMEOUT' ? 'timed_out' : 'failed')
                        .catch(checkpointError => { this.lastError ||= checkpointError; });
                    throw error;
                } finally { queue.timers.clearTimeout(timer); }
            },
            async isolate(stage, work, { timeoutMs = null } = {}) {
                if (row.delivery_state.flow !== 2) return work();
                try {
                    const limit = timeoutMs === null ? policy.stageTimeout(stage) : timeoutMs;
                    return await this.bounded(stage, limit, work);
                }
                catch (error) {
                    error.deliveryStage ||= stage;
                    this.errors.push(error);
                    return null;
                }
            },
            async memo(key, create, member = null) {
                if (this.lost) throw fenceError();
                const prior=member===null ? row.delivery_state[key] : row.delivery_state[key]?.[member];
                if (prior !== undefined) return prior;
                const value = await create();
                const stored=member===null ? value : {...row.delivery_state[key],[member]:value};
                try { await queue.checkpoint(row, { ...row.delivery_state, [key]: stored }); }
                catch (error) { this.lastError = error; throw error; }
                return value;
            },
            async deliver(stage, send, { singleMessage = true, requireReceipt = false, requireAttachment = false,
                destination = null, transportTimeoutMs = policy.TEXT_PUBLICATION_MS, reconcile = null } = {}) {
                if (this.lost || this.signal?.aborted) throw fenceError();
                const previous = row.delivery_state.deliveries?.[stage];
                if (previous?.state === 'done' || previous?.state === 'sent') return previous.receipt || null;
                if (previous?.state === 'started') throw Object.assign(new Error('Publication outcome unknown'), { code: 'INPIPE_HELD', deliveryStage: stage });
                const safeBreathSnapshot = () => {
                    try { return queue.breathSnapshot?.() || null; }
                    catch { return null; }
                };
                if (row.delivery_state.flow === 2 && String(destination || '').startsWith('discord:')) {
                    const cooldown = await queue.pool.query(`SELECT MAX(until_at) AS until_at FROM (
                        SELECT GREATEST(delivery_state->'cooldowns'->>$1,
                            delivery_state->'cooldowns'->>'discord:global') AS until_at
                        FROM core.message_queue WHERE delivery_state ? 'cooldowns') c`, [destination]);
                    const remaining = new Date(cooldown.rows[0]?.until_at || 0).getTime() - Date.now();
                    if (remaining > 0) throw Object.assign(new Error('Destination cooldown'), {
                        code: 'INPIPE_DESTINATION_COOLDOWN', deliveryStage: stage, retryAfterMs: remaining,
                        response: { status: 429 }
                    });
                }
                const attemptBreath = safeBreathSnapshot();
                const started = { state: 'started', attempt: {
                    id: randomUUID(), startedAt: new Date().toISOString(), timeoutMs: transportTimeoutMs,
                    graceMs: policy.RECONCILE_GRACE_MS,
                    ...(reconcile ? { reconcile } : {})
                } };
                if (attemptBreath) started.outpipe = { attempt: attemptBreath };
                const deliveries = { ...row.delivery_state.deliveries, [stage]: started };
                try { await queue.checkpoint(row, { ...row.delivery_state, deliveries }); }
                catch (error) { this.lastError = error; throw error; }
                try {
                    const response = await send();
                    // A transport may resolve after its lease/stage deadline.
                    // Its late receipt cannot certify work after authority ended.
                    if (this.lost) throw fenceError();
                    if (requireReceipt && !response?.data?.id) {
                        throw Object.assign(new Error('Publication receipt missing'), { code: 'INPIPE_HELD' });
                    }
                    if (requireAttachment && !response?.data?.attachments?.[0]?.id)
                        throw Object.assign(new Error('Attachment receipt missing'), { code:'INPIPE_HELD' });
                    // Only retain Discord receipt fields, never credentials or
                    // an axios request/config object.
                    const receipt = response?.data || response?.status ? { status: response.status, data: {
                        id: response.data?.id, attachments: response.data?.attachments || []
                    } } : null;
                    const confirmedBreath = safeBreathSnapshot();
                    const inpipeBreath = row.payload?.acceptance?.inpipe?.breathCount;
                    const breathDelta = Number.isSafeInteger(inpipeBreath) &&
                        Number.isSafeInteger(attemptBreath?.breathCount)
                        ? attemptBreath.breathCount - inpipeBreath : null;
                    const outpipe = {
                        ...(attemptBreath ? { attempt: attemptBreath } : {}),
                        ...(confirmedBreath ? { confirmed: confirmedBreath } : {}),
                        ...(breathDelta === null ? {} : { inpipeToAttemptBreathDelta: breathDelta })
                    };
                    const settledAttempt = {
                        ...started.attempt, transportSettledAt: new Date().toISOString(),
                        transportOutcome: 'receipt'
                    };
                    await queue.checkpoint(row, { ...row.delivery_state,
                        deliveries: { ...row.delivery_state.deliveries, [stage]: {
                            state: 'done', receipt, attempt: settledAttempt,
                            confirmedAt: new Date().toISOString(),
                            ...(Object.keys(outpipe).length ? { outpipe } : {})
                        } } });
                    return receipt;
                } catch (error) {
                    this.lastError = error;
                    // Only explicit rejections prove this attempt didn't send.
                    // Network errors, 5xx and partial multi-chunk delivery HOLD.
                    const status = error.response?.status;
                    error.deliveryStage ||= stage;
                    const settledAttempt = {
                        ...started.attempt, transportSettledAt: new Date().toISOString(),
                        transportOutcome: [429, 403, 400, 401, 404].includes(status)
                            ? 'rejected' : 'ambiguous'
                    };
                    if (singleMessage && [429, 403, 400, 401, 404].includes(status)) {
                        const current = { ...row.delivery_state.deliveries };
                        current[stage] = {
                            state: 'rejected', attempt: settledAttempt,
                            ...(attemptBreath ? { outpipe: { attempt: attemptBreath, rejectedStatus: status } } : {}),
                            ...(policy.providerDetail(error) ? { rejectedDetail: policy.providerDetail(error) } : {})
                        };
                        const cooldowns = { ...row.delivery_state.cooldowns };
                        if (status === 429 && row.delivery_state.flow === 2 && destination) {
                            const delay = require('./discord-retry').retryDelay(error);
                            cooldowns[error.response?.data?.global ? 'discord:global' : destination] =
                                new Date(Date.now() + delay).toISOString();
                        }
                        await queue.checkpoint(row, { ...row.delivery_state, deliveries: current, cooldowns });
                    } else if (!this.lost && row.delivery_state.deliveries?.[stage]?.state === 'started' &&
                        row.delivery_state.deliveries?.[stage]?.attempt?.id === started.attempt.id) {
                        const current = { ...row.delivery_state.deliveries,
                            [stage]: { ...row.delivery_state.deliveries[stage], attempt: settledAttempt } };
                        await queue.checkpoint(row, { ...row.delivery_state, deliveries: current });
                    }
                    throw error;
                }
            }
        };
    }
    async run(row, work) {
        row.delivery_state ||= {};
        const context = this.context(row);
        const abort = new AbortController();
        context.signal = abort.signal;
        context.controller = abort;
        let deadlineTimer;
        const deadline = row.delivery_state.flow === 2 ? new Promise((_, reject) => {
            deadlineTimer = this.timers.setTimeout(() => {
                context.lost = true;
                abort.abort();
                reject(Object.assign(new Error('Foreground attempt deadline exceeded'), { code: 'INPIPE_ATTEMPT_TIMEOUT' }));
            }, policy.ATTEMPT_MS);
        }) : null;
        let renewing = false;
        const timer = setInterval(async () => {
            if (renewing || context.lost) return;
            renewing = true;
            try { await this.renew(row); } catch { context.lost = true; abort.abort(); }
            finally { renewing = false; }
        }, 20000);
        timer.unref();
        const workPromise = Promise.resolve().then(() => deliveryContext.run(context, work));
        try {
            const value = await (deadline
                ? Promise.race([workPromise, deadline])
                : workPromise);
            if (context.lost) throw fenceError();
            if (context.lastError) throw context.lastError;
            if (context.errors.length) throw context.errors[0];
            return value;
        }
        catch (error) {
            // Transient, bounded handoff only. Never serialize this into a row,
            // capsule, diagnostic or response.
            if (context.preparedMedia) error.preparedMedia = context.preparedMedia;
            throw error;
        }
        finally { clearInterval(timer); this.timers.clearTimeout(deadlineTimer); }
    }
}

// Publication helpers use the context only for durable queued messages.
async function orderedDelivery(stage, send, options) {
    const context = deliveryContext.getStore();
    return context ? context.deliver(stage, send, options) : send();
}
// Compatibility name only; both schedulers use this same implementation/table.
module.exports = { DeliveryCoordinator, OrderedInpipe: DeliveryCoordinator, orderedDelivery, deliveryContext, identity, LEASE_MS, MAX_ACTIVE, MAX_ATTEMPTS };
