// Bidirectional message pipe — handles both inbound channels (Twilio/LINE/Telegram/email
// webhooks, agent write POST) and the outbound agent read GET. All inbound paths enqueue
// to core.message_queue before ack; the read path queries PostgreSQL (tenant messages table).
const { AttachmentIngestion } = require('../utils/attachment-ingestion');
const { normalizeDocList, normalizePhotoList } = require('./nyan-ai/media');
const { TwilioChannel } = require('../lib/channels/twilio');
const { LineChannel } = require('../lib/channels/line');
const { EmailChannel } = require('../lib/channels/email');
const { TelegramChannel } = require('../lib/channels/telegram');
const { VALID_SCHEMA_PATTERN, DISCORD_SNOWFLAKE_RE, ISO8601_STRICT_RE } = require('../lib/validators');
const format = require('pg-format');
const rateLimit = require('express-rate-limit');
const { createHash } = require('node:crypto');
const {
    webhookPayloadSchema,
    MAX_PHOTO_BYTES,
    MAX_DOC_BYTES,
    deriveMimeFromDoc,
    deriveMimeFromPhoto,
} = require('../lib/agent-pipe-schema');

const {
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
    sendChannelResponse
} = require('../lib/packet-queue');
const { runBootstrap } = require('../lib/spore-bootstrap');
const { register: registerGenericInpipe } = require('./inpipe/generic');

function registerPipeRoutes(app, deps) {
    const { pool, bots, helpers, constants, logger } = deps;
    const { hermes: hermesBot } = bots || {};
    const NYANBOOK_LEDGER_WEBHOOK = constants?.NYANBOOK_LEDGER_WEBHOOK;
    const HERMES_TOKEN = constants?.HERMES_TOKEN || process.env.HERMES_TOKEN;
    
    if (!pool) {
        logger.warn('Inpipe routes: pool not available, skipping registration');
        return;
    }

    setPool(pool);
    
    const twilioChannel = new TwilioChannel({ logger });
    twilioChannel.initialize().catch(err => logger.error({ err }, 'TwilioChannel init failed'));

    const lineChannel = new LineChannel({ logger });
    lineChannel.initialize().catch(err => logger.error({ err }, 'LineChannel init failed'));

    const emailChannel = new EmailChannel({ logger });
    emailChannel.initialize().catch(err => logger.error({ err }, 'EmailChannel init failed'));

    const telegramChannel = new TelegramChannel({ logger });
    telegramChannel.initialize().then(() => {
        if (telegramChannel.isConfigured()) {
            const domain = process.env.REPLIT_DOMAINS?.split(',')[0];
            if (domain) {
                telegramChannel.setWebhook(domain).catch(err =>
                    logger.warn({ error: err.message }, 'Telegram setWebhook deferred (will retry on next restart)')
                );
            }
        }
    }).catch(err => logger.error({ err }, 'TelegramChannel init failed'));

    const webhookChannel = {
        downloadMedia: () => null,
        sendReply: () => Promise.resolve(),
        getEmptyResponse: () => ({ body: '' }),
        isConfigured: () => true
    };
    const channelRegistry = { twilio: twilioChannel, line: lineChannel, email: emailChannel, telegram: telegramChannel, webhook: webhookChannel };

    // Inpipe packet processing is prod-only.
    // Dev env shares the same DB but must never process queued packets — doing so
    // would write ledger rows and embed breath stamps into the append-only sequence
    // from a non-authoritative instance.  Playground / AI routes are unaffected
    // (they are discretionary, stateless calls that don't touch the ledger).
    const isProd = require('../lib/delivery-environment').isDeliveryAuthority();
    let queueProcessor = null;
    const stopCleanup = [];
    if (isProd) {
        if (!deps.maintenance) throw new Error('Inpipe maintenance scheduler not initialized');
        recoverStaleProcessing(logger).catch(err => logger.error({ err }, 'Queue recovery startup failed'));
        queueProcessor = startQueueProcessor({ ...deps, channelRegistry });
        stopCleanup.push(
            deps.maintenance.periodic('inpipe-idempotency', () => cleanupIdempotencyCache(pool, logger), 60 * 1000),
            deps.maintenance.periodic('inpipe-done-cleanup', () => cleanupDoneMessages(pool, logger), 60 * 60 * 1000)
        );
    } else {
        logger.warn('⚠️  Dev mode: inpipe queue processor DISABLED — packets will not be processed (prod only)');
    }

    const registeredRoutes = ['POST /api/twilio/webhook'];
    
    app.post('/api/twilio/webhook', async (req, res) => {
        const started = Date.now();
        let ref = 'unknown';
        try {
            const sigResult = twilioChannel.validateSignature(req);
            if (!sigResult.valid) {
                logger.warn({ error: sigResult.error }, 'Twilio signature validation failed');
                return res.status(sigResult.status).send('Forbidden');
            }

            const rawPayload = twilioChannel.parsePayload(req);
            const messageSid = rawPayload.messageId;
            
            if (!messageSid) return res.status(400).send('Message identity required');
            ref = createHash('sha256').update(messageSid).digest('hex').slice(0, 16);
            
            const msg = twilioChannel.normalizeMessage(rawPayload);
            
            // Ignore sandbox join commands immediately
            if (twilioChannel.isSandboxJoinCommand(msg.bodyLower)) {
                logger.info('Ignoring Twilio sandbox join command');
                return sendChannelResponse(res, twilioChannel);
            }
            
            // Identity dedupe and acceptance commit together. Never burn a
            // provider identity before a full/failed enqueue can roll back.
            const accepted = await enqueueItem({
                msg,
                rawPayload,
                channel: 'twilio',
                messageSid,
                queuedAt: Date.now()
            });
            
            // Keep sanitized evidence in the message: the production logger
            // intentionally prints only msg, not structured object fields.
            logger.info(`Twilio intake outcome=${accepted.duplicate ? 'duplicate' : 'accepted'} ref=${ref} queue=${accepted.id || 'legacy'} elapsedMs=${Date.now() - started}`);
            
            // IMMEDIATE ACK to Twilio (prevents timeout retries)
            return sendChannelResponse(res, twilioChannel);
            
        } catch (error) {
            const code = /^[A-Z0-9_]{1,40}$/.test(error.code || '') ? error.code : 'INPIPE_ADMISSION_FAILED';
            logger.error(`Twilio intake outcome=rejected ref=${ref} code=${code} elapsedMs=${Date.now() - started}`);
            const response = twilioChannel.getEmptyResponse();
            // Twilio must have 5xx/timeout retries enabled at the provider;
            // never acknowledge a packet that failed durable acceptance.
            res.set('Retry-After', '2').status(503).send(response.body);
        }
    });

    // ─── LINE WEBHOOK ────────────────────────────────────────────
    // Listen-only: receive → normalize → queue → Discord outpipe.
    // No reply sent back to Line sender (sendReply is no-op).
    // Skip route registration if LINE_CHANNEL_SECRET is absent.
    if (lineChannel.isConfigured()) {
        registeredRoutes.push('POST /api/line/webhook');
        app.post('/api/line/webhook', async (req, res) => {
            try {
                const sigResult = lineChannel.validateSignature(req);
                if (!sigResult.valid) {
                    logger.warn({ error: sigResult.error }, 'Line signature validation failed');
                    return res.status(sigResult.status).json({ error: sigResult.error });
                }

                const rawPayload = lineChannel.parsePayload(req);
                if (!rawPayload) {
                    logger.info('Line webhook: no message event — ACK and skip');
                    return res.status(200).json({});
                }

                const msg = lineChannel.normalizeMessage(rawPayload);
                if (!msg) {
                    return res.status(200).json({});
                }
                if (!msg.messageId) return res.status(503).json({ error: 'Message identity required' });

                logger.info({
                    userId: msg.phone,
                    body: msg.body?.substring(0, 50),
                    joinCode: msg.joinCode,
                    hasMedia: msg.hasMedia,
                    queueSize: MESSAGE_QUEUE.length
                }, 'Line webhook received — queuing');

                if (await totalQueueDepth() >= MAX_QUEUE_SIZE) {
                    logger.warn({ queueSize: getCachedDepth() }, 'Queue full — rejecting Line message');
                    return res.status(503).json({ error: 'Server busy, please retry' });
                }

                await enqueueItem({
                    msg,
                    rawPayload,
                    channel: 'line',
                    messageSid: msg.messageId,
                    queuedAt: Date.now()
                });

                logger.info({
                    messageId: msg.messageId,
                    hasMedia: msg.hasMedia,
                    queueDepth: getCachedDepth()
                }, 'Line message queued');

                // Immediate 200 ACK to Line (required within 1 second)
                return res.status(200).json({});

            } catch (error) {
                logger.error({ error: error.message, stack: error.stack }, 'Line webhook error');
                return res.status(503).json({ error: 'Message not accepted; retry required' });
            }
        });
    } else {
        logger.warn('LINE_CHANNEL_SECRET not set — /api/line/webhook not registered');
    }

    // ─── EMAIL INPIPE ────────────────────────────────────────────
    // bookcode@nyanbook.io → parse local part → route to Discord book.
    // Routing is stateless: TO address always determines the book.
    // MX record + provider webhook must be configured externally.
    // Secret validation: X-Inpipe-Secret header must match EMAIL_INPIPE_SECRET.
    if (emailChannel.isConfigured()) {
        registeredRoutes.push('POST /api/email/inpipe');
        app.post('/api/email/inpipe', async (req, res) => {
            try {
                const secretResult = emailChannel.validateSecret(req);
                if (!secretResult.valid) {
                    logger.warn({ error: secretResult.error }, 'Email inpipe: auth failed');
                    return res.status(secretResult.status).json({ error: secretResult.error });
                }

                const rawPayload = emailChannel.parsePayload(req);

                if (!rawPayload.toLocal) {
                    logger.warn('Email inpipe: could not parse TO local part');
                    return res.status(200).json({});
                }

                const msg = emailChannel.normalizeMessage(rawPayload);

                if (!msg.body && !msg.hasMedia) {
                    logger.info({ from: msg.phone }, 'Email inpipe: empty message — skip');
                    return res.status(200).json({});
                }

                logger.info({
                    from: msg.phone,
                    joinCode: msg.joinCode,
                    bodyPreview: msg.body?.substring(0, 60),
                    queueSize: MESSAGE_QUEUE.length
                }, 'Email inpipe received — queuing');

                if (await totalQueueDepth() >= MAX_QUEUE_SIZE) {
                    logger.warn({ queueSize: getCachedDepth() }, 'Queue full — rejecting email message');
                    return res.status(503).json({ error: 'Server busy, please retry' });
                }

                await enqueueItem({
                    msg,
                    rawPayload,
                    channel: 'email',
                    messageSid: msg.messageId,
                    queuedAt: Date.now()
                });

                logger.info({
                    messageId: msg.messageId,
                    queueDepth: getCachedDepth()
                }, 'Email message queued');

                return res.status(200).json({});

            } catch (error) {
                logger.error({ error: error.message, stack: error.stack }, 'Email inpipe error');
                return res.status(200).json({});
            }
        });
    } else {
        logger.warn('⚠️ EMAIL_INPIPE_SECRET not set — /api/email/inpipe not registered');
    }

    // ─── TELEGRAM WEBHOOK ───────────────────────────────────────
    // Reply-capable: bot can send messages back to the user.
    // /start JOINCODE activates the book; subsequent messages are
    // routed via core.channel_identifiers (Telegram-only path).
    // WhatsApp/LINE continue using book_engaged_phones (legacy).
    // Skip route registration if TELEGRAM_BOT_TOKEN is absent.
    if (telegramChannel.isConfigured()) {
        registeredRoutes.push('POST /api/telegram/webhook');
        app.post('/api/telegram/webhook', async (req, res) => {
            try {
                const sigResult = telegramChannel.validateSignature(req);
                if (!sigResult.valid) {
                    logger.warn({ error: sigResult.error }, 'Telegram signature validation failed');
                    return res.status(sigResult.status).json({ error: sigResult.error });
                }

                const rawPayload = telegramChannel.parsePayload(req);
                if (!rawPayload) {
                    return res.status(200).json({});
                }

                const msg = telegramChannel.normalizeMessage(rawPayload);
                if (!msg) {
                    return res.status(200).json({});
                }

                logger.info({
                    userId:    msg.phone,
                    body:      msg.body?.substring(0, 50),
                    joinCode:  msg.joinCode,
                    hasMedia:  msg.hasMedia,
                    queueSize: MESSAGE_QUEUE.length
                }, 'Telegram webhook received — queuing');

                if (await totalQueueDepth() >= MAX_QUEUE_SIZE) {
                    logger.warn({ queueSize: getCachedDepth() }, 'Queue full — rejecting Telegram message');
                    return res.status(200).json({});
                }

                await enqueueItem({
                    msg,
                    rawPayload,
                    channel:    'telegram',
                    messageSid: msg.messageId,
                    queuedAt:   Date.now()
                });

                logger.info({
                    messageId:  msg.messageId,
                    hasMedia:   msg.hasMedia,
                    queueDepth: getCachedDepth()
                }, 'Telegram message queued');

                return res.status(200).json({});
            } catch (error) {
                logger.error({ error: error.message, stack: error.stack }, 'Telegram webhook error');
                return res.status(200).json({}); // Always 200 to Telegram to prevent retries
            }
        });
    } else {
        logger.warn('⚠️ TELEGRAM_BOT_TOKEN not set — /api/telegram/webhook not registered');
    }

    const webhookLimiter = rateLimit({
        windowMs: 60 * 1000,
        max: 60,
        validate: { xForwardedForHeader: false },
        handler: (req, res) => {
            logger.warn({ ip: req.ip }, 'Webhook rate limit exceeded');
            res.status(429).json({ error: 'Too many requests, please try again later.' });
        }
    });

    const HTTPS_ONLY = (val) => val == null || /^https?:\/\//i.test(val);
    // webhookPayloadSchema is imported from lib/agent-pipe-schema.js — the
    // single source of truth shared with the unit test suite so schema changes
    // are always validated by tests automatically.

    // Shared attachment parser for both agent pipe endpoints.
    // Extracts text from base64 documents/photos, appends to body, derives media_type.
    // Non-fatal: parse failures are logged and skipped, not surfaced as 500s.
    async function parseAgentAttachments({ photos, documents, text, clientIp }) {
        const photoList = normalizePhotoList(photos || [], null);
        const docList   = normalizeDocList(documents || [], null, null);

        // Per-entry size guards (base64 length → approximate byte size).
        // Constants shared with the test suite via lib/agent-pipe-schema.js.
        for (const p of photoList) {
            const b64 = typeof p === 'string' ? p : p.data;
            if (b64 && Math.ceil(b64.length * 3 / 4) > MAX_PHOTO_BYTES) {
                const name = p.name || 'photo';
                throw Object.assign(new Error(`Photo "${name}" exceeds 10 MB limit.`), { status: 413 });
            }
        }
        for (const d of docList) {
            if (d.data && Math.ceil(d.data.length * 3 / 4) > MAX_DOC_BYTES) {
                throw Object.assign(new Error(`Document "${d.name}" exceeds 20 MB limit.`), { status: 413 });
            }
        }

        let body = text || '';
        const hasMedia = !!(photoList.length || docList.length);
        let derivedMediaType = null;

        if (docList.length > 0) {
            // Derive MIME from the primary document (type token or filename ext).
            // deriveMimeFromDoc returns null for unknown formats → falls back to
            // 'application/octet-stream' so the monthly email breakdown always
            // has a non-null bucket rather than silently going into "other".
            derivedMediaType = deriveMimeFromDoc(docList[0]) || 'application/octet-stream';
            try {
                const ingested = await AttachmentIngestion.ingest(docList, clientIp);
                if (ingested.extractedText) {
                    body = body
                        ? `${body}\n\n[Attached Documents]\n${ingested.extractedText}`
                        : `[Attached Documents]\n${ingested.extractedText}`;
                }
            } catch (err) {
                logger.warn({ err: err.message }, 'Agent pipe: document ingestion failed (non-fatal)');
            }
        }

        if (photoList.length > 0 && !derivedMediaType) {
            // Derive MIME from the primary photo entry (name/type → fallback image/jpeg).
            derivedMediaType = deriveMimeFromPhoto(photoList[0]);
        }

        return { body, hasMedia, derivedMediaType };
    }

    app.post('/api/webhook/:fractalId', webhookLimiter, async (req, res) => {
        try {
            const fractalIdParam = req.params.fractalId;

            // Auth first — O(1) lookup from core.book_registry.
            // core.book_registry is the single source of truth for the token↔book mapping.
            // Same pattern as POST /api/agent/message. No fractalId parse needed —
            // the registry row already carries tenant_schema and confirms the fractal_id.
            const authHeader = req.headers.authorization;
            if (!authHeader || !authHeader.startsWith('Bearer ')) {
                return res.status(401).json({ error: 'Authorization required. Use: Authorization: Bearer <agent_token>' });
            }
            const providedToken = authHeader.slice(7).trim();
            if (!providedToken) {
                return res.status(401).json({ error: 'Bearer token must not be empty' });
            }
            const crypto = require('crypto');
            const providedHash = crypto.createHash('sha256').update(providedToken).digest('hex');
            const registryRow = await pool.query(
                `SELECT fractal_id, tenant_schema FROM core.book_registry WHERE agent_token_hash = $1`,
                [providedHash]
            );
            if (registryRow.rows.length === 0) {
                return res.status(401).json({ error: 'Invalid agent token' });
            }
            const { fractal_id: registryFractalId, tenant_schema: tenantSchema } = registryRow.rows[0];
            // Defense in depth: the token must be scoped to THIS specific book.
            if (registryFractalId !== fractalIdParam) {
                return res.status(403).json({ error: 'Token is not authorized for this book' });
            }
            if (!VALID_SCHEMA_PATTERN.test(tenantSchema)) {
                return res.status(400).json({ error: 'Invalid tenant schema' });
            }

            const payloadResult = webhookPayloadSchema.safeParse(req.body);
            if (!payloadResult.success) {
                return res.status(400).json({
                    error: 'Invalid payload',
                    details: payloadResult.error.issues.map(i => i.message)
                });
            }
            const { text, username, avatar_url, media_url, media_type, phone, email, photos, documents } = payloadResult.data;

            let attachments;
            try {
                attachments = await parseAgentAttachments({ photos, documents, text, clientIp: req.ip || '127.0.0.1' });
            } catch (attachErr) {
                return res.status(attachErr.status || 400).json({ error: attachErr.message });
            }

            if (await totalQueueDepth() >= MAX_QUEUE_SIZE) {
                logger.warn({ queueSize: getCachedDepth() }, 'Queue full — rejecting webhook message');
                return res.status(503).json({ error: 'Server busy, please retry' });
            }

            const effectiveMediaType = media_type || (media_url ? null : attachments.derivedMediaType) || null;
            const senderName = username || phone || email || 'External';
            await enqueueItem({
                msg: {
                    fractalId: fractalIdParam,
                    tenantSchema,
                    body: attachments.body,
                    senderName,
                    avatar_url: avatar_url || null,
                    media_url: media_url || null,
                    media_type: effectiveMediaType,
                    phone: phone || null,
                    email: email || null,
                    hasMedia: !!media_url || attachments.hasMedia
                },
                rawPayload: payloadResult.data,
                channel: 'webhook',
                messageSid: `wh_${Date.now()}_${require('crypto').randomBytes(4).toString('hex')}`,
                queuedAt: Date.now()
            });

            const attachLog = [photos?.length && `${photos.length} photo(s)`, documents?.length && `${documents.length} doc(s)`].filter(Boolean).join(', ');
            logger.info({ sender: senderName, bookId: fractalIdParam, queueDepth: getCachedDepth(), attachments: attachLog || null }, 'Webhook: message queued');
            res.json({ success: true, message: 'Message accepted' });
        } catch (error) {
            logger.error({ err: error }, 'Webhook: error queuing message');
            res.status(500).json({ error: error.message });
        }
    });
    registeredRoutes.push('POST /api/webhook/:fractalId');

    // Shared message-fetch helper used by both GET /api/webhook/:fractalId/messages
    // (legacy fractal_id-in-URL form) and GET /api/agent/messages (token-only form).
    // Assumes caller has already authenticated and validated tenantSchema + book.
    async function fetchAndRespondMessages({ tenantSchema, fractalIdParam, book, req, res }) {
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const afterParam = req.query.after;
        const beforeParam = req.query.before;

        if (afterParam && DISCORD_SNOWFLAKE_RE.test(afterParam)) {
            return res.status(400).json({ error: 'Discord snowflake cursors are no longer supported. Use ISO 8601 timestamps (e.g. 2024-01-01T00:00:00.000Z) via the after or before parameters.' });
        }
        if (beforeParam && DISCORD_SNOWFLAKE_RE.test(beforeParam)) {
            return res.status(400).json({ error: 'Discord snowflake cursors are no longer supported. Use ISO 8601 timestamps (e.g. 2024-01-01T00:00:00.000Z) via the after or before parameters.' });
        }
        if (afterParam && beforeParam) {
            return res.status(400).json({ error: 'Cannot use both after and before cursors' });
        }
        if (afterParam && !ISO8601_STRICT_RE.test(afterParam)) {
            return res.status(400).json({ error: 'Invalid after cursor — must be a strict ISO 8601 timestamp (e.g. 2024-01-01T00:00:00.000Z)' });
        }
        if (beforeParam && !ISO8601_STRICT_RE.test(beforeParam)) {
            return res.status(400).json({ error: 'Invalid before cursor — must be a strict ISO 8601 timestamp (e.g. 2024-01-01T00:00:00.000Z)' });
        }

        let afterTs = null, beforeTs = null;
        if (afterParam) {
            afterTs = new Date(afterParam);
            if (isNaN(afterTs.getTime())) return res.status(400).json({ error: 'Invalid after cursor — date value is out of range' });
        }
        if (beforeParam) {
            beforeTs = new Date(beforeParam);
            if (isNaN(beforeTs.getTime())) return res.status(400).json({ error: 'Invalid before cursor — date value is out of range' });
        }

        // Canonical sort key: sent_at (inpipe origination time) when available,
        // falling back to recorded_at (server insertion time) for older rows.
        const queryParams = [fractalIdParam, limit + 1];
        let whereClause = 'book_fractal_id = $1';
        if (afterTs) {
            queryParams.push(afterTs.toISOString());
            whereClause += ` AND COALESCE(sent_at, recorded_at) > $${queryParams.length}`;
        } else if (beforeTs) {
            queryParams.push(beforeTs.toISOString());
            whereClause += ` AND COALESCE(sent_at, recorded_at) < $${queryParams.length}`;
        }

        const msgRows = await pool.query(
            format(
                `SELECT id, message_fractal_id, sender_name, body, has_attachment,
                        attachment_cid, media_url, recorded_at, sent_at
                 FROM %I.anatta_messages
                 WHERE ${whereClause}
                 ORDER BY COALESCE(sent_at, recorded_at) DESC
                 LIMIT $2`,
                tenantSchema
            ),
            queryParams
        );

        const hasMore = msgRows.rows.length > limit;
        const rows = hasMore ? msgRows.rows.slice(0, limit) : msgRows.rows;

        const PINATA_GATEWAY = 'https://gateway.pinata.cloud/ipfs';
        const messages = rows.map(row => {
            const cid = row.attachment_cid || null;
            // Prefer sent_at (original send time) over recorded_at (server insertion time)
            const effectiveTs = row.sent_at || row.recorded_at;
            return {
                id: row.id,
                message_fractal_id: row.message_fractal_id || null,
                sender: row.sender_name || null,
                text: row.body || '',
                timestamp: effectiveTs instanceof Date
                    ? effectiveTs.toISOString()
                    : new Date(effectiveTs).toISOString(),
                has_media: row.has_attachment || false,
                media_ipfs_cid: cid,
                media_ipfs_gateway_url: cid ? `${PINATA_GATEWAY}/${cid}` : null,
                media_url: row.media_url || null
            };
        });

        const newestTs = messages.length > 0 ? messages[0].timestamp : null;
        const oldestTs = messages.length > 0 ? messages[messages.length - 1].timestamp : null;
        // This read is already authorized for exactly one tenant/book. Never
        // return source URLs, private staging keys, sender identities or tokens.
        const deliveryRows = await pool.query(`SELECT id AS entry_index,status,
            delivery_state->>'disposition' AS disposition,
            delivery_state->>'recoveryDeadline' AS recovery_deadline,
            delivery_state->>'gap'='true' AS has_gap,
            delivery_state->'failure' AS failure,
            CASE delivery_state->'staged'->>'state'
                WHEN 'ready' THEN 'retained'
                WHEN 'deleted' THEN 'expired_or_delivered'
                ELSE 'not_staged' END AS media_recovery,
            delivery_state->'staged'->>'state' AS temporary_media_state
            FROM core.message_queue WHERE delivery_state->'entry'->>'book'=$1
            ORDER BY id DESC LIMIT $2`, [`${tenantSchema}:${fractalIdParam}`, limit]);

        res.json({
            book: book.name,
            book_id: fractalIdParam,
            _meta: {
                source: 'postgresql',
                media_note: 'media_ipfs_cid is verifiable against content_hash in core.message_ledger. media_ipfs_gateway_url is a convenience URL for direct access. media_url is a Discord CDN URL and may expire.'
            },
            messages,
            delivery_status: deliveryRows.rows,
            total: messages.length,
            hasMore,
            cursor: { newest: newestTs, oldest: oldestTs }
        });

        logger.info({ bookId: fractalIdParam, count: messages.length }, 'Agent read: messages fetched from PostgreSQL');
    }

    app.get('/api/webhook/:fractalId/messages', webhookLimiter, async (req, res) => {
        try {
            const fractalIdParam = req.params.fractalId;

            // Auth via core.book_registry — single source of truth, same as GET /api/agent/messages.
            // No tenant silo read; the token hash is the sole credential.
            const authHeader = req.headers.authorization;
            if (!authHeader || !authHeader.startsWith('Bearer ')) {
                return res.status(401).json({ error: 'Authorization required. Use: Authorization: Bearer <agent_token>' });
            }
            const providedToken = authHeader.slice(7).trim();
            if (!providedToken) {
                return res.status(401).json({ error: 'Bearer token must not be empty' });
            }
            const crypto = require('crypto');
            const providedHash = crypto.createHash('sha256').update(providedToken).digest('hex');
            const registryRow = await pool.query(
                `SELECT fractal_id, tenant_schema FROM core.book_registry WHERE agent_token_hash = $1`,
                [providedHash]
            );
            if (registryRow.rows.length === 0) {
                return res.status(401).json({ error: 'Invalid agent token' });
            }
            const { fractal_id: registryFractalId, tenant_schema: tenantSchema } = registryRow.rows[0];
            // Defense in depth: the token must be scoped to THIS specific book.
            if (registryFractalId !== fractalIdParam) {
                return res.status(403).json({ error: 'Token is not authorized for this book' });
            }
            if (!VALID_SCHEMA_PATTERN.test(tenantSchema)) {
                return res.status(400).json({ error: 'Invalid tenant schema' });
            }

            const bookResult = await pool.query(
                format(`SELECT id, name FROM %I.books WHERE fractal_id = $1`, tenantSchema),
                [fractalIdParam]
            );
            if (bookResult.rows.length === 0) {
                return res.status(404).json({ error: 'Book not found' });
            }

            return await fetchAndRespondMessages({ tenantSchema, fractalIdParam, book: bookResult.rows[0], req, res });
        } catch (error) {
            logger.error({ err: error }, 'Webhook read: error fetching messages');
            res.status(500).json({ error: 'Failed to fetch messages' });
        }
    });
    registeredRoutes.push('GET /api/webhook/:fractalId/messages');

    // Token-only read route (Task #206 follow-up): Bearer token is the sole
    // credential. Server resolves fractal_id + tenant_schema from
    // core.book_registry.agent_token_hash. Mirrors POST /api/agent/message
    // for full write/read symmetry — agent holds one token for everything.
    app.get('/api/agent/messages', webhookLimiter, async (req, res) => {
        try {
            const authHeader = req.headers.authorization;
            if (!authHeader || !authHeader.startsWith('Bearer ')) {
                return res.status(401).json({ error: 'Authorization required. Use: Authorization: Bearer <agent_token>' });
            }
            const providedToken = authHeader.slice(7).trim();
            if (!providedToken) {
                return res.status(401).json({ error: 'Bearer token must not be empty' });
            }
            const crypto = require('crypto');
            const providedHash = crypto.createHash('sha256').update(providedToken).digest('hex');

            const registryResult = await pool.query(
                `SELECT br.fractal_id, br.tenant_schema
                 FROM core.book_registry br
                 WHERE br.agent_token_hash = $1`,
                [providedHash]
            );
            if (registryResult.rows.length === 0) {
                return res.status(401).json({ error: 'Invalid agent token' });
            }
            const { fractal_id: fractalIdParam, tenant_schema: tenantSchema } = registryResult.rows[0];
            if (!VALID_SCHEMA_PATTERN.test(tenantSchema)) {
                return res.status(400).json({ error: 'Invalid tenant schema' });
            }

            const bookResult = await pool.query(
                format(`SELECT id, name FROM %I.books WHERE fractal_id = $1`, tenantSchema),
                [fractalIdParam]
            );
            if (bookResult.rows.length === 0) {
                return res.status(404).json({ error: 'Book not found' });
            }

            return await fetchAndRespondMessages({
                tenantSchema, fractalIdParam, book: bookResult.rows[0], req, res
            });
        } catch (error) {
            logger.error({ err: error }, 'Agent read (token-only): error fetching messages');
            res.status(500).json({ error: 'Failed to fetch messages' });
        }
    });
    registeredRoutes.push('GET /api/agent/messages');

    // Token-based write route (Task #206): bot/agent holds one Bearer token —
    // server resolves fractal_id + tenant_schema from core.book_registry using
    // the agent_token_hash column (migration 009). No fractalId in the URL.
    // Identical queue shape to POST /api/webhook/:fractalId.
    app.post('/api/agent/message', webhookLimiter, async (req, res) => {
        try {
            const authHeader = req.headers.authorization;
            if (!authHeader || !authHeader.startsWith('Bearer ')) {
                return res.status(401).json({ error: 'Authorization required. Use: Authorization: Bearer <agent_token>' });
            }
            const providedToken = authHeader.slice(7).trim();
            if (!providedToken) {
                return res.status(401).json({ error: 'Bearer token must not be empty' });
            }
            const crypto = require('crypto');
            const providedHash = crypto.createHash('sha256').update(providedToken).digest('hex');

            // O(1) cross-tenant lookup — no need to scan every tenant schema.
            const registryResult = await pool.query(
                `SELECT fractal_id, tenant_schema FROM core.book_registry WHERE agent_token_hash = $1`,
                [providedHash]
            );
            if (registryResult.rows.length === 0) {
                return res.status(401).json({ error: 'Invalid agent token' });
            }
            const { fractal_id: fractalIdParam, tenant_schema: tenantSchema } = registryResult.rows[0];
            if (!VALID_SCHEMA_PATTERN.test(tenantSchema)) {
                return res.status(400).json({ error: 'Invalid tenant schema' });
            }

            const payloadResult = webhookPayloadSchema.safeParse(req.body);
            if (!payloadResult.success) {
                return res.status(400).json({
                    error: 'Invalid payload',
                    details: payloadResult.error.issues.map(i => i.message)
                });
            }
            const { text, username, avatar_url, media_url, media_type, phone, email, photos, documents } = payloadResult.data;

            let attachments;
            try {
                attachments = await parseAgentAttachments({ photos, documents, text, clientIp: req.ip || '127.0.0.1' });
            } catch (attachErr) {
                return res.status(attachErr.status || 400).json({ error: attachErr.message });
            }

            if (await totalQueueDepth() >= MAX_QUEUE_SIZE) {
                logger.warn({ ip: req.ip }, 'Agent message: queue full');
                return res.status(503).json({ error: 'Server busy, please retry' });
            }

            const effectiveMediaType = media_type || (media_url ? null : attachments.derivedMediaType) || null;
            const senderName = username || phone || email || 'Agent';
            await enqueueItem({
                msg: {
                    fractalId: fractalIdParam,
                    tenantSchema,
                    body: attachments.body,
                    senderName,
                    avatar_url: avatar_url || null,
                    media_url: media_url || null,
                    media_type: effectiveMediaType,
                    phone: phone || null,
                    email: email || null,
                    hasMedia: !!media_url || attachments.hasMedia
                },
                rawPayload: payloadResult.data,
                channel: 'webhook',
                messageSid: `wh_${Date.now()}_${require('crypto').randomBytes(4).toString('hex')}`,
                queuedAt: Date.now()
            });

            const attachLog = [photos?.length && `${photos.length} photo(s)`, documents?.length && `${documents.length} doc(s)`].filter(Boolean).join(', ');
            logger.info({ sender: senderName, bookId: fractalIdParam, queueDepth: getCachedDepth(), attachments: attachLog || null }, 'Agent message: queued via token routing');
            res.json({ success: true, message: 'Message accepted', book_id: fractalIdParam });
        } catch (error) {
            logger.error({ err: error }, 'Agent message: error queuing');
            res.status(500).json({ error: error.message });
        }
    });
    registeredRoutes.push('POST /api/agent/message');

    // ─── SPORE PROTOCOL — multi-book cold-start bootstrap ────────────────────
    // POST /api/agent/bootstrap: agent supplies up to 20 bearer tokens and
    // receives a structured memory export per book (recent messages, tags,
    // stats, metadata) in a single round-trip.  Invalid tokens get an error
    // slot without failing the whole request.
    // Rate: 20 req/min per IP (separate from webhookLimiter so burst traffic
    // on individual-book pipes does not eat into the bootstrap budget).
    const sporeBootstrapLimiter = rateLimit({
        windowMs: 60 * 1000,
        max: 20,
        validate: { xForwardedForHeader: false },
        handler: (req, res) => {
            logger.warn({ ip: req.ip }, 'Spore bootstrap rate limit exceeded');
            res.status(429).json({ error: 'Too many requests — max 20 bootstrap calls/minute.' });
        }
    });

    app.post('/api/agent/bootstrap', sporeBootstrapLimiter, async (req, res) => {
        try {
            const result = await runBootstrap(
                (req.body || {}).books,
                pool,
                { logger }
            );

            if (!result.ok) {
                return res.status(result.status).json({ error: result.error });
            }

            const { bootstrap_at, total_books, books } = result;
            return res.json({ bootstrap_at, total_books, books });
        } catch (err) {
            logger.error({ err }, 'Spore bootstrap: unexpected error');
            return res.status(500).json({ error: 'Internal server error' });
        }
    });
    registeredRoutes.push('POST /api/agent/bootstrap');

    registerGenericInpipe(app, { pool, logger });
    registeredRoutes.push('POST /api/inpipe/generic');

    logger.info('📥 Pipe routes registered: %s', registeredRoutes.join(', '));

    return { endpoints: registeredRoutes.length, stopQueueProcessor: () => {
        for (const stop of stopCleanup) stop();
        return queueProcessor?.stop();
    } };
}

module.exports = { registerPipeRoutes };
