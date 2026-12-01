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
const { MediaStaging } = require('./media-staging');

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
    const result = await new OrderedInpipe(_pool).enqueue(item, MAX_QUEUE_SIZE);
    _depthCacheTime = 0;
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
        logger.error({ err }, 'Queue cleanup failed');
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
    const { logger, channelRegistry } = deps;
    _queueShutdown = false;
    const coordinator = new OrderedInpipe(_pool);
    const staging = deps.mediaStaging || createMediaStaging(coordinator,deps);
    const stagedDeps = { ...deps, mediaStaging: staging };

    logger.info({
        normalGapMs: NORMAL_GAP_MS,
        burstGapMs: BURST_GAP_MS,
        burstThreshold: BURST_THRESHOLD
    }, '⚙️ Queue processor started (PostgreSQL-backed, adaptive async loop)');

    const runLoop = async function loop() {
        let _dequeueFailures = 0;
        while (!_queueShutdown) {
            const hermes = deps.bots?.hermes;
            const botReady = hermes?.client?.isReady ? hermes.client.isReady() : hermes?.isReady?.();
            // Webhooks can durably enqueue during warm-up, but never claim a
            // delivery lease or produce an unanchored stamp before dependencies.
            if (!botReady || !phiBreathe.isCounterReady()) {
                await _interruptibleSleep(250);
                continue;
            }
            let item;
            try {
                item = await dequeueItem();
                _dequeueFailures = 0; // reset on any success
            } catch (err) {
                _dequeueFailures++;
                const backoffMs = Math.min(1000 * Math.pow(2, _dequeueFailures - 1), 30000);
                logger.error({ err: err.message, backoffMs, attempt: _dequeueFailures }, 'dequeueItem failed — backing off');
                await _interruptibleSleep(backoffMs);
                continue;
            }

            if (_queueShutdown) break;

            if (!item) {
                await _interruptibleSleep(100);
                continue;
            }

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
                logger[isFailed ? 'warn' : 'error'](`Inpipe delivery outcome=${newStatus} ref=${ref} queue=${item._queueId} code=${code} stage=${failure.stage} http=${failure.httpStatus || '-'} provider=${failure.providerCode || '-'} disposition=${state.disposition || '-'} retryMs=${retryMs} recoveryMs=${recoveryMs} depth=${depth}`);
                if (item._queueRow.delivery_state?.flow === 2 && newStatus !== 'fenced')
                    await recordGapNotice(coordinator, item._queueRow).catch(() => logger.warn('Delivery gap notice admission deferred'));
            }

            if (processed) {
                const finished = await new OrderedInpipe(_pool).finish(item._queueRow).then(() => true).catch(async err => {
                    await new OrderedInpipe(_pool).retry(item._queueRow, err).catch(() => {});
                    logger.error(`Inpipe delivery outcome=completion_failed ref=${ref} queue=${item._queueId}`);
                    return false;
                });
                const depth = await totalQueueDepth();
                if (finished) logger.info(`Inpipe delivery outcome=done ref=${ref} queue=${item._queueId} elapsedMs=${Date.now() - startTime} depth=${depth}`);
                if(finished && item._queueRow.delivery_state?.gap)
                    await recordGapNotice(coordinator,item._queueRow)
                        .catch(()=>logger.warn('Recovery notice admission deferred'));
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
    const workerCount = deps.inpipeWorkers ?? deliveryPolicy.MAX_ACTIVE;
    if (!Number.isInteger(workerCount) || workerCount < 1 || workerCount > deliveryPolicy.MAX_ACTIVE)
        throw new Error(`Inpipe workers must be between 1 and ${deliveryPolicy.MAX_ACTIVE}`);
    const loopDone = Promise.all(Array.from({ length: workerCount }, () => runLoop()));
    const cleanupTimer = setInterval(() => {
        staging.cleanup({ authority: isDeliveryAuthority() }).catch(() => logger.warn('Temporary media cleanup deferred'));
        coordinator.compactDone().catch(() => logger.warn('Completed queue index compaction deferred'));
        repairGapNotices(coordinator).catch(() => logger.warn('Delivery gap notice recovery deferred'));
        coordinator.diagnostics().then(info => logger.info(`Inpipe backlog pending=${info.pending} active=${info.active} held=${info.held} gaps=${info.gaps} blocked=${info.blocked_successors} overdue=${info.overdue} oldestSec=${Math.round(info.oldest_seconds || 0)}`))
            .catch(() => logger.warn('Inpipe diagnostics unavailable'));
    }, 60_000);
    cleanupTimer.unref();

    return {
        stop() {
            clearInterval(cleanupTimer);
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
            ...(rawPayload.isGapNotice ? { kind: 'notice' } : {}) }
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
            if (row.delivery_state.phase === 'route') {
                next = await resolvePacketRoute(item.msg, item.rawPayload, item.channel, deps);
            } else {
                if (row.delivery_state.flow === 2)
                    await queue.checkpoint(row, { ...row.delivery_state, remainingDestinations: true });
                await processQueuedMessage(item.msg, item.rawPayload, channel, deps, item.channel);
                if (row.delivery_state.flow === 2) {
                    const remaining = context.errors.some(error =>
                        error.code !== 'INPIPE_HELD' && error.code !== 'INPIPE_FENCED' &&
                        row.delivery_state.deliveries?.[error.deliveryStage]?.state !== 'started');
                    await queue.checkpoint(row, { ...row.delivery_state, remainingDestinations: remaining });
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

async function recordGapNotice(queue, row) {
    if (row.payload.rawPayload?.isGapNotice) return;
    const state = row.delivery_state, entry = state.entry;
    const book = state.bookSnapshot || state.webhookBookSnapshot || row.payload.rawPayload?.book;
    if (!state.gap || !entry || !book || state.noticeDisposition===state.disposition) return;
    const text = row.status==='done'
        ? `Entry #${entry.index}: recovered — late delivery completed with its original reference.`
        : `Entry #${entry.index}: ${state.disposition === 'unconfirmed' ? 'delivery unconfirmed' :
        state.disposition === 'unrecoverable' ? 'attachment could not be recovered automatically' : 'attachment delayed'}.\nLater entries can continue. Any recovered attachment will retain this original entry number.`;
    const { resolveOutput } = require('./output-resolver');
    const ledger = resolveOutput(book, 'output_01');
    await queue.enqueue({
        channel: 'outbox', messageSid: `gap:${row.payload.acceptance.id}:${state.disposition}`,
        msg: { tenantSchema: entry.tenant, fractalId: entry.fractalId, phone: 'delivery-status', body: text, hasMedia: false },
        rawPayload: {
            capsule: { id: `gap:${row.payload.acceptance.id}:${state.disposition}`, text, sender: 'NyanBook delivery status' },
            options: {}, book, isGapNotice: true, sourceQueueId: row.id, noticeThread: ledger?.thread_id || null
        }
    });
    await queue.pool.query(`UPDATE core.message_queue SET
        delivery_state=jsonb_set(delivery_state,'{noticeDisposition}',to_jsonb($2::text))
        WHERE id=$1 AND status<>'processing' AND delivery_state->>'disposition'=$2`,
    [row.id,state.disposition]);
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

async function repairGapNotices(queue) {
    const result = await queue.pool.query(`SELECT * FROM core.message_queue
        WHERE status IN ('pending','failed','done') AND delivery_state->>'gap'='true'
            AND delivery_state->>'compacted' IS DISTINCT FROM 'true'
            AND delivery_state->'entry' IS NOT NULL
            AND delivery_state->>'noticeDisposition' IS DISTINCT FROM delivery_state->>'disposition'
            AND payload->'rawPayload'->>'isGapNotice' IS DISTINCT FROM 'true'
        ORDER BY id LIMIT 20`);
    for (const row of result.rows) await recordGapNotice(queue,row);
}

// Process a single queued message
async function processQueuedMessage(msg, rawPayload, channel, deps, channelName) {
    const { pool, logger } = deps;

    if (channelName === 'outbox') {
        if (!deliveryContext.getStore()) throw hold('Delivery ownership required');
        assertValidSchemaName(msg.tenantSchema);
        if (rawPayload.book.fractal_id !== msg.fractalId) throw hold('Delivery book snapshot mismatch');
        if (rawPayload.isGapNotice && rawPayload.sourceQueueId && !deliveryContext.getStore().row.delivery_state.outpipePlan) {
            const source = await pool.query(`SELECT status FROM core.message_queue
                WHERE id=$1 AND delivery_state->'entry'->>'book'=$2`,
            [rawPayload.sourceQueueId,`${msg.tenantSchema}:${msg.fractalId}`]);
            if (source.rows[0]?.status === 'done')
                rawPayload.capsule = { ...rawPayload.capsule,
                    text: rawPayload.capsule.text.replace(/^Entry #(\d+):[^\n]+/, 'Entry #$1: recovered and delivered with its original reference.') };
        }
        if (rawPayload.isGapNotice && rawPayload.noticeThread) {
            await deliveryContext.getStore().isolate('gap-ledger', () =>
                sendToDiscordThread(rawPayload.noticeThread, { content: rawPayload.capsule.text }, null, deps));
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
    const create = () => ({
        at: context?.row.payload?.acceptance?.at || new Date().toISOString(),
        breathe: phiBreathe.phiBreatheCount
    });
    return context ? context.memo('messageAnchor', create) : create();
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
    const discordPayload = {
        username:   buildSenderLabel(msg.phone, msg.senderName),
        avatar_url: 'https://cdn.discordapp.com/embed/avatars/0.png',
        content:    msg.body || '',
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
        discordResponse = await sendToDiscordThread(_ledgerOutput.thread_id, discordPayload, mediaItems, deps);
        logger.info({ threadId: _ledgerOutput.thread_id, count: mediaItems.length }, 'Webhook queue: base64 attachments uploaded to Discord');
    } else {
        // Normal path: media_url embed or text-only — use webhook helper.
        const sendToLedger = helpers?.sendToLedger;
        if (mediaItems.length) throw hold('Attachment ledger destination missing');
        if (!sendToLedger) throw hold('Ledger publisher missing');
        discordResponse = await sendToLedger(discordPayload, {
            isMedia: !!msg.media_url,
            output: _ledgerOutput,
            orderedStage: 'webhook-ledger'
        }, book);
    } };
    const webhookContext = deliveryContext.getStore();
    await (webhookContext ? webhookContext.isolate('ledger', publishLedger) : publishLedger());

    // sender = non-discretionary identity; senderName = claim forwarded for label only.
    // buildSenderLabel in lib/outpipes/base.js composes "phone [name]" at the delivery edge.
    const outpipeCapsule = {
        sender:     msg.phone,
        senderName: msg.senderName || null,
        text:       msg.body || '',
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
                phiStamp: phiBreathe.phiBreatheCount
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
        logger.warn({ err: err.message }, 'Idempotency DB cleanup error (non-fatal)');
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


async function sendToDiscordThread(threadId, payload, media, deps, {stage=`thread:${threadId}`,requireAttachment=false} = {}) {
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
                timeout: context?.row.delivery_state.flow === 2 ? 15_000 : 45000,
                signal: context?.signal,
                maxBodyLength: 27 * 1024 * 1024,
                headers: {
                    'Authorization': `Bot ${hermesToken}`,
                    ...form.getHeaders()
                }
            });
        } else {
            return await axios.post(`https://discord.com/api/v10/channels/${threadId}/messages`, body, {
                timeout: context?.row.delivery_state.flow === 2 ? 5_000 : 45000,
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
    return orderedDelivery(stage, () => trySend(1), {
        requireReceipt: true, requireAttachment, destination: `discord:thread:${threadId}`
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
                phiStamp: phiBreathe.phiBreatheCount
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
    const media = await requireMedia(channel, msg, rawPayload);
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
            discordResponse = await sendToDiscordThread(output01.thread_id, { embeds: [embed] }, media, deps);
            logger.info({ threadId: output01.thread_id }, 'Async: Sent to Ledger thread');
        };
        if (queueContext?.row.delivery_state.flow === 2) {
            await queueContext.isolate('ledger', publishLedger);
        } else {
            try { await publishLedger(); }
            catch (error) {
                logger.error({ error: error.message }, 'Async: Failed to send to Ledger');
                if (queueContext) throw error;
            }
        }
    }
    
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
            text:       label ? `${label}\n${msg.body || ''}` : msg.body || '',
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
    handlePacketFailure,
    createMediaStaging,
    sendToDiscordThread,
    recordGapNotice,
    repairGapNotices,
    sendChannelResponse,
    sleep
};
