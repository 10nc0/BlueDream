const crypto = require('crypto');
const { writeDrop } = require('./drop-writer');
const axios = require('axios');
const FormData = require('form-data');
const { buildCapsule } = require('../utils/message-capsule');
const fractalId = require('../utils/fractal-id');
const { pinJson } = require('../utils/ipfs-pinner');
const { routeUserOutput } = require('./outpipes/router');
const { buildSenderLabel, mediaUploadOptions } = require('./outpipes/base'); // canonical Discord sender/media helpers
const { assertValidSchemaName, VALID_SCHEMA_PATTERN } = require('./validators');
const { detectLanguage } = require('../utils/language-detector');
const { urlToMime } = require('../utils/media-type');
const { resolveBuffer } = require('./attachment-packet');
const format = require('pg-format');
const phiBreathe = require('./phi-breathe');
const { LIVE_PHONE_SQL } = require('./access-expiry');
const { OrderedInpipe, orderedDelivery, deliveryContext } = require('./ordered-inpipe');
const { retryDelay } = require('./discord-retry');
const { hold, bookSnapshot, requireMedia, confirmedMediaReference } = require('./inpipe-preparation');
const { isDeliveryAuthority } = require('./delivery-environment');
const { MAX_QUEUE_SIZE } = require('./queue-admission');
const deliveryPolicy = require('./delivery-policy');
const { resolveWebhookChannel } = require('./discord-webhooks');
const { MediaStaging } = require('./media-staging');
const { errorDetails } = require('./log-format');
const { isTransientDatabaseError } = require('./db-resolver');

// Phone-bearing channels; all others store phone_number = null (Telegram, LINE, email).
// Password reset is gated on phone activation — non-phone users silent-fail on reset.
const PHONE_CHANNELS = new Set(['twilio']);

// ═══════════════════════════════════════════════════════════════
// DURABLE MESSAGE QUEUE: PostgreSQL-backed with conversation ordering
// ═══════════════════════════════════════════════════════════════
// Architecture:
//   Sender-ordered routing freezes book affinity before slow media work.
//   At most four workers globally; delivery order is book-local across senders.
//   Fenced leases and per-destination receipts survive restarts.
//   Failures open durable gaps; unknown sends are held without blocking successors.
//   Never blindly reset failed/processing rows: see docs/inpipe-ordering.md.
//
// Processing loop (not interval):
//   Bounded continuous async loops with adaptive gaps between messages.
//   Normal load: 500ms gap (safe: ~2/sec vs Discord's 5/5sec per route).
//   Burst mode (queue > 5): 200ms gap (~5/sec globally across routes).
//   No dead-wait: loop polls at 100ms when idle.
//   Graceful shutdown: stopQueueProcessor() sets _queueShutdown=true and
//     wakes any in-progress sleep. The loop checks the flag (a) at the top
//     of each iteration, (b) immediately after dequeueItem() returns, and
//     (c) after processQueuedMessage() returns — guaranteeing at most one
//     in-flight message per worker completes before the loops exit (finish-then-stop,
//     never drain). Any item dequeued during the shutdown window stays in
//     `processing` state and is recovered only after its bounded lease expires.
//
// Rate limits respected:
//   Discord API: 5 req/5sec per route — we write to different threads so
//                burst mode (200ms) stays under the global 50 req/sec cap.
//   LINE Content API: 2000 req/min — 5/sec is 300/min, well within limit.
//   Webhook intake is independent of delivery pacing and ACKs after DB commit.
// ═══════════════════════════════════════════════════════════════

const IDEMPOTENCY_TTL_INTERVAL = '6 hours';
const NORMAL_GAP_MS  = 500;
const BURST_GAP_MS   = 200;
const BURST_THRESHOLD = 5;

let _pool = null;
let _cachedDepth = 0;
let _depthCacheTime = 0;
let _depthRead = null;
const DEPTH_CACHE_TTL_MS = 200;

let _queueShutdown = false;
const _queueWakes = new Set();
const PROCESS_BOOT_ID = crypto.randomUUID();
let packetClockSequence = 0;

function capturePacketBreath(kind) {
    const now = Date.now();
    const timing = phiBreathe.heartbeatTiming || {};
    const breathObservedAt = Number.isFinite(timing.observedAt)
        ? new Date(timing.observedAt).toISOString() : null;
    const breathCount = Number.isSafeInteger(phiBreathe.phiBreatheCount)
        ? phiBreathe.phiBreatheCount : null;
    const breathFresh = typeof phiBreathe.isCounterReady === 'function'
        ? phiBreathe.isCounterReady() : !!timing.fresh;
    return {
        kind,
        runtime: isDeliveryAuthority() ? 'production' : 'development',
        instanceBootId: PROCESS_BOOT_ID,
        sequence: ++packetClockSequence,
        eventAtLocal: new Date(now).toISOString(),
        breathCount,
        breathObservedAt,
        breathAgeMs: breathObservedAt ? Math.max(0, now - Date.parse(breathObservedAt)) : null,
        breathFresh,
        breathLeader: typeof phiBreathe.isLeader === 'function'
            ? phiBreathe.isLeader() : !!timing.owned
    };
}

function safeQueueError(error) {
    const token = (value, fallback) => {
        const text = String(value || fallback);
        return /^[A-Za-z0-9_]{1,40}$/.test(text) ? text : 'UNKNOWN';
    };
    return {
        ...errorDetails(error),
        errorName: token(error?.name, 'Error'),
        errorCode: token(error?.code, 'UNKNOWN')
    };
}

function _interruptibleSleep(ms) {
    return new Promise(resolve => {
        const wake = () => { clearTimeout(timer); _queueWakes.delete(wake); resolve(); };
        const timer = setTimeout(wake, ms);
        _queueWakes.add(wake);
    });
}

const MESSAGE_QUEUE = { get length() { return _cachedDepth; } };

function getCachedDepth() { return _cachedDepth; }

function setPool(pool) { _pool = pool; }

async function totalQueueDepth() {
    const now = Date.now();
    if (now - _depthCacheTime < DEPTH_CACHE_TTL_MS) return _cachedDepth;
    if (!_depthRead) {
        const source = _pool;
        _depthRead = source.query(`SELECT COUNT(*) AS c FROM core.message_queue WHERE status IN ('pending','processing')`)
            .then(r => {
                if (_pool === source) {
                    _cachedDepth = parseInt(r.rows[0].c, 10);
                    _depthCacheTime = Date.now();
                }
                return _cachedDepth;
            })
            .catch(() => _cachedDepth)
            .finally(() => { _depthRead = null; });
    }
    return _depthRead;
}

async function enqueueItem(item) {
    const result = await new OrderedInpipe(_pool).enqueue(
        item, MAX_QUEUE_SIZE, capturePacketBreath('inpipe')
    );
    _depthCacheTime = 0;
    for (const wake of [..._queueWakes]) wake();
    return result;
}

async function dequeueItem() {
    if (!isDeliveryAuthority()) throw new Error('Development queue processing disabled');
    const row = await new OrderedInpipe(_pool).claim();
    if (!row) return null;
    const item = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    item._queueId = row.id;
    item._queueRow = row;
    return item;
}

async function recoverStaleProcessing(logger) {
    if (!isDeliveryAuthority()) return;
    try {
        const r = await new OrderedInpipe(_pool).recover();
        if (r.rowCount > 0) {
            logger.warn({ recovered: r.rowCount }, 'Expired ingestion leases recovered or explicitly held for reconciliation');
        }
        const pending = await _pool.query(`SELECT COUNT(*) AS c FROM core.message_queue WHERE status = 'pending'`);
        const depth = parseInt(pending.rows[0].c, 10);
        if (depth > 0) {
            logger.info({ queueDepth: depth }, `📥 Resuming with ${depth} queued messages from previous session`);
        }
    } catch (err) {
        logger.error({ err }, 'Queue recovery failed');
    }
}

async function cleanupDoneMessages(pool, logger) {
    if (!isDeliveryAuthority()) return;
    try {
        const r = await pool.query(`DELETE FROM core.message_queue WHERE status='done'
            AND delivery_state->>'flow' IS DISTINCT FROM '2'
            AND last_error IS NULL AND updated_at < NOW() - INTERVAL '7 days'`);
        if (r.rowCount > 0) {
            logger.info({ purged: r.rowCount }, '🧹 Purged completed/failed queue entries');
        }
    } catch (err) {
        throw err; // shared maintenance scheduler owns reporting and retry.
    }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ═══════════════════════════════════════════════════════════════
// QUEUE PROCESSOR: continuous adaptive async loop
// ═══════════════════════════════════════════════════════════════
// The processor does not use a polling interval — a gap is inserted
// between messages; instead an explicit gap is inserted after each message.
// Gap adapts to queue depth: burst mode shortens it when load is high.
// Dispatches via item.channel — adding a channel requires zero changes here.
function startQueueProcessor(deps) {
    if (!isDeliveryAuthority()) return { stop: async () => {}, done: Promise.resolve() };
    if (!deps.maintenance) throw new Error('Inpipe maintenance scheduler not initialized');
    const { logger, channelRegistry } = deps;
    _queueShutdown = false;
    const workerCount = deps.inpipeWorkers ?? deliveryPolicy.MAX_ACTIVE;
    if (!Number.isInteger(workerCount) || workerCount < 1 || workerCount > deliveryPolicy.MAX_ACTIVE)
        throw new Error(`Inpipe workers must be between 1 and ${deliveryPolicy.MAX_ACTIVE}`);
    const coordinator = new OrderedInpipe(_pool, {
        breathSnapshot: () => capturePacketBreath('outpipe')
    });
    const staging = deps.mediaStaging || createMediaStaging(coordinator,deps);
    const stagedDeps = { ...deps, mediaStaging: staging };

    logger.info({
        normalGapMs: NORMAL_GAP_MS,
        burstGapMs: BURST_GAP_MS,
        burstThreshold: BURST_THRESHOLD,
        workers: workerCount,
        runtime: 'production',
        instanceBootId: PROCESS_BOOT_ID
    }, '⚙️ Queue processor started (PostgreSQL-backed, adaptive async loop)');

    // Claim transactions already serialize globally in PostgreSQL. Racing four
    // local connections for that same lock only multiplies timeout failures.
    // Serialize the short claim, never the slow media/delivery work after it.
    let claiming = false;
    let nextClaimAt = 0;
    let dequeueFailures = 0;
    let lastWarningAt = 0;
    let warningsSuppressed = 0;
    const runLoop = async function loop() {
        let idlePolls = 0;
        while (!_queueShutdown) {
            const hermes = deps.bots?.hermes;
            const botReady = hermes?.client?.isReady ? hermes.client.isReady() : hermes?.isReady?.();
            // Webhooks can durably enqueue during warm-up, but never claim a
            // delivery lease or produce an unanchored stamp before dependencies.
            if (!botReady || !phiBreathe.isCounterReady()) {
                await _interruptibleSleep(250);
                continue;
            }
            const databaseRetryMs = Math.max(deps.maintenance.databaseRetryMs, nextClaimAt - Date.now());
            if (databaseRetryMs > 0) {
                await _interruptibleSleep(databaseRetryMs);
                continue;
            }
            if (claiming) {
                await _interruptibleSleep(100);
                continue;
            }
            let item;
            let retryWait = 0;
            claiming = true;
            try {
                item = await dequeueItem();
                if (dequeueFailures) logger.info({
                    attempts: dequeueFailures, count: warningsSuppressed,
                    instanceBootId: PROCESS_BOOT_ID
                }, 'Inpipe database access recovered; queue polling resumed');
                dequeueFailures = 0;
                lastWarningAt = 0;
                warningsSuppressed = 0;
            } catch (err) {
                dequeueFailures++;
                const backoffMs = Math.max(deps.maintenance.deferDatabaseError(err),
                    Math.min(1000 * Math.pow(2, dequeueFailures - 1), 30000));
                nextClaimAt = Date.now() + backoffMs;
                const transient = isTransientDatabaseError(err);
                // Keep the first outage visible, summarize repeats once/minute,
                // and never suppress permanent SQL/schema/programming errors.
                if (!transient || !lastWarningAt || Date.now() - lastWarningAt >= 60000) {
                    logger[transient ? 'warn' : 'error']({
                        ...safeQueueError(err), phase: err.dbPhase,
                        backoffMs, attempt: dequeueFailures, count: warningsSuppressed,
                        total: _pool.totalCount, idle: _pool.idleCount, waiting: _pool.waitingCount,
                        instanceBootId: PROCESS_BOOT_ID
                    }, transient ? 'Inpipe database unavailable — retrying; packets retained' : 'dequeueItem failed — backing off');
                    lastWarningAt = Date.now();
                    warningsSuppressed = 0;
                } else warningsSuppressed++;
                retryWait = backoffMs;
            } finally { claiming = false; }
            if (retryWait) {
                await _interruptibleSleep(retryWait);
                continue;
            }

            if (_queueShutdown) break;

            if (!item) {
                // Empty queues should not run four multi-statement claims ten
                // times a second. New local intake wakes these sleeps early.
                idlePolls = Math.min(idlePolls + 1, 4);
                await _interruptibleSleep(Math.min(2000, 100 * 2 ** idlePolls));
                continue;
            }
            idlePolls = 0;

            const startTime = Date.now();
            const ref = crypto.createHash('sha256')
                .update(String(item.messageSid || item.msg?.messageId || item._queueId))
                .digest('hex').slice(0, 16);
            const channel = channelRegistry[item.channel];

            if (!channel && item.channel !== 'outbox') {
                logger.error({ channelName: item.channel, messageSid: item.messageSid }, 'Unknown channel — retaining failed queue item for operator review');
                await new OrderedInpipe(_pool).retry(item._queueRow, { code: 'INPIPE_HELD' }).catch(() => {});
                continue;
            }

            let processed = false;
            try {
                processed = await processQueuePhase(coordinator, item._queueRow, channel, stagedDeps);
            } catch (error) {
                const outcome = await handlePacketFailure(coordinator,item._queueRow,error,stagedDeps)
                    .catch(() => ({status:'unknown',row:item._queueRow}));
                item._queueRow=outcome.row;
                const newStatus=outcome.status;
                const depth = await totalQueueDepth();
                const isFailed = newStatus === 'failed';
                const code = /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : 'PROCESSING_FAILED';
                const failure = deliveryPolicy.fault(error, error.deliveryStage || item._queueRow.delivery_state?.phase);
                const state = item._queueRow.delivery_state || {};
                const retryMs = Math.max(0,Date.parse(state.retryAt || '')-Date.now()) || 0;
                const recoveryMs = Math.max(0,Date.parse(state.recoveryDeadline || '')-Date.now()) || 0;
                logger[isFailed ? 'warn' : 'error'](`Inpipe delivery outcome=${newStatus} ref=${ref} queue=${item._queueId} code=${code} stage=${failure.stage} http=${failure.httpStatus || '-'} provider=${failure.providerCode || '-'}${failure.providerDetail ? ` detail=${JSON.stringify(failure.providerDetail)}` : ''} disposition=${state.disposition || '-'} retryMs=${retryMs} recoveryMs=${recoveryMs} depth=${depth}`);
            }

            if (processed) {
                const finished = await new OrderedInpipe(_pool).finish(item._queueRow).then(() => true).catch(async err => {
                    await new OrderedInpipe(_pool).retry(item._queueRow, err).catch(() => {});
                    logger.error(`Inpipe delivery outcome=completion_failed ref=${ref} queue=${item._queueId}`);
                    return false;
                });
                const depth = await totalQueueDepth();
                if (finished) logger.info(`Inpipe delivery outcome=done ref=${ref} queue=${item._queueId} elapsedMs=${Date.now() - startTime} depth=${depth}`);
            }

            if (_queueShutdown) break;

            // Routing/preparation are not publications. Pacing each of those
            // phases would multiply delivery latency by the number of phases.
            if (!processed) continue;
            const depth = await totalQueueDepth();
            const gap = depth >= BURST_THRESHOLD ? BURST_GAP_MS : NORMAL_GAP_MS;
            const elapsed = Date.now() - startTime;
            const wait = Math.max(0, gap - elapsed);
            if (wait > 0) await _interruptibleSleep(wait);
        }
        logger.info('⛔ Queue processor stopped (graceful shutdown complete)');
    };
    const loopDone = Promise.all(Array.from({ length: workerCount }, () => runLoop()));
    const ready = () => !_queueShutdown && isDeliveryAuthority() && phiBreathe.isCounterReady();
    const mediaReady = () => {
        const bot = deps.bots?.hermes;
        return ready() && !!(bot?.client?.isReady ? bot.client.isReady() : bot?.isReady?.());
    };
    const cleanupStops = [
        deps.maintenance.periodic('inpipe-temporary-media', () =>
            staging.cleanup({ authority: isDeliveryAuthority() }), 60000, { ready: mediaReady }),
        deps.maintenance.periodic('inpipe-index-compaction', () => coordinator.compactDone(), 60000, { ready }),
        deps.maintenance.periodic('inpipe-unresolved-summary', () => summarizeUnresolvedEntries(coordinator), 60000, { ready }),
        deps.maintenance.periodic('inpipe-diagnostics', async () => {
            const info = await coordinator.diagnostics();
            logger.info(`Inpipe backlog pending=${info.pending} active=${info.active} held=${info.held} gaps=${info.gaps} blocked=${info.blocked_successors} unresolved=${info.unresolved} unresolvedOldestSec=${Math.round(info.oldest_unresolved_seconds || 0)} overdue=${info.overdue} oldestSec=${Math.round(info.oldest_seconds || 0)}`);
        }, 60000, { ready })
    ];

    return {
        stop() {
            for (const stop of cleanupStops) stop();
            _queueShutdown = true;
            for (const wake of [..._queueWakes]) wake();
            return loopDone;
        },
        done: loopDone
    };
}

// Routing is a short, sender-ordered phase. Freeze it BEFORE slow media work.
async function resolvePacketRoute(msg, rawPayload, channelName, deps) {
    const context = deliveryContext.getStore();
    const row = context.row;
    let bookRecord, book;
    if (channelName === 'webhook' || channelName === 'outbox') {
        assertValidSchemaName(msg.tenantSchema);
        bookRecord = { tenant_schema: msg.tenantSchema, fractal_id: msg.fractalId };
        book = channelName === 'outbox' ? rawPayload.book : await bookSnapshot('webhookBookSnapshot', async () => {
            const result = await deps.pool.query(format(`SELECT id,fractal_id,name,output_01_url,output_0n_url,output_credentials,outpipes_user FROM %I.books WHERE fractal_id=$1`, msg.tenantSchema), [msg.fractalId]);
            return result.rows[0];
        });
        if (!book || book.fractal_id !== msg.fractalId) throw hold('Delivery book snapshot mismatch');
    } else {
        const routing = await context.memo('routing', async () => routeMessage(deps.pool, msg, deps.logger,
            msg.joinCode ? null : await context.coordinator.previousRoute(row)));
        bookRecord = routing.bookRecord;
        if (!bookRecord || bookRecord.status !== 'active')
            return { phase: 'deliver', routeBarrier: true };
        assertValidSchemaName(bookRecord.tenant_schema);
        book = await bookSnapshot('bookSnapshot', async () => {
            const result = await deps.pool.query(format(`SELECT id,name,fractal_id,output_credentials,outpipes_user FROM %I.books WHERE fractal_id=$1`, bookRecord.tenant_schema), [bookRecord.fractal_id]);
            return result.rows[0];
        });
        if (!book) throw Object.assign(new Error('Routing book no longer exists'), { code: 'INPIPE_ROUTE_INVALID' });
        if (PHONE_CHANNELS.has(msg.channel)) {
            await context.memo('engagement', async () => {
                await deps.pool.query(`INSERT INTO core.book_engaged_phones
                    (book_registry_id,phone,is_creator,first_engaged_at,last_engaged_at)
                    VALUES($1,$2,FALSE,$3,$3) ON CONFLICT(book_registry_id,phone) DO UPDATE
                    SET last_engaged_at=GREATEST(core.book_engaged_phones.last_engaged_at,EXCLUDED.last_engaged_at)`,
                [bookRecord.id, msg.phone, row.payload.acceptance.at]);
                return true;
            });
        }
        await context.coordinator?.supersedeFailedRoutes(row);
    }
    return {
        phase: 'deliver',
        entry: { book: `${bookRecord.tenant_schema}:${bookRecord.fractal_id}`,
            tenant: bookRecord.tenant_schema, fractalId: bookRecord.fractal_id,
            index: row.id, acceptedAt: row.payload.acceptance.at,
            ...(rawPayload.isGapNotice || rawPayload.isDeliverySummary ? { kind: 'notice' } : {}) }
    };
}

async function processQueuePhase(queue, row, channel, deps) {
    const item = row.payload;
    if (item.acceptance?.flow === 2 && !row.delivery_state?.flow)
        await queue.checkpoint(row, { ...row.delivery_state, flow: 2, phase: 'route' });
    let next;
    await queue.run(row, async () => {
        const context = deliveryContext.getStore();
        context.staging = row.delivery_state.flow === 2 ? deps.mediaStaging : null;
        const work = async () => {
            if (row.delivery_state.phase === 'reconcile')
                await reconcileUncertainPublications(queue, row, deps, context);
            if (row.delivery_state.phase === 'route') {
                next = await resolvePacketRoute(item.msg, item.rawPayload, item.channel, deps);
            } else {
                if (row.delivery_state.flow === 2) {
                    await queue.numberEntry(row);
                    await queue.checkpoint(row, { ...row.delivery_state, remainingDestinations: true });
                }
                await processQueuedMessage(item.msg, item.rawPayload, channel, deps, item.channel);
                if (row.delivery_state.flow === 2) {
                    const remaining = context.errors.some(error =>
                        error.code !== 'INPIPE_HELD' && error.code !== 'INPIPE_FENCED' &&
                        row.delivery_state.deliveries?.[error.deliveryStage]?.state !== 'started');
                    // Once the ledger is confirmed, failures confined to mirrors
                    // are mirror status, not an entry-level gap or alarm.
                    const failures = [...context.errors, context.lastError].filter(Boolean);
                    const mirrorFollowUp = !!row.delivery_state.ledger_confirmed_at && failures.length > 0 &&
                        failures.every(deliveryPolicy.isMirrorFailure);
                    await queue.checkpoint(row, { ...row.delivery_state, remainingDestinations: remaining,
                        mirrorFollowUp });
                }
            }
        };
        if (item.msg.hasMedia && context.staging) await context.staging.withSlot(work);
        else await work();
    });
    if (next) {
        await queue.advance(row, next.phase, next);
        return false;
    }
    return true;
}

// Where Thoth should read back an uncertain publication. A threadless mirror
// webhook is resolved through the webhook's own URL from the frozen plan.
async function readBackChannel(row, stage, target) {
    if (target?.kind === 'thread') return target.threadId;
    if (target?.kind === 'channel') return target.channelId;
    if (target?.kind !== 'webhook') return null;
    const index = /^outpipe:(\d+)(?::|$)/.exec(stage)?.[1];
    const url = index === undefined ? null : row.delivery_state.outpipePlan?.configs?.[Number(index)]?.url;
    return url ? resolveWebhookChannel(url) : null;
}

async function reconcileUncertainPublications(queue, row, deps, context) {
    const uncertain = deliveryPolicy.startedPublications(row.delivery_state);
    if (!uncertain.length) {
        await queue.checkpoint(row, { ...row.delivery_state, phase: 'deliver' });
        return;
    }
    const reader = deps.bots?.thoth?.reconcileMessages ? deps.bots.thoth : null;
    for (const [stage, delivery] of uncertain) {
        const target = delivery.attempt?.reconcile;
        // Once the ledger is confirmed, a mirror nobody can read is recorded as
        // "sent" on that mirror only; it never holds the entry.
        const mirror = !!row.delivery_state.ledger_confirmed_at && deliveryPolicy.isMirrorStage(stage);
        const holdFor = (error, reconciliation) => {
            context.errors.push(Object.assign(error, { deliveryStage: 'reconcile', reconcileStage: stage }));
            return queue.checkpoint(row, { ...row.delivery_state, reconciliation });
        };
        const settle = (state, extra = {}) => queue.checkpoint(row, { ...row.delivery_state, deliveries: {
            ...row.delivery_state.deliveries, [stage]: { ...delivery, state, ...extra }
        } });
        const sent = () => settle('sent');
        if (!target || !reader) {
            if (mirror) { await sent(); continue; }
            await holdFor(Object.assign(new Error('Destination cannot be reconciled safely'), {
                code: 'INPIPE_RECONCILE_UNAVAILABLE', retryAfterMs: 60_000
            }), { ...(row.delivery_state.reconciliation || {}), lastOutcome: 'unsupported_destination',
                holdReason: 'No read-only verifier is available for this destination' });
            continue;
        }
        const attemptAt = Date.parse(delivery.attempt.startedAt);
        const transportSettledAt = Date.parse(delivery.attempt.transportSettledAt);
        const dueAt = attemptAt + Number(delivery.attempt.timeoutMs || deliveryPolicy.BINARY_UPLOAD_MS) +
            Number(delivery.attempt.graceMs || deliveryPolicy.RECONCILE_GRACE_MS);
        if (!Number.isFinite(attemptAt)) continue;
        if (!Number.isFinite(transportSettledAt) || transportSettledAt < attemptAt ||
            transportSettledAt > Date.now()) {
            await holdFor(Object.assign(new Error('Prior transport has not settled'), {
                code: 'INPIPE_ATTEMPT_UNSETTLED', retryAfterMs: 30_000
            }), { ...(row.delivery_state.reconciliation || {}), lastOutcome: 'transport_unsettled',
                holdReason: 'Prior transport has not confirmed it stopped; no absence check is safe' });
            continue;
        }
        if (Date.now() < dueAt) {
            await holdFor(Object.assign(new Error('Prior publication is still inside its settle window'), {
                code: 'INPIPE_RECONCILE_WAIT', retryAfterMs: Math.max(1, dueAt - Date.now())
            }), { ...(row.delivery_state.reconciliation || {}), lastOutcome: 'settling',
                holdReason: 'Waiting for the prior bounded send to settle' });
            continue;
        }

        const reconciliation = {
            ...(row.delivery_state.reconciliation || {}),
            attempts: (row.delivery_state.reconciliation?.attempts || 0) + 1,
            lastAt: new Date().toISOString(),
            lastOutcome: 'reading'
        };
        await queue.checkpoint(row, { ...row.delivery_state, reconciliation });
        const backoff = Math.min(60_000, 5000 * 2 ** Math.min(reconciliation.attempts - 1, 4));
        let result;
        try {
            result = await context.bounded('reconcile', deliveryPolicy.RECONCILE_MS, async () => {
                const channelId = await readBackChannel(row, stage, target);
                if (!channelId) return { state: 'inconclusive', reason: 'destination_unavailable' };
                return reader.reconcileMessages({
                    ...target, channelId, attemptStartedAt: delivery.attempt.startedAt,
                    transportSettledAt: delivery.attempt.transportSettledAt,
                    transportTimeoutMs: delivery.attempt.timeoutMs,
                    settleGraceMs: delivery.attempt.graceMs
                });
            });
        } catch (error) {
            await holdFor(Object.assign(error, {
                code: error.code || 'INPIPE_RECONCILE_UNAVAILABLE', retryAfterMs: backoff
            }), { ...reconciliation, lastOutcome: error.code || 'reader_unavailable',
                holdReason: 'Thoth read failed; absence not established' });
            continue;
        }

        reconciliation.lastOutcome = result?.state || 'inconclusive';
        if (result?.state === 'found') {
            const attachments = result.receipt.attachments || (result.receipt.attachment
                ? [{
                    id: result.receipt.attachment.id,
                    filename: result.receipt.attachment.filename,
                    size: result.receipt.attachment.size,
                    content_type: result.receipt.attachment.content_type
                }] : []);
            await queue.checkpoint(row, { ...row.delivery_state, reconciliation });
            await settle('done', { confirmedAt: new Date().toISOString(), readBack: 'found',
                receipt: { status: 200, data: { id: result.receipt.id, attachments } } });
            continue;
        }
        if (result?.state === 'absent') {
            // Proven absence: the next delivery pass re-sends this stage once,
            // with its frozen entry number and reference.
            await queue.checkpoint(row, { ...row.delivery_state, reconciliation });
            await settle('rejected', { readBack: 'absent' });
            continue;
        }
        if (mirror && result?.reason === 'destination_unavailable') {
            await queue.checkpoint(row, { ...row.delivery_state, reconciliation });
            await sent();
            continue;
        }
        await holdFor(Object.assign(new Error('Thoth could not establish delivery or safe absence'), {
            code: 'INPIPE_RECONCILE_INCOMPLETE', retryAfterMs: backoff
        }), { ...reconciliation, holdReason: result?.reason || 'history incomplete; absence not established' });
    }
    if (!deliveryPolicy.hasUncertainPublications(row.delivery_state) && row.delivery_state.phase !== 'deliver')
        await queue.checkpoint(row, { ...row.delivery_state, phase: 'deliver' });
}

async function assertCanonicalLedger(context, stagePrefix) {
    const deliveries = Object.entries(context.row.delivery_state.deliveries || {})
        .filter(([stage]) => stage === stagePrefix || stage.startsWith(stagePrefix));
    if (deliveries.length && deliveries.every(([, value]) => value.state === 'done')) {
        if (!context.row.delivery_state.ledger_confirmed_at) {
            const state = context.row.delivery_state;
            const reference = context.staging && confirmedMediaReference(context.row);
            await context.coordinator.checkpoint(context.row, {
                ...state, ledger_confirmed_at: new Date().toISOString(), ledger_late: !!state.gap,
                ...(reference ? context.staging.adoptLedger(state.staged, reference) : null)
            });
        }
        return;
    }
    const prior = context.errors.find(error => error.deliveryStage === 'ledger' ||
        error.deliveryStage === 'ledger-config' ||
        String(error.deliveryStage || '').startsWith(stagePrefix));
    throw prior || Object.assign(new Error('Canonical book ledger receipt is not confirmed'), {
        code: 'INPIPE_LEDGER_UNCONFIRMED', deliveryStage: 'ledger'
    });
}

// Delivery-status notices are about the canonical ledger only, and only for a
// FINAL outcome: an entry still held once its recovery window ended. Temporary
// states, recoveries and mirror problems are silent. Each book receives one
// grouped summary per sweep, in its ledger thread only, never on mirrors.
const FINAL_NOTICE = {
    unconfirmed: 'delivery could not be confirmed',
    unrecoverable: 'attachment could not be recovered'
};

function unresolvedSummary(rows) {
    const lines = rows.map(row => `#${deliveryPolicy.entryNumber(row.delivery_state.entry)} — ${FINAL_NOTICE[row.delivery_state.disposition]}`);
    return `Delivery status — ${rows.length} ${rows.length === 1 ? 'entry needs' : 'entries need'} attention:\n` +
        `${lines.join('\n')}\nLater entries were not affected. Original entry numbers and references are kept for review.`;
}

async function summarizeUnresolvedEntries(queue, { limit = 200 } = {}) {
    const result = await queue.pool.query(`SELECT * FROM core.message_queue
        WHERE status='failed' AND delivery_state->>'flow'='2'
            AND delivery_state->>'compacted' IS DISTINCT FROM 'true'
            AND delivery_state->'entry' IS NOT NULL
            AND delivery_state->'entry'->>'kind' IS DISTINCT FROM 'notice'
            AND delivery_state->>'disposition' = ANY($1::text[])
            AND delivery_state->>'noticeDisposition' IS DISTINCT FROM delivery_state->>'disposition'
            AND COALESCE((delivery_state->>'recoveryDeadline')::timestamptz,
                (payload->'acceptance'->>'at')::timestamptz+INTERVAL '30 minutes')<=NOW()
        ORDER BY id LIMIT $2`, [Object.keys(FINAL_NOTICE), limit]);
    const books = new Map();
    for (const row of result.rows) {
        const key = row.delivery_state.entry.book;
        books.set(key, [...(books.get(key) || []), row]);
    }
    const { resolveOutput } = require('./output-resolver');
    let notices = 0;
    for (const rows of books.values()) {
        const { entry } = rows[0].delivery_state;
        const book = rows.map(row => row.delivery_state.bookSnapshot || row.delivery_state.webhookBookSnapshot ||
            row.payload.rawPayload?.book).find(Boolean);
        const thread = book && resolveOutput(book, 'output_01')?.thread_id;
        // Without a ledger thread there is nowhere quiet to report; never
        // fall back to mirrors. Rows stay visible to operator diagnostics.
        if (!thread) continue;
        const text = unresolvedSummary(rows);
        const sid = `delivery-summary:${crypto.createHash('sha256')
            .update(rows.map(row => `${row.id}:${row.delivery_state.disposition}`).join(',')).digest('hex').slice(0, 32)}`;
        // The id set makes admission idempotent if marking below is interrupted.
        await queue.enqueue({
            channel: 'outbox', messageSid: sid,
            msg: { tenantSchema: entry.tenant, fractalId: entry.fractalId, phone: 'delivery-status', body: text, hasMedia: false },
            rawPayload: { capsule: { id: sid, text, sender: 'NyanBook delivery status' },
                options: {}, book, isDeliverySummary: true, noticeThread: thread }
        });
        await queue.pool.query(`UPDATE core.message_queue SET
            delivery_state=delivery_state || jsonb_build_object('noticeDisposition',delivery_state->>'disposition')
            WHERE id = ANY($1::int[]) AND status='failed'`, [rows.map(row => row.id)]);
        notices++;
    }
    return notices;
}

async function handlePacketFailure(queue,row,error,deps) {
    const media=error.preparedMedia, tenant=row.delivery_state?.entry?.tenant;
    // Healthy traffic uses its book's existing Discord copy. Limbo receives
    // only overflow/failure bytes, never another copy of every incoming file.
    if(row.delivery_state?.flow===2 && media && tenant && row.delivery_state.staged?.state!=='ready') {
        row=await queue.beginRecovery(row,error); // durable gap + a NEW fencing token
        try {
            await queue.run(row,()=>deps.mediaStaging.withSlot(async()=>{
                const confirmed=confirmedMediaReference(row);
                if(confirmed)
                    await deps.mediaStaging.retainLedger(row,tenant,media,confirmed.threadId,confirmed.receipt);
                else await deps.mediaStaging.save(row,tenant,media);
            }));
        } catch(storageError) {
            await queue.checkpoint(row,{...row.delivery_state,
                mediaFailure:deliveryPolicy.fault(storageError,'staging')}).catch(()=>{});
        }
    }
    return {status:await queue.retry(row,error),row};
}

// Process a single queued message
async function processQueuedMessage(msg, rawPayload, channel, deps, channelName) {
    const { pool, logger } = deps;

    if (channelName === 'outbox') {
        if (!deliveryContext.getStore()) throw hold('Delivery ownership required');
        assertValidSchemaName(msg.tenantSchema);
        if (rawPayload.book.fractal_id !== msg.fractalId) throw hold('Delivery book snapshot mismatch');
        // Per-entry notices from earlier builds complete silently: final
        // outcomes are reported once, grouped, by summarizeUnresolvedEntries.
        if (rawPayload.isGapNotice) return;
        if (rawPayload.isDeliverySummary) {
            // Ledger thread only; delivery status never fans out to mirrors.
            if (!rawPayload.noticeThread) throw hold('Delivery summary requires the ledger thread');
            await sendToDiscordThread(rawPayload.noticeThread, { content: rawPayload.capsule.text }, null, deps);
            return;
        }
        await routeUserOutput(rawPayload.capsule, rawPayload.options, rawPayload.book);
        return;
    }
    if (channelName === 'webhook') {
        // TRUST: webhook is caller-claimed (agent-token auth, not identity verification).
        // processWebhookMessage routes via fractalId from the URL — msg.phone/email are
        // display-only and never used for identity decisions. All phone-identity logic
        // below (routeMessage, handleLimboMessageAsync, handleActiveBookAsync) is
        // unreachable for webhook messages.
        await processWebhookMessage(msg, rawPayload, deps);
        return;
    }
    
    const ordered = deliveryContext.getStore();
    const routingResult = ordered
        ? await ordered.memo('routing', () => routeMessage(pool, msg, logger))
        : await routeMessage(pool, msg, logger);
    
    if (!routingResult.bookRecord) {
        await handleLimboMessageAsync(channel, msg, rawPayload, deps);
        return;
    }
    
    const { bookRecord } = routingResult;
    
    if (bookRecord.status === 'pending') {
        // Activation must not silently consume an attachment. Retain for operator
        // disposition rather than creating destinations with an unarchived video.
        if (msg.hasMedia) throw hold('Activate the book before forwarding media');
        await orderedDelivery('book-activation', async () => {
            await handlePendingBookAsync(channel, msg, bookRecord, deps);
            return { data: { id: String(bookRecord.id) } };
        }, { singleMessage: false, requireReceipt: true });
        return;
    }
    
    if (bookRecord.status === 'active') {
        await handleActiveBookAsync(channel, msg, rawPayload, bookRecord, deps);
        return;
    }
    
    logger.warn({ status: bookRecord.status, fractalId: bookRecord.fractal_id }, 'Unknown book status');
    throw hold('Unknown book status');
}

async function messageAnchor() {
    const context = deliveryContext.getStore();
    const create = () => {
        const acceptance = context?.row.payload?.acceptance;
        const ingress = acceptance?.inpipe;
        return {
            at: acceptance?.at || new Date().toISOString(),
            breathe: ingress
                ? (Number.isSafeInteger(ingress.breathCount) ? ingress.breathCount : 0)
                : phiBreathe.phiBreatheCount,
            breathSource: ingress ? 'inpipe' : 'legacy-processing'
        };
    };
    return context ? context.memo('messageAnchor', create) : create();
}

function inpipeBreathCount() {
    const ingress = deliveryContext.getStore()?.row?.payload?.acceptance?.inpipe;
    if (!ingress) return phiBreathe.phiBreatheCount;
    return Number.isSafeInteger(ingress.breathCount) ? ingress.breathCount : 0;
}

async function processWebhookMessage(msg, rawPayload, deps) {
    const { pool, helpers, logger } = deps;
    const tenantSchema = msg.tenantSchema;

    if (!VALID_SCHEMA_PATTERN.test(tenantSchema)) {
        throw hold('Invalid tenant schema');
    }

    const book = await bookSnapshot('webhookBookSnapshot', async () => {
        const bookResult = await pool.query(
        format(`SELECT id, fractal_id, name, output_01_url, output_0n_url, output_credentials, outpipes_user FROM %I.books WHERE fractal_id = $1`, tenantSchema),
        [msg.fractalId]
        );
        return bookResult.rows[0];
    });
    if (book && typeof book.output_credentials === 'string') {
        try { book.output_credentials = JSON.parse(book.output_credentials); }
        catch { book.output_credentials = {}; }
    }

    // buildSenderLabel: phone (fact) + [name] (claim) on one line — deduplicates when equal.
    // Format definition lives in lib/outpipes/base.js — do not inline here.
    const webhookContext = deliveryContext.getStore();
    const ledgerLabel = deliveryPolicy.entryLabel(webhookContext?.row);
    const ledgerReference = webhookContext?.row.payload?.acceptance?.id || null;
    const discordPayload = {
        username:   buildSenderLabel(msg.phone, msg.senderName),
        avatar_url: 'https://cdn.discordapp.com/embed/avatars/0.png',
        content:    [ledgerLabel, msg.body || ''].filter(Boolean).join('\n'),
        embeds:     []
    };
    const anchor = await messageAnchor();
    if (msg.media_url) {
        const mediaUrl = require('./outpipes/fetch-bytes').validateMediaUrl(msg.media_url).href;
        discordPayload.embeds.push({ description: `[Attachment](${mediaUrl})` });
    }

    // Resolve canonical output envelope (nested with legacy-flat fallback) via the
    // single source of truth — lib/output-resolver. Passed under `output:` because
    // that is the shape discord-webhooks.sendToLedger consumes.
    const { resolveOutput } = require('./output-resolver');
    const _ledgerOutput = resolveOutput(book, 'output_01');

    // ── Base64 attachment path (agent-pipe) ──────────────────────────────────
    // When the agent sent base64 photos[] or documents[] (no media_url), resolve
    // ALL attachments and upload them in one Discord FormData message so they each
    // get a stable CDN URL — equal treatment to Twilio binary media.
    // processCapsule picks up discordResponse.data.attachments[0].url for the
    // primary CDN URL + IPFS CID back-fill without any changes.
    let mediaItems = [];
    let discordResponse = null;
    const prepareAttachments = async () => {
        if (!msg.media_url && msg.hasMedia) {
            const photosRaw = rawPayload?.photos || [];
            const docsRaw   = rawPayload?.documents || [];

            for (const p of photosRaw) {
                const b64  = typeof p === 'string' ? p : p.data;
                const name = (typeof p === 'object' && p.name) || null;
                const type = (typeof p === 'object' && p.type) || null;
                const resolved = await resolveBuffer({ base64: b64, mimeType: type, filename: name, prefixName: 'photo' });
                if (!resolved?.buffer?.length) throw hold('Photo attachment is empty');
                mediaItems.push({ buffer: resolved.buffer, filename: resolved.filename, contentType: resolved.mimeType });
            }
            for (const doc of docsRaw) {
                const resolved = await resolveBuffer({ base64: doc.data, mimeType: doc.type || null, filename: doc.name || null, prefixName: 'doc' });
                if (!resolved?.buffer?.length) throw hold('Document attachment is empty');
                mediaItems.push({ buffer: resolved.buffer, filename: resolved.filename, contentType: resolved.mimeType });
            }
        }
    };
    if (webhookContext?.row.delivery_state.flow === 2)
        await webhookContext.bounded('prepare', deliveryPolicy.PREPARATION_MS, prepareAttachments);
    else await prepareAttachments();
    if (msg.hasMedia && !msg.media_url && !mediaItems.length) throw hold('No attachment could be prepared');
    // Primary media object — always a single item (or null) for processCapsule
    // and capsule/IPFS back-fill; the full array goes to sendToDiscordThread
    // so all attachments upload in one Discord message.
    // buildCapsule handles only a single { buffer, … } object, so passing
    // an array would silently produce an empty attachments list.
    const media = mediaItems.length > 0 ? mediaItems[0] : null;

    const publishLedger = async () => { if (mediaItems.length > 0 && _ledgerOutput?.thread_id) {
        // Upload via Bot-token FormData to get Discord CDN attachment URLs.
        // sendToDiscordThread accepts a single media object or an array.
        discordResponse = await sendToDiscordThread(_ledgerOutput.thread_id, discordPayload, mediaItems, deps,
            { reconcileReference: ledgerReference });
        logger.info({ threadId: _ledgerOutput.thread_id, count: mediaItems.length }, 'Webhook queue: base64 attachments uploaded to Discord');
    } else {
        // Normal path: media_url embed or text-only — use webhook helper.
        const sendToLedger = helpers?.sendToLedger;
        if (mediaItems.length) throw hold('Attachment ledger destination missing');
        if (!sendToLedger) throw hold('Ledger publisher missing');
        discordResponse = await sendToLedger(discordPayload, {
            isMedia: !!msg.media_url,
            output: _ledgerOutput,
            orderedStage: 'webhook-ledger',
            reconcileReference: ledgerReference
        }, book);
    } };
    await (webhookContext ? webhookContext.isolate('ledger', publishLedger, {
        timeoutMs: mediaItems.length ? deliveryPolicy.BINARY_UPLOAD_MS
            : deliveryPolicy.TEXT_PUBLICATION_MS
    }) : publishLedger());
    if (webhookContext?.row.delivery_state.flow === 2) {
        const prefix = mediaItems.length > 0 && _ledgerOutput?.thread_id
            ? `thread:${_ledgerOutput.thread_id}` : 'webhook-ledger:chunk:';
        await assertCanonicalLedger(webhookContext, prefix);
    }

    // sender = non-discretionary identity; senderName = claim forwarded for label only.
    // buildSenderLabel in lib/outpipes/base.js composes "phone [name]" at the delivery edge.
    const outpipeCapsule = {
        sender:     msg.phone,
        senderName: msg.senderName || null,
        text:       [ledgerLabel, msg.body || ''].filter(Boolean).join('\n'),
        packet_ref: ledgerReference,
        media_url:  discordResponse?.data?.attachments?.[0]?.url || msg.media_url || null,
        media_type: media?.contentType || msg.mediaContentType || null,
        book_name:  book.name || null,
        timestamp:  new Date().toISOString()
    };
    const publishSubscribers = () => routeUserOutput(outpipeCapsule, {
        isMedia: !!(media || msg.media_url),
        ...mediaUploadOptions(media, msg.mediaContentType)
    }, book, { pool, tenantSchema });
    await (webhookContext ? webhookContext.isolate('subscribers', publishSubscribers) : publishSubscribers());

    // Archive to anatta_messages + core.message_ledger via capsule pipeline.
    // awaitDbWrites: true — both DB rows are committed before this function returns,
    // so the queue item is only marked done after the PostgreSQL read path is durable.
    // IPFS pin + CID back-fill remain fire-and-forget (optional, network-dependent).
    // discordResponse carries the CDN attachment URL when a base64 file was uploaded;
    // processCapsule reads it at attachments[0].url to write media_url + IPFS back-fill.
    const archive = () => processCapsule(
        book,
        { tenant_schema: tenantSchema },
        { ...msg, phone: msg.senderName || 'webhook-agent' },
        media,
        discordResponse,
        deps,
        { awaitDbWrites: true, timestamp: anchor.at, breatheCount: anchor.breathe }
    );
    await (webhookContext ? webhookContext.isolate('archive', archive) : archive());

    // PITA-AOP: Write a webhook drop with wh: prefix (fire-and-forget).
    // New drops use accepted-event identity, not content equality. Legacy rows
    // retain their existing derivation; historical source IDs are not rewritten.
    ;(async () => {
        try {
            const _whBody = msg.body || '';
            const accepted = deliveryContext.getStore()?.row.payload?.acceptance;
            const _whSourceId = accepted ? `wh:${accepted.id}`
                : `wh:${crypto.createHash('sha256').update(`${msg.fractalId}:${_whBody}`).digest('hex').slice(0, 24)}`;
            await writeDrop({
                pool,
                tenantSchema,
                bookInternalId: book.id,
                sourceId: _whSourceId,
                metadataText: _whBody || '[webhook message]',
                tags: [],
                sentAt: null,
                phiStamp: inpipeBreathCount()
            });
        } catch (_dropErr) {
            logger.warn({ err: _dropErr.message }, 'Webhook queue: writeDrop failed (non-fatal)');
        }
    })();

    logger.info({ sender: msg.senderName, bookId: msg.fractalId }, 'Webhook queue: message processed');
}

// Cleanup old idempotency entries from DB (DELETE rows older than TTL window)
async function cleanupIdempotencyCache(pool, logger) {
    if (!isDeliveryAuthority()) return;
    try {
        const result = await pool.query(
            `DELETE FROM core.processed_sids
             WHERE processed_at < NOW() - INTERVAL '${IDEMPOTENCY_TTL_INTERVAL}'`
        );
        const cleaned = result.rowCount || 0;
        if (cleaned > 0) {
            logger.info({ cleaned }, 'Idempotency DB cleanup');
        }
    } catch (err) {
        throw err; // shared maintenance scheduler owns reporting and retry.
    }
}

const ROUTE_FIELDS = 'id,tenant_schema,tenant_email,fractal_id,book_name,join_code,outpipe_ledger,outpipes_user,status,phone_number,creator_phone';
async function routeMessage(pool, msg, logger, previousBook = null) {
    let bookRecord = null;
    let routingMethod = 'unknown';
    
    if (previousBook && !msg.joinCode) {
        // Accepted ingress IDs break timestamp ties and work for platform IDs
        // too. Never let a later media retry change the selected book.
        const result = await pool.query(`SELECT ${ROUTE_FIELDS} FROM core.book_registry
            WHERE id=$1 AND tenant_schema=$2 AND fractal_id=$3 AND status='active'`,
        [previousBook.id,previousBook.tenant_schema,previousBook.fractal_id]);
        bookRecord = result.rows[0] || null;
        routingMethod = 'accepted_affinity';
    } else if (msg.joinCode) {
        logger.info({ joinCode: msg.joinCode }, 'Join code provided - checking registry');
        const result = await pool.query(`
            SELECT ${ROUTE_FIELDS}
            FROM core.book_registry
            WHERE LOWER(join_code) = LOWER($1)
        `, [msg.joinCode]);
        
        if (result.rows.length > 0) {
            bookRecord = result.rows[0];
            routingMethod = 'join_code';
            logger.info({ fractalId: bookRecord.fractal_id, bookName: bookRecord.book_name }, 'Found via join code');
        } else {
            logger.info({ joinCode: msg.joinCode }, 'Join code not found in registry');
        }
    } else if (msg.channel === 'telegram') {
        // Telegram routes via channel_identifiers (not book_engaged_phones)
        logger.info({ userId: msg.phone }, 'Telegram: no join code — using channel_identifiers lookup');
        const result = await pool.query(`
            SELECT br.id, br.tenant_schema, br.tenant_email, br.fractal_id, br.book_name, br.join_code,
                   br.outpipe_ledger, br.outpipes_user, br.status, br.phone_number, br.creator_phone, br.updated_at,
                   ci.created_at AS last_engaged_at
            FROM core.channel_identifiers ci
            JOIN core.book_registry br ON br.fractal_id = ci.book_fractal_id
            WHERE ci.channel = 'telegram' AND ci.external_id = $1 AND br.status = 'active'
            LIMIT 1
        `, [String(msg.phone)]);

        if (result.rows.length > 0) {
            bookRecord = result.rows[0];
            routingMethod = 'channel_id';
            logger.info({ fractalId: bookRecord.fractal_id, bookName: bookRecord.book_name }, 'Telegram: found via channel_identifiers');
        } else {
            logger.info({ userId: msg.phone }, 'Telegram: no active book found in channel_identifiers');
        }
    } else {
        // TRUST: this branch is the phone-lookup fallback for non-Telegram channels
        // that have no join code. In practice only twilio reaches it — twilio is
        // the only channel that populates book_engaged_phones with carrier-verified
        // E.164 numbers. Telegram has its own branch above; webhook short-circuits
        // before routeMessage is called. LINE messages carry a platform ID in
        // msg.phone (not E.164) and would find nothing here → limbo, which is the
        // safe failure mode for any non-phone channel that reaches this path.
        logger.info({ phone: msg.phone }, 'No join code - using phone lookup');
        const result = await pool.query(`
            SELECT br.id, br.tenant_schema, br.tenant_email, br.fractal_id, br.book_name, br.join_code,
                   br.outpipe_ledger, br.outpipes_user, br.status, br.phone_number, br.creator_phone, br.updated_at,
                   ep.last_engaged_at
            FROM core.book_engaged_phones ep
            JOIN core.book_registry br ON br.id = ep.book_registry_id
            WHERE ep.phone = $1 AND br.status = 'active' AND ${LIVE_PHONE_SQL}
            ORDER BY ep.last_engaged_at DESC
            LIMIT 1
        `, [msg.phone]);
        
        if (result.rows.length > 0) {
            bookRecord = result.rows[0];
            routingMethod = 'phone';
            logger.info({ fractalId: bookRecord.fractal_id, bookName: bookRecord.book_name }, 'Found via phone');
        } else {
            logger.info({ phone: msg.phone }, 'No active book found for phone');
        }
    }
    
    return { bookRecord, routingMethod };
}


async function sendToDiscordThread(threadId, payload, media, deps, {
    stage=`thread:${threadId}`, requireAttachment=false, reconcileReference=null
} = {}) {
    const hermesToken = deps?.constants?.HERMES_TOKEN || process.env.HERMES_TOKEN;
    const logger = deps?.logger;

    const context = deliveryContext.getStore();
    const doSend = async () => {
        const nonce=context?.row.delivery_state.flow===2
            ? crypto.createHash('sha256').update(`${context.row.payload?.acceptance?.id || context.row.id}:${stage}:${threadId}`).digest('hex').slice(0,24)
            : String(context?.row.id);
        const body = context ? { ...payload, nonce, enforce_nonce: true } : payload;
        if (media) {
            // Accept either a single media object or an array of objects so
            // callers can upload multiple files in one Discord message.
            const mediaItems = Array.isArray(media) ? media : [media];
            const form = new FormData();
            mediaItems.forEach((item, i) => {
                form.append(`files[${i}]`, item.buffer, {
                    filename: item.filename,
                    contentType: item.contentType
                });
            });
            form.append('payload_json', JSON.stringify(body));
            return await axios.post(`https://discord.com/api/v10/channels/${threadId}/messages`, form, {
                timeout: context?.row.delivery_state.flow === 2 ? deliveryPolicy.BINARY_UPLOAD_MS : 45000,
                signal: context?.signal,
                maxBodyLength: 27 * 1024 * 1024,
                headers: {
                    'Authorization': `Bot ${hermesToken}`,
                    ...form.getHeaders()
                }
            });
        } else {
            return await axios.post(`https://discord.com/api/v10/channels/${threadId}/messages`, body, {
                timeout: context?.row.delivery_state.flow === 2 ? deliveryPolicy.TEXT_PUBLICATION_MS : 45000,
                signal: context?.signal,
                headers: {
                    'Authorization': `Bot ${hermesToken}`,
                    'Content-Type': 'application/json'
                }
            });
        }
    };

    const trySend = async (attempt) => {
        try {
            return await doSend();
        } catch (err) {
            const status = err?.response?.status;

            // Discord rate limit — honor retry_after and retry once
            const retryAfterMs = retryDelay(err);
            if (status === 429 && context?.row.delivery_state.flow !== 2 && attempt < 2 && retryAfterMs <= 30000) {
                if (logger) logger.warn({ threadId, retryAfterMs, attempt }, '⏳ Discord 429 — backing off');
                await sleep(retryAfterMs);
                return trySend(attempt + 1);
            }

            // Thread archived — unarchive and retry once
            const isArchived = status === 403 && err?.response?.data?.code === 50083;
            if (isArchived && attempt < 2 && !context?.signal?.aborted) {
                if (logger) logger.info({ threadId }, '🔓 Thread archived — unarchiving and retrying');
                await axios.patch(
                    `https://discord.com/api/v10/channels/${threadId}`,
                    { archived: false, auto_archive_duration: 10080 },
                    { headers: { 'Authorization': `Bot ${hermesToken}`, 'Content-Type': 'application/json' }, timeout: 5000, signal: context?.signal }
                );
                return trySend(attempt + 1);
            }

            throw err;
        }
    };

    if (!threadId) throw Object.assign(new Error('Delivery destination missing'), { code: 'INPIPE_HELD' });
    const expectedPublisherId = deps?.bots?.hermes?.client?.user?.id || null;
    const marker = context ? deliveryPolicy.entryLabel(context.row) : null;
    const reconcile = context && !String(stage).startsWith('staging:')
        ? deliveryPolicy.reconcileTarget({ kind: 'thread', threadId: String(threadId) },
            { publisherId: expectedPublisherId, marker, reference: reconcileReference, media })
        : null;
    const transportTimeoutMs = media ? deliveryPolicy.BINARY_UPLOAD_MS : deliveryPolicy.TEXT_PUBLICATION_MS;
    return orderedDelivery(stage, () => trySend(1), {
        requireReceipt: true, requireAttachment, destination: `discord:thread:${threadId}`,
        transportTimeoutMs, reconcile
    });
}

function createMediaStaging(queue,deps) {
    const threadId=deps.constants?.LIMBO_THREAD_ID;
    return new MediaStaging(queue,{
        threadId,
        upload:(row,media)=>sendToDiscordThread(threadId,{
            content:`Temporary retry attachment — entry #${row.delivery_state.entry.index}\n${row.delivery_state.staged.key}`
        },media,deps,{stage:`staging:${threadId}`,requireAttachment:true}),
        async read(staged) {
            if(!deps.bots?.thoth?.fetchAttachment) throw Object.assign(new Error('Thoth reader unavailable'),{code:'INPIPE_THOTH_UNAVAILABLE'});
            const attachment=await deps.bots.thoth.fetchAttachment(staged.threadId,staged.messageId,
                staged.attachmentId,staged.kind==='ledger'?null:staged.key);
            const url=new URL(attachment.url);
            if(url.protocol!=='https:' || !['cdn.discordapp.com','media.discordapp.net'].includes(url.hostname))
                throw Object.assign(new Error('Unexpected attachment host'),{code:'INPIPE_MEDIA_CORRUPT'});
            return (await require('./outpipes/fetch-bytes').fetchMediaBytes(url.href)).buffer;
        },
        async remove(staged) {
            if(staged.threadId!==threadId || !/^\d+$/.test(staged.messageId))
                throw Object.assign(new Error('Unexpected temporary message'),{code:'INPIPE_MEDIA_TENANT'});
            await axios.delete(`https://discord.com/api/v10/channels/${threadId}/messages/${staged.messageId}`,{
                headers:{Authorization:`Bot ${deps.constants?.HERMES_TOKEN || process.env.HERMES_TOKEN}`},
                timeout:5000,maxRedirects:0,validateStatus:status=>status===204 || status===404
            });
        }
    });
}

function sendChannelResponse(res, channel) {
    const response = channel.getEmptyResponse();
    if (response.contentType) {
        res.set('Content-Type', response.contentType);
    }
    return res.status(response.status).send(response.body);
}

// ═══════════════════════════════════════════════════════════════
// ASYNC HANDLERS: "Send and Fire" - Discord webhook as source of truth
// No Twilio reply since we already ACK'd immediately
// ═══════════════════════════════════════════════════════════════

// ── Capsule pipeline helper ───────────────────────────────────────────────────
// Shared by all inpipe message paths.
//
// opts.awaitDbWrites (default: false)
//   false — fire-and-forget: caller returns before any DB write completes.
//           Retained for future callers; currently no production path uses it.
//   true  — DB writes (core.message_ledger + anatta_messages) are awaited before
//           the function resolves. writeDbRows() is NOT caught internally — errors
//           propagate to processQueuedMessage → markQueueRetry, making DB failure
//           a retriable condition. Used by both processWebhookMessage (agent path)
//           and handleActiveBookAsync (inpipe path) so all channels share the same
//           durability contract. IPFS pin + CID back-fill remain fire-and-forget.
async function processCapsule(book, bookRecord, msg, media, discordResponse, deps, opts = {}) {
    const { pool, logger } = deps;
    const { awaitDbWrites = false } = opts;

    const tenantIdMatch = bookRecord.tenant_schema?.match(/tenant_(\d+)/);
    const capsuleTenantId = tenantIdMatch ? parseInt(tenantIdMatch[1]) : 0;
    const langResult = msg.body ? detectLanguage(msg.body) : { lang: null, confidence: 0 };
    const detectedLang = langResult.confidence >= 0.3 ? langResult.lang : null;
    const context = deliveryContext.getStore();
    const buildProof = () => buildCapsule({
        bookFractalId: book.fractal_id,
        tenantId: capsuleTenantId,
        phone: msg.phone,
        body: msg.body,
        media,
        timestamp: opts.timestamp || context?.row.payload?.acceptance?.at || new Date().toISOString(),
        breatheCount: opts.breatheCount || 0,
        acceptanceId: context?.row.payload?.acceptance?.id
    });
    const capsule = context ? await context.memo('provenanceCapsule', buildProof) : buildProof();
    // Use the pre-generated ID when the caller stamped it on the Discord embed
    // (handleActiveBookAsync early-generation path). This keeps the embed's 'Ref'
    // field and the DB row in sync — same ID in both places.
    if (opts.messageFractalId) capsule.message_fractal_id = opts.messageFractalId;
    else if (deliveryContext.getStore()) {
        capsule.message_fractal_id = await deliveryContext.getStore().memo('archiveRef', () => capsule.message_fractal_id);
    }
    if (media && capsule.attachments.length > 0) {
        const cdnUrl = discordResponse?.data?.attachments?.[0]?.url;
        if (cdnUrl) capsule.attachments[0].attachment_url = cdnUrl;
    }

    // ── Phase 1: DB writes — ledger row + anatta_messages row ────────────────
    // Fast (local PG round-trips). Non-fatal: a failure here is warned and
    // swallowed so it never kills the queue item or the outpipe response.
    const writeDbRows = async () => {
        if (pool) {
            const env = deps?.constants?.IS_PROD ? 'prod' : 'dev';
            await pool.query(
                `INSERT INTO core.message_ledger
                 (message_fractal_id, book_fractal_id, sender_hash, content_hash,
                  has_attachment, env, detected_lang)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)
                 ON CONFLICT (message_fractal_id) DO NOTHING`,
                [
                    capsule.message_fractal_id,
                    capsule.book_fractal_id,
                    capsule.sender_hash,
                    capsule.content_hash,
                    capsule.attachments.length > 0 || !!msg.media_url || !!msg.hasMedia,
                    env,
                    detectedLang
                ]
            );
        }
        if (pool && bookRecord?.tenant_schema) {
            try {
                const tenantSchemaSafe = assertValidSchemaName(bookRecord.tenant_schema);
                const discordAttachment = discordResponse?.data?.attachments?.[0];
                const mediaDiscordUrl = discordAttachment?.url || null;
                const mediaUrlForRow  = mediaDiscordUrl || msg.media_url || null;
                // Media-type resolution priority (most → least authoritative):
                //   1. Discord attachment.content_type (snake_case in raw API
                //      response — Discord echoes back the MIME it sniffed
                //      after we uploaded the file).
                //   2. msg.media_type — webhook callers can supply the MIME
                //      explicitly via the /api/webhook/:fractalId payload.
                //   3. Extension-derived MIME from the URL itself (lossy:
                //      query-stringed CDN URLs without a clean ext stay null).
                // Stays NULL if all three miss; monthly email buckets that
                // into "other" so the message is never lost from the breakdown.
                const mediaTypeForRow = discordAttachment?.content_type
                                     || discordAttachment?.contentType
                                     || msg.media_type
                                     || urlToMime(mediaUrlForRow);
                await pool.query(
                    format(
                        `INSERT INTO %I.anatta_messages
                         (book_fractal_id, message_fractal_id, sender_name, body, has_attachment, media_url, media_type, phi_breathe_stamp, recorded_at, sent_at)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),$9)
                         ON CONFLICT (message_fractal_id) DO UPDATE SET
                            media_url=COALESCE(anatta_messages.media_url,EXCLUDED.media_url),
                            media_type=COALESCE(anatta_messages.media_type,EXCLUDED.media_type)`,
                        tenantSchemaSafe
                    ),
                    [
                        capsule.book_fractal_id,
                        capsule.message_fractal_id,
                        msg.senderName || msg.phone || null,
                        msg.body || null,
                        capsule.attachments.length > 0 || !!msg.media_url || !!msg.hasMedia,
                        mediaUrlForRow,
                        mediaTypeForRow,
                        opts.breatheCount ?? phiBreathe.phiBreatheCount,
                        msg.sentAt || null
                    ]
                );
            } catch (msgTableErr) {
                logger.warn({ err: msgTableErr.message }, '⚠️ messages table insert failed (non-fatal)');
                if (awaitDbWrites) throw msgTableErr;
            }
        }
    };

    // ── Phase 2: IPFS pin + CID back-fill — always fire-and-forget ──────────
    // Slow (external network call). CID columns are nullable; losing this on
    // process termination is acceptable — the row already exists from Phase 1.
    const pinAndBackfill = async () => {
        const jsonResult = await pinJson(capsule);
        if (jsonResult?.cid && pool) {
            await pool.query(
                `UPDATE core.message_ledger SET ipfs_cid = $1 WHERE message_fractal_id = $2`,
                [jsonResult.cid, capsule.message_fractal_id]
            );
            if (bookRecord?.tenant_schema) {
                try {
                    const tenantSchemaSafe = assertValidSchemaName(bookRecord.tenant_schema);
                    await pool.query(
                        format(
                            `UPDATE %I.anatta_messages SET attachment_cid = $1 WHERE message_fractal_id = $2`,
                            tenantSchemaSafe
                        ),
                        [jsonResult.cid, capsule.message_fractal_id]
                    );
                } catch (cidUpdateErr) {
                    logger.warn({ err: cidUpdateErr.message }, '⚠️ messages attachment_cid update failed (non-fatal)');
                }
            }
        }
        if (media?.buffer && capsule.attachments[0]?.attachment_url) {
            if (pool) {
                await pool.query(
                    `UPDATE core.message_ledger SET attachment_cid = $1 WHERE message_fractal_id = $2`,
                    [capsule.attachments[0].attachment_url, capsule.message_fractal_id]
                );
            }
        }
        logger.info({
            msgFractalId: capsule.message_fractal_id,
            ipfsCid: jsonResult?.cid || null
        }, '🜁 Capsule sealed');
    };

    if (awaitDbWrites) {
        // Inpipe + webhook paths: DB rows committed before queue item is done.
        // writeDbRows() is NOT wrapped in try/catch here — errors propagate to the
        // caller (handleActiveBookAsync / processWebhookMessage), which propagates to
        // processQueuedMessage, which calls markQueueRetry. That's the only thing that
        // makes awaitDbWrites meaningful: swallowing here would preserve fire-and-forget
        // semantics under a different name.
        // IPFS pin remains fire-and-forget (optional, network-dependent).
        await writeDbRows();
        pinAndBackfill().catch(err =>
            logger.warn({ err: err.message }, '⚠️ Capsule pin error (non-fatal)')
        );
    } else {
        // Active-book path: original fire-and-forget behaviour preserved.
        ;(async () => {
            try {
                await writeDbRows();
                await pinAndBackfill();
            } catch (err) {
                logger.warn({ err: err.message }, '⚠️ Capsule pipeline error (non-fatal)');
            }
        })();
    }
}

async function handleLimboMessageAsync(channel, msg, rawPayload, deps) {
    const { pool, constants, logger } = deps;
    const LIMBO_THREAD_ID = constants?.LIMBO_THREAD_ID;
    
    logger.info({ phone: msg.phone }, 'Async: Routing to limbo (no valid join code)');
    
    const limboPayload = {
        embeds: [{
            title: `Limbo Message (No Join Code)`,
            description: msg.body || '_(No text content)_',
            color: 0xFF6B6B,
            fields: [
                { name: 'Phone', value: msg.phone, inline: true },
                { name: 'Time', value: new Date().toLocaleString(), inline: true },
                { name: 'Status', value: 'No valid join code found', inline: false },
                { name: 'Message', value: `\`${(msg.body || '').substring(0, 100)}\``, inline: false }
            ],
            timestamp: new Date().toISOString(),
            footer: { text: 'User needs to send a valid join code (e.g., "bookname-abc123")' }
        }]
    };
    
    let media = null;
    if (msg.hasMedia) {
        media = await requireMedia(channel, msg, rawPayload);
        if (media) {
            limboPayload.embeds[0].fields.push({ 
                name: 'Media', 
                value: `${media.contentType} (${(media.buffer.length / 1024).toFixed(1)} KB)`,
                inline: false 
            });
        }
    }
    
    // SEND TO DISCORD (source of truth)
    try {
        await sendToDiscordThread(LIMBO_THREAD_ID, limboPayload, media, deps);
        logger.info({ phone: msg.phone }, 'Async: Limbo message forwarded to Discord');
    } catch (error) {
        logger.error({ error: error.message }, 'Async: Failed to forward limbo message');
        throw error;
    }
    
    // Ingestion is receive-only; the webhook acknowledgement is sufficient.
}

async function handlePendingBookAsync(channel, msg, bookRecord, deps) {
    const { pool, bots, logger } = deps;
    const { hermes: hermesBot } = bots;
    const tenantSchema = bookRecord.tenant_schema;
    
    logger.info({ fractalId: bookRecord.fractal_id, phone: msg.phone }, 'Async: Activating pending book');
    
    const bookIdResult = await pool.query(`
        SELECT id FROM ${tenantSchema}.books 
        WHERE fractal_id = $1
        LIMIT 1
    `, [bookRecord.fractal_id]);
    
    if (bookIdResult.rows.length === 0) {
        throw hold('Pending book unavailable');
    }
    
    const bookId = bookIdResult.rows[0].id;

    // TRUST: phone_number stores E.164 only for carrier-verified channels (twilio).
    // LINE, Telegram, email, and webhook all store null — their identifiers live in
    // channel_identifiers (Telegram) or are not persisted to book_engaged_phones at all.
    const phoneToStore = PHONE_CHANNELS.has(msg.channel) ? msg.phone : null;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            UPDATE core.book_registry 
            SET phone_number = $1, creator_phone = $1, status = 'active', activated_at = NOW(), updated_at = NOW()
            WHERE id = $2
        `, [phoneToStore, bookRecord.id]);
        await client.query(`
            UPDATE ${tenantSchema}.books 
            SET status = 'active'
            WHERE id = $1
        `, [bookId]);
        await client.query('COMMIT');
    } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
    } finally {
        client.release();
    }
    
    logger.info({ fractalId: bookRecord.fractal_id, bookId, phone: msg.phone, channel: msg.channel }, 'Async: Activated book');
    
    // TRUST: book_engaged_phones is an E.164 phone index — only twilio messages
    // carry carrier-verified phone numbers. All other channels (Telegram, LINE,
    // email, webhook) are excluded; their identity lives in channel_identifiers
    // (Telegram) or is not tracked here at all.
    if (PHONE_CHANNELS.has(msg.channel) && !deliveryContext.getStore()?.row.delivery_state.engagement) {
        await pool.query(`
            INSERT INTO core.book_engaged_phones (book_registry_id, phone, is_creator, first_engaged_at, last_engaged_at)
            VALUES ($1, $2, TRUE, NOW(), NOW())
            ON CONFLICT (book_registry_id, phone) DO UPDATE 
            SET last_engaged_at = NOW(), is_creator = TRUE
        `, [bookRecord.id, msg.phone]);
    }

    // Telegram: write to channel_identifiers + activate book_channels row.
    // Always upsert (DO UPDATE) so relinking always wins — latest join code
    // takes over immediately; messages never fire to a previous book by mistake.
    if (msg.channel === 'telegram') {
        // Step 1: Check if previously linked to a different book
        const prevLink = await pool.query(`
            SELECT book_fractal_id, tenant_schema FROM core.channel_identifiers
            WHERE channel = 'telegram' AND external_id = $1
        `, [String(msg.phone)]);
        if (prevLink.rows.length > 0 && prevLink.rows[0].book_fractal_id !== bookRecord.fractal_id) {
            const oldFractal = prevLink.rows[0].book_fractal_id;
            const oldSchema  = assertValidSchemaName(prevLink.rows[0].tenant_schema);
            try {
                await pool.query(`
                    UPDATE ${oldSchema}.book_channels
                    SET status = 'inactive', updated_at = NOW()
                    WHERE book_fractal_id = $1 AND direction = 'inpipe' AND channel = 'telegram'
                `, [oldFractal]);
                logger.info({ oldFractal, newFractal: bookRecord.fractal_id }, 'Async: Telegram old book_channels deactivated on relink');
            } catch (e) {
                logger.warn({ err: e.message }, 'Async: Telegram old book_channels deactivation skipped');
            }
        }
        // Step 2: Upsert — always points to the latest book
        await pool.query(`
            INSERT INTO core.channel_identifiers (channel, external_id, book_fractal_id, tenant_schema)
            VALUES ('telegram', $1, $2, $3)
            ON CONFLICT (channel, external_id)
            DO UPDATE SET book_fractal_id = EXCLUDED.book_fractal_id,
                          tenant_schema   = EXCLUDED.tenant_schema
        `, [String(msg.phone), bookRecord.fractal_id, tenantSchema]);
        // Step 3: Activate new book's book_channels row
        await pool.query(`
            UPDATE ${tenantSchema}.book_channels
            SET status = 'active', updated_at = NOW()
            WHERE book_fractal_id = $1 AND direction = 'inpipe' AND channel = 'telegram'
        `, [bookRecord.fractal_id]);
        logger.info({ fractalId: bookRecord.fractal_id }, 'Async: Telegram channel_identifiers + book_channels activated (latest wins)');
    }
    
    if (hermesBot && hermesBot.isReady()) {
        try {
            const tenantIdMatch = tenantSchema.match(/tenant_(\d+)/);
            const tenantId = tenantIdMatch ? parseInt(tenantIdMatch[1]) : 0;
            
            // outpipes_user is JSONB in core.book_registry — pg auto-parses it to an array.
            const outpipesUser = Array.isArray(bookRecord.outpipes_user) ? bookRecord.outpipes_user : [];
            let userOutputUrl = outpipesUser.length > 0 ? (outpipesUser[0]?.url || null) : null;
            
            logger.info({ bookName: bookRecord.book_name, tenantId, bookId, hasUserOutput: !!userOutputUrl }, 'Async: Hermes creating dual outputs');
            const dualThreads = await hermesBot.createDualThreadsForBook(
                bookRecord.outpipe_ledger,
                userOutputUrl,
                bookRecord.book_name,
                tenantId,
                bookId
            );
            
            const outputDestinations = {};
            if (dualThreads.output_01) outputDestinations.output_01 = dualThreads.output_01;
            if (dualThreads.output_0n) outputDestinations.output_0n = dualThreads.output_0n;
            
            await pool.query(`
                UPDATE ${tenantSchema}.books 
                SET output_credentials = COALESCE(output_credentials, '{}'::jsonb) || $1::jsonb
                WHERE id = $2
            `, [JSON.stringify(outputDestinations), bookId]);
            
            // SEND TO DISCORD (source of truth)
            const activationEmbed = {
                embeds: [{
                    title: `Book Activated`,
                    description: `Join code: \`${msg.joinCode}\``,
                    color: 0x00FF00,
                    fields: [
                        { name: 'Phone', value: msg.phone, inline: true },
                        { name: 'Book', value: bookRecord.book_name, inline: true },
                        { name: 'Fractal ID', value: bookRecord.fractal_id, inline: false }
                    ],
                    timestamp: new Date().toISOString()
                }]
            };
            
            if (dualThreads.output_01?.thread_id) {
                await sendToDiscordThread(dualThreads.output_01.thread_id, activationEmbed, null, deps);
            } else throw hold('Activation ledger destination missing');
            
            logger.info({ 
                threadId: dualThreads.output_01?.thread_id, 
                hasUserOutput: !!dualThreads.output_0n 
            }, 'Async: Hermes dual-thread setup complete');
        } catch (error) {
            logger.error({ error: error.message }, 'Async: Failed to create Hermes threads');
            throw hold('Book activation outcome requires reconciliation');
        }
    } else {
        throw hold('Book activation destination service unavailable');
    }
    
    // Ingestion is receive-only.
}

async function handleActiveBookAsync(channel, msg, rawPayload, bookRecord, deps) {
    const { pool, logger } = deps;
    const tenantSchema = bookRecord.tenant_schema;
    
    logger.info({ fractalId: bookRecord.fractal_id }, 'Async: Forwarding message to active book');
    
    const book = await bookSnapshot('bookSnapshot', async () => {
        const bookDetailsResult = await pool.query(`
        SELECT id, name, fractal_id, output_credentials, outpipes_user
        FROM ${tenantSchema}.books 
        WHERE fractal_id = $1
        LIMIT 1
    `, [bookRecord.fractal_id]);
    
        return bookDetailsResult.rows[0];
    });

    // PITA-AOP: Write an inpipe drop for every message so all channels converge
    // on writeDrop. Fire-and-forget — a drop failure never blocks the Discord
    // or capsule paths (those are the durable source-of-truth writes).
    ;(async () => {
        try {
            const _channelPrefixes = { twilio: 'wa', line: 'line', telegram: 'tg', email: 'email' };
            const _prefix = _channelPrefixes[msg.channel] || 'gen';
            // msg.messageId is set by every channel's normalizeMessage (Twilio: MessageSid,
            // LINE/Telegram/email: platform message ID). Fall back to a content hash so
            // media-only messages without body still get a stable but unique source_id.
            const _rawId = msg.messageId || deliveryContext.getStore()?.row.payload?.acceptance?.id
                || crypto.createHash('sha256').update(`${book.fractal_id}:${msg.phone || ''}:${Date.now()}`).digest('hex').slice(0, 24);
            const _sourceId = `${_prefix}:${_rawId}`;
            await writeDrop({
                pool,
                tenantSchema,
                bookInternalId: book.id,
                sourceId: _sourceId,
                metadataText: msg.body || `[${_prefix} message]`,
                tags: [],
                sentAt: msg.sentAt || null,
                phiStamp: inpipeBreathCount()
            });
        } catch (_dropErr) {
            logger.warn({ err: _dropErr.message, channel: msg.channel }, 'Async: writeDrop failed (non-fatal)');
        }
    })();

    // TRUST: book_engaged_phones is an E.164 phone index — only twilio messages
    // carry carrier-verified phone numbers. All other channels (Telegram, LINE,
    // email, webhook) are excluded; their identity lives in channel_identifiers
    // (Telegram) or is not tracked here at all.
    if (PHONE_CHANNELS.has(msg.channel) && !deliveryContext.getStore()?.row.delivery_state.engagement) {
        try {
            await pool.query(`
                INSERT INTO core.book_engaged_phones (book_registry_id, phone, is_creator, first_engaged_at, last_engaged_at)
                VALUES ($1, $2, FALSE, NOW(), NOW())
                ON CONFLICT (book_registry_id, phone) DO UPDATE 
                SET last_engaged_at = NOW()
            `, [bookRecord.id, msg.phone]);
            logger.info({ phone: msg.phone, fractalId: bookRecord.fractal_id }, 'Async: Tracked engagement');
        } catch (error) {
            logger.error({ error: error.message }, 'Async: Could not track engagement');
        }
    }
    
    const { resolveOutput: _resolveOutputAsync } = require('./output-resolver');
    const output01 = _resolveOutputAsync(book, 'output_01');
    
    // TRUST: creator_phone / phone_number are E.164 values stored only for twilio-activated books.
    // For non-phone channels (Telegram, LINE, email) bookRecord.creator_phone is null, so
    // isCreator is always false — embed color falls back to non-creator variant. Correct by design.
    const isCreator = (bookRecord.creator_phone && msg.phone === bookRecord.creator_phone) ||
                      (!bookRecord.creator_phone && msg.phone === bookRecord.phone_number);

    // ── Early message fractal ID (before Discord write) ───────────────────────
    // Generate here so the embed can carry 'Ref' + 'Breath' fields.
    // Hash is content-addressed (body only) → retries produce the same ID.
    //
    // breatheCount (_b{N}_ segment) is the node-time anchor for this packet:
    //   • stored as phi_breathe_stamp in anatta_messages + core.message_ledger
    //   • to verify a packet's arrival time, cross-check N against the
    //     core.system_counters 'phi_breathe_count' value for that window —
    //     a backdated or replayed packet will carry an N out of range for the
    //     claimed wall-clock timestamp.
    //   • see lib/phi-breathe.js class header for the full tamper-detection contract.
    const queueContext = deliveryContext.getStore();
    const anchor = await messageAnchor();
    const _earlyTs         = anchor.at;
    const _earlyTenantMatch = bookRecord.tenant_schema?.match(/tenant_(\d+)/);
    const _earlyTenantId   = _earlyTenantMatch ? parseInt(_earlyTenantMatch[1]) : 0;
    const _earlyBreatheN   = anchor.breathe;
    const _earlyContentHash = crypto.createHash('sha256').update(msg.body || '').digest('hex');
    const makeRef = () => fractalId.generateMsg(book.fractal_id, _earlyTenantId, _earlyTs, _earlyContentHash,
        _earlyBreatheN, queueContext?.row.payload?.acceptance?.id);
    const _earlyMsgId = queueContext ? await queueContext.memo('messageRef', makeRef) : makeRef();

    const embed = {
        description: msg.body || '_(No text content)_',
        color: isCreator ? 0x25D366 : 0x7289DA,
        fields: [
            { name: 'Phone',  value: msg.phone,              inline: true  },
            { name: 'Book',   value: book.name,              inline: true  },
            { name: 'Time',   value: new Date().toLocaleString(), inline: true },
            { name: 'Ref',    value: _earlyMsgId,            inline: false },
            { name: 'Breath', value: String(_earlyBreatheN), inline: true  }
        ],
        timestamp: new Date().toISOString()
    };
    const label = deliveryPolicy.entryLabel(queueContext?.row);
    if (label) embed.fields.push({ name: 'Entry', value: label, inline: false });
    
    // Queue retry owns the retry budget; do not multiply it with another loop.
    const media = queueContext?.row.delivery_state.flow === 2
        ? await queueContext.bounded('prepare', deliveryPolicy.PREPARATION_MS,
            () => requireMedia(channel, msg, rawPayload))
        : await requireMedia(channel, msg, rawPayload);
    if (media) embed.fields.push({
        name: 'Media',
        value: `${media.contentType} (${(media.buffer.length / 1024).toFixed(1)} KB)`,
        inline: false
    });
    
    // SEND TO DISCORD (source of truth) - Ledger thread
    let discordResponse = null;
    if (queueContext && (output01?.type !== 'thread' || !output01?.thread_id)) {
        const error = Object.assign(new Error('Ledger destination not configured'), { code: 'INPIPE_LEDGER_UNCONFIGURED' });
        if (queueContext.row.delivery_state.flow === 2)
            await queueContext.isolate('ledger-config', () => { throw error; });
        else throw error;
    }
    if (output01?.type === 'thread' && output01?.thread_id) {
        const publishLedger = async () => {
        discordResponse = await sendToDiscordThread(output01.thread_id, { embeds: [embed] }, media, deps,
            { reconcileReference: _earlyMsgId });
            logger.info({ threadId: output01.thread_id }, 'Async: Sent to Ledger thread');
        };
        if (queueContext?.row.delivery_state.flow === 2) {
            await queueContext.isolate('ledger', publishLedger, {
                timeoutMs: media ? deliveryPolicy.BINARY_UPLOAD_MS : deliveryPolicy.TEXT_PUBLICATION_MS
            });
        } else {
            try { await publishLedger(); }
            catch (error) {
                logger.error({ error: error.message }, 'Async: Failed to send to Ledger');
                if (queueContext) throw error;
            }
        }
    }
    if (queueContext?.row.delivery_state.flow === 2)
        await assertCanonicalLedger(queueContext, `thread:${output01?.thread_id || 'missing'}`);
    
    // OUTPUT #0n: fractal user outpipes (discord webhook / email / custom webhook).
    // routeUserOutput handles both typed outpipes_user and legacy output_credentials.webhooks
    // fallback in one place — book must include outpipes_user from the re-query above.
    // media_url uses the Discord CDN attachment URL (stable) when available.
    try {
        // sender = non-discretionary identity; senderName = claim forwarded for label only.
        // buildSenderLabel in lib/outpipes/base.js composes "phone [name]" at the delivery edge.
        const outpipeCapsule = {
            sender:     msg.phone,
            senderName: msg.senderName || null,
            text:       [label, msg.body || ''].filter(Boolean).join('\n'),
            packet_ref: _earlyMsgId,
            media_url:  discordResponse?.data?.attachments?.[0]?.url || null,
            media_type: media?.contentType || msg.mediaContentType || null,
            book_name:  book.name || null,
            timestamp:  new Date().toISOString()
        };
        const publishSubscribers = () => routeUserOutput(outpipeCapsule, {
            isMedia: !!media,
            ...mediaUploadOptions(media, msg.mediaContentType)
        }, book, { pool, tenantSchema });
        await (queueContext ? queueContext.isolate('subscribers', publishSubscribers) : publishSubscribers());
    } catch (err) {
        logger.warn({ err: err.message }, 'Async: routeUserOutput error (non-fatal)');
        if (queueContext) throw err;
    }

    // ── Capsule pipeline ─────────────────────────────────────────────────────
    // Fix #2: await DB writes so a failure surfaces to markQueueRetry rather than
    // being swallowed silently. Discord has already written (line above) so the
    // human-readable record is safe; this ensures the Postgres read-path row is
    // durable relative to the queue item — same contract as processWebhookMessage.
    // IPFS pin remains fire-and-forget inside processCapsule (network-optional).
    // A DB failure retries archive writes using the persisted message ID and
    // delivery receipt; it does not re-send the Discord embed.
    const archive = () => processCapsule(book, bookRecord, msg, media, discordResponse, deps, {
        awaitDbWrites: true, messageFractalId: _earlyMsgId, timestamp: anchor.at, breatheCount: anchor.breathe
    });
    if (queueContext?.row.delivery_state.flow === 2) await queueContext.isolate('archive', archive);
    else await archive();
}

module.exports = {
    MAX_QUEUE_SIZE,
    MESSAGE_QUEUE,
    getCachedDepth,
    setPool,
    totalQueueDepth,
    enqueueItem,
    recoverStaleProcessing,
    cleanupDoneMessages,
    startQueueProcessor,
    cleanupIdempotencyCache,
    processQueuedMessage,
    processQueuePhase,
    assertCanonicalLedger,
    reconcileUncertainPublications,
    handlePacketFailure,
    createMediaStaging,
    sendToDiscordThread,
    summarizeUnresolvedEntries,
    sendChannelResponse,
    sleep
};
