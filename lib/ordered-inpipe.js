'use strict';

const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { admit, MAX_QUEUE_SIZE } = require('./queue-admission');
const policy = require('./delivery-policy');
const deliveryContext = new AsyncLocalStorage();
const LEASE_MS = 120000;
const MAX_ACTIVE = policy.MAX_ACTIVE;
const MAX_ATTEMPTS = 3;
const uncertainSendSql = `EXISTS(SELECT 1 FROM jsonb_each(
    COALESCE(delivery_state->'deliveries','{}'::jsonb)) d
    WHERE d.key NOT LIKE 'staging:%' AND d.value->>'state'='started')`;
// Legacy packets use the same conservative sender scope. It intentionally spans
// books: a sender's book switch must finish before that sender's next attachment.
const conversationSql = alias => `COALESCE(${alias}.conversation_key,
    COALESCE(${alias}.payload->>'channel','unknown') || ':' ||
    COALESCE(${alias}.payload->'msg'->>'phone', ${alias}.payload->'msg'->>'fractalId','unknown'))`;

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
    constructor(pool, { timers = { setTimeout, clearTimeout } } = {}) {
        this.pool = pool;
        this.timers = timers;
    }
    async transaction(fn) {
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='5s'");
            const value = await fn(client);
            await client.query('COMMIT');
            return value;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally { client.release(); }
    }
    enqueue(item, maxDepth = MAX_QUEUE_SIZE) {
        return admit(this, item, identity(item), maxDepth);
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
                WHEN delivery_state->>'flow'='2' AND delivery_state->>'remainingDestinations'='true'
                    AND retry_count<${policy.MAX_ATTEMPTS}
                    AND COALESCE((delivery_state->>'recoveryDeadline')::timestamptz,
                        (payload->'acceptance'->>'at')::timestamptz+INTERVAL '30 minutes')>NOW()
                    THEN 'pending'
                WHEN lease_token IS NULL OR ${uncertainSendSql} THEN 'failed' ELSE 'pending' END,
            last_error=CASE WHEN lease_token IS NULL OR ${uncertainSendSql}
                THEN 'HELD: expired publication outcome unknown; operator reconciliation required'
                ELSE 'Recovered expired preparation lease' END,
            delivery_state=CASE WHEN delivery_state->>'flow'='2' THEN
                delivery_state || jsonb_build_object('gap',true,'disposition',
                    CASE WHEN ${uncertainSendSql} THEN 'unconfirmed' ELSE 'delayed' END)
                ELSE delivery_state END,
            lease_token=NULL,lease_until=NULL,updated_at=NOW()
            WHERE status='processing' AND (lease_until IS NULL OR lease_until<NOW()) RETURNING id,status`);
    }
    async claim() {
        return this.transaction(async client => {
            // Separate statement gives a fresh READ COMMITTED snapshot AFTER the
            // global claim lock, so competing app instances cannot exceed the cap.
            await client.query('SELECT pg_advisory_xact_lock(708284)');
            await this.recover(client);
            await this.escalate(client);
            const result = await client.query(`WITH
                active AS MATERIALIZED (
                    SELECT delivery_state->'entry'->>'book' AS book
                    FROM core.message_queue WHERE status='processing' AND lease_until>NOW()),
                route_heads AS MATERIALIZED (
                    SELECT ${conversationSql('r')} AS conversation,
                        MIN(id) FILTER(WHERE status<>'failed') AS active_id,
                        MIN(id) AS id
                    FROM core.message_queue r WHERE status<>'done'
                        AND delivery_state->>'entry' IS NULL
                        AND (COALESCE(delivery_state->>'phase','route')='route'
                            OR delivery_state->>'routeBarrier'='true')
                    GROUP BY ${conversationSql('r')}),
                legacy_heads AS MATERIALIZED (
                    SELECT ${conversationSql('l')} AS conversation,MIN(id) AS id
                    FROM core.message_queue l WHERE status<>'done'
                        AND delivery_state->>'flow' IS DISTINCT FROM '2'
                    GROUP BY ${conversationSql('l')}),
                book_heads AS MATERIALIZED (
                    SELECT delivery_state->'entry'->>'book' AS book,MIN(id) AS id
                    FROM core.message_queue WHERE status IN ('pending','processing')
                        AND delivery_state->>'gap' IS DISTINCT FROM 'true'
                        AND delivery_state->'entry'->>'book' IS NOT NULL
                    GROUP BY delivery_state->'entry'->>'book')
                UPDATE core.message_queue q SET
                status='processing',lease_token=$1,lease_until=NOW()+INTERVAL '120 seconds',updated_at=NOW()
                WHERE q.id=(SELECT h.id FROM core.message_queue h
                    WHERE h.status='pending'
                    AND h.retry_count<CASE WHEN h.delivery_state->>'flow'='2' THEN ${policy.MAX_ATTEMPTS} ELSE $2 END
                    AND h.next_attempt_at<=NOW()
                    AND (h.lease_until IS NULL OR h.lease_until<NOW())
                    AND (SELECT COUNT(*) FROM active)<$3
                    AND (h.delivery_state->'entry'->>'book' IS NULL OR
                        (SELECT COUNT(*) FROM active WHERE active.book=h.delivery_state->'entry'->>'book')<2)
                    AND (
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
    async finish(row) {
        if (policy.hasUncertainPublications(row.delivery_state || {}))
            throw Object.assign(new Error('Unresolved publication cannot be completed'), { code: 'INPIPE_HELD' });
        const result = await this.pool.query(`UPDATE core.message_queue SET status='done',lease_token=NULL,
            delivery_state=CASE WHEN delivery_state->>'flow'='2' THEN
                jsonb_set(delivery_state,'{disposition}',to_jsonb(CASE
                    WHEN delivery_state->>'gap'='true' THEN 'delivered_late'::text ELSE 'delivered'::text END))
                ELSE delivery_state END,
            lease_until=NULL,updated_at=NOW() WHERE id=$1 AND lease_token=$2
            AND status='processing' AND lease_until>NOW() RETURNING id`, [row.id, row.lease_token]);
        if (!result.rows.length) throw fenceError();
        row.status='done';
        if(row.delivery_state.flow===2)
            row.delivery_state.disposition=row.delivery_state.gap?'delivered_late':'delivered';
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
        return client.query(`UPDATE core.message_queue SET status='failed',
            delivery_state=delivery_state || jsonb_build_object('escalated',true,
                'recoveryDeadline',COALESCE(delivery_state->>'recoveryDeadline',
                    ((payload->'acceptance'->>'at')::timestamptz+INTERVAL '30 minutes')::text),
                'disposition',CASE WHEN ${uncertainSendSql} THEN 'unconfirmed' ELSE 'unrecoverable' END),
            last_error='RECOVERY_DEADLINE_EXCEEDED: retained for reconciliation',updated_at=NOW()
            WHERE status='pending' AND delivery_state->>'flow'='2'
                AND delivery_state->>'gap'='true'
                AND COALESCE((delivery_state->>'recoveryDeadline')::timestamptz,
                    (payload->'acceptance'->>'at')::timestamptz+INTERVAL '30 minutes')<=NOW()
            RETURNING id`);
    }
    async defer(row, error) {
        const next = policy.disposition(row, error);
        const state = { ...row.delivery_state, ...next };
        const uncertain = policy.hasUncertainPublications(state);
        // A failed destination need not prevent other untouched destinations
        // from getting their first attempt on the next run.
        const remaining = !!state.remainingDestinations &&
            Date.now() < new Date(next.recoveryDeadline).getTime() &&
            (row.retry_count || 0) + 1 < policy.MAX_ATTEMPTS;
        const status = row.payload?.rawPayload?.isGapNotice ||
            ((next.escalated || uncertain) && !remaining) ? 'failed' : 'pending';
        const result = await this.pool.query(`UPDATE core.message_queue SET status=$3,
            retry_count=retry_count+1,next_attempt_at=$4,last_error=$5,delivery_state=$6,
            lease_token=NULL,lease_until=NULL,updated_at=NOW()
            WHERE id=$1 AND lease_token=$2 AND status='processing' RETURNING status`,
        [row.id, row.lease_token, status, next.retryAt,
            `${next.disposition.toUpperCase()}: ${next.failure.stage} ${next.failure.code}${next.failure.httpStatus ? ' HTTP_'+next.failure.httpStatus : ''}`, state]);
        row.delivery_state = state;
        return result.rows[0]?.status || 'fenced';
    }
    async diagnostics(bookKey = null) {
        const result = await this.pool.query(`SELECT
            COUNT(*) FILTER(WHERE status='pending')::int AS pending,
            COUNT(*) FILTER(WHERE status='processing')::int AS active,
            COUNT(*) FILTER(WHERE status='failed')::int AS held,
            COUNT(*) FILTER(WHERE delivery_state->>'gap'='true')::int AS gaps,
            COUNT(*) FILTER(WHERE status='pending' AND (
                EXISTS(SELECT 1 FROM core.message_queue predecessor
                    WHERE predecessor.id<message_queue.id
                        AND predecessor.delivery_state->'entry'->>'book'=message_queue.delivery_state->'entry'->>'book'
                        AND predecessor.status IN ('pending','processing')
                        AND predecessor.delivery_state->>'gap' IS DISTINCT FROM 'true')
            ))::int AS blocked_successors,
            COUNT(*) FILTER(WHERE status<>'done' AND created_at<NOW()-INTERVAL '30 minutes')::int AS overdue,
            EXTRACT(EPOCH FROM NOW()-MIN(created_at) FILTER(WHERE status IN ('pending','processing'))) AS oldest_seconds
            FROM core.message_queue WHERE ($1::text IS NULL OR delivery_state->'entry'->>'book'=$1)`,
        [bookKey]);
        return result.rows[0];
    }
    async retry(row, error) {
        if (row.delivery_state?.flow === 2) return this.defer(row, error);
        const uncertain = Object.values(row.delivery_state?.deliveries || {}).some(value => value.state === 'started');
        const held = uncertain || error.code === 'INPIPE_HELD' || error.code === 'INPIPE_FENCED';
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
            async isolate(stage, work) {
                if (row.delivery_state.flow !== 2) return work();
                try { return await work(); }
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
            async deliver(stage, send, { singleMessage = true, requireReceipt = false, requireAttachment = false, destination = null } = {}) {
                if (this.lost) throw fenceError();
                const previous = row.delivery_state.deliveries?.[stage];
                if (previous?.state === 'done') return previous.receipt;
                if (previous?.state === 'started') throw Object.assign(new Error('Publication outcome unknown'), { code: 'INPIPE_HELD', deliveryStage: stage });
                if (row.delivery_state.flow === 2 && destination) {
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
                const deliveries = { ...row.delivery_state.deliveries, [stage]: { state: 'started' } };
                try { await queue.checkpoint(row, { ...row.delivery_state, deliveries }); }
                catch (error) { this.lastError = error; throw error; }
                try {
                    const response = await send();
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
                    await queue.checkpoint(row, { ...row.delivery_state,
                        deliveries: { ...row.delivery_state.deliveries, [stage]: { state: 'done', receipt } } });
                    return receipt;
                } catch (error) {
                    this.lastError = error;
                    // Only explicit rejections prove this attempt didn't send.
                    // Network errors, 5xx and partial multi-chunk delivery HOLD.
                    const status = error.response?.status;
                    error.deliveryStage ||= stage;
                    if (singleMessage && [429, 403, 400, 401, 404].includes(status)) {
                        const current = { ...row.delivery_state.deliveries };
                        delete current[stage];
                        const cooldowns = { ...row.delivery_state.cooldowns };
                        if (status === 429 && row.delivery_state.flow === 2 && destination) {
                            const delay = require('./discord-retry').retryDelay(error);
                            cooldowns[error.response?.data?.global ? 'discord:global' : destination] =
                                new Date(Date.now() + delay).toISOString();
                        }
                        await queue.checkpoint(row, { ...row.delivery_state, deliveries: current, cooldowns });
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
            try { await this.renew(row); } catch { context.lost = true; }
            finally { renewing = false; }
        }, 20000);
        timer.unref();
        try {
            const value = await (deadline
                ? Promise.race([deliveryContext.run(context, work), deadline])
                : deliveryContext.run(context, work));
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
