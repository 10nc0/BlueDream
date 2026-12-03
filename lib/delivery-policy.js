'use strict';

// One policy for intake, media preparation and destination recovery. No timer or
// retry engine lives here: the shared coordinator owns the persisted deadlines.
// A hard cap for a multi-destination pass; individual operations use smaller
// persisted stage budgets so one slow upload cannot consume every destination.
const ATTEMPT_MS = 5 * 60_000;
const PREPARATION_MS = 30_000;
const BINARY_UPLOAD_MS = 60_000;
const TEXT_PUBLICATION_MS = 10_000;
const RECONCILE_MS = 15_000;
const RECONCILE_GRACE_MS = 15_000;
const ABORT_SETTLE_MS = 5_000;
const RECOVERY_MS = 30 * 60_000;
const RETENTION_MS = 24 * 60 * 60_000;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_STAGED_BYTES = 1024 * 1024 * 1024;
const MAX_TENANT_BYTES = 256 * 1024 * 1024;
const MAX_ACTIVE = 4;
const MAX_ATTEMPTS = 8;

// A short, printable reason from the remote service (e.g. Discord's
// "50035 Invalid Form Body: files[0] …"), so a rejection explains itself.
// Bodies are provider error text only; URLs are dropped in case one echoes a link.
function providerDetail(error) {
    const data = error?.response?.data;
    if (data == null) return null;
    let text;
    if (Buffer.isBuffer(data)) text = data.toString('utf8');
    else if (typeof data === 'string') text = data;
    else if (typeof data === 'object') {
        const paths = [];
        const walk = (node, path) => {
            if (!node || typeof node !== 'object' || paths.length >= 3) return;
            if (Array.isArray(node._errors)) node._errors.forEach(e => paths.push(`${path}: ${e.code || e.message}`));
            for (const [key, value] of Object.entries(node)) if (key !== '_errors') walk(value, path ? `${path}.${key}` : key);
        };
        walk(data.errors, '');
        text = [data.code, data.message, ...paths].filter(v => v != null && v !== '').join(' ');
    } else return null;
    text = text.replace(/<[^>]*>/g, ' ').replace(/https?:\/\/\S+/g, '[url]').replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, 200) : null;
}

function fault(error, stage = 'processing') {
    const status = Number(error?.response?.status);
    const provider = error?.response?.data?.code;
    const detail = providerDetail(error);
    return {
        stage: /^[a-zA-Z0-9:_-]{1,100}$/.test(stage) ? stage : 'processing',
        code: /^[A-Z0-9_]{1,40}$/.test(error?.code || '') ? error.code : 'PROCESSING_FAILED',
        ...(status >= 100 && status <= 599 ? { httpStatus: status } : {}),
        ...(/^[A-Z0-9_]{1,40}$/.test(String(provider || '')) ? { providerCode: String(provider) } : {}),
        ...(detail ? { providerDetail: detail } : {})
    };
}

function disposition(row, error, now = Date.now()) {
    const state = row.delivery_state || {};
    const accepted = new Date(row.payload?.acceptance?.at || row.created_at || now).getTime();
    const deadline = state.recoveryDeadline || new Date(accepted + RECOVERY_MS).toISOString();
    const uncertain = hasUncertainPublications(state);
    const exhausted = now >= new Date(deadline).getTime() ||
        (!uncertain && (row.retry_count || 0) + 1 >= MAX_ATTEMPTS);
    const permanent = ['INPIPE_MEDIA_EXPIRED', 'INPIPE_MEDIA_CORRUPT', 'INPIPE_MEDIA_TYPE',
        'INPIPE_MEDIA_SIZE','INPIPE_MEDIA_TENANT','INPIPE_ROUTE_INVALID'].includes(error.code);
    return {
        gap: true,
        // A confirmed ledger entry is delivered; mirror follow-up is per mirror.
        disposition: state.mirrorFollowUp ? 'mirror_pending'
            : hasLedgerUncertainty(state) ? 'unconfirmed'
            : exhausted || permanent ? 'unrecoverable' : 'delayed',
        recoveryDeadline: deadline,
        escalated: exhausted || permanent,
        retryAt: new Date(now + Math.max(
            Math.min(5000 * 2 ** (row.retry_count || 0), 300_000),
            Number(error.retryAfterMs) || 0
        )).toISOString(),
        failure: fault(error, error.deliveryStage || state.phase)
    };
}

// Mirrors (subscriber outpipes) fan out only after the canonical ledger is
// confirmed. Their uncertainty is tracked per mirror, never per entry.
const isMirrorStage = stage => /^outpipe:\d+(?::|$)/.test(String(stage || ''));
const isMirrorFailure = error => error?.deliveryStage === 'subscribers' ||
    isMirrorStage(error?.deliveryStage) || isMirrorStage(error?.reconcileStage);

function startedPublications(state) {
    return Object.entries(state.deliveries || {}).filter(([stage, d]) =>
        !stage.startsWith('staging:') && d.state === 'started');
}

function hasUncertainPublications(state) {
    return startedPublications(state).length > 0;
}

function hasLedgerUncertainty(state) {
    return startedPublications(state).some(([stage]) =>
        !(state.ledger_confirmed_at && isMirrorStage(stage)));
}

// Mirror outcomes that need no further work. `final` is used when the recovery
// window ends: an unread mirror is simply recorded as sent, never resent.
function settleMirrors(state, { final = false } = {}) {
    if (!state.ledger_confirmed_at) return state.deliveries;
    return Object.fromEntries(Object.entries(state.deliveries || {}).map(([stage, value]) =>
        isMirrorStage(stage) && value.state === 'started' && (final || !value.attempt?.reconcile)
            ? [stage, { ...value, state: 'sent' }]
            : [stage, value]));
}

// One read-back target shape for every Discord publisher. `destination` is a
// thread, a channel, or a mirror webhook resolved to its channel at read time
// (the webhook URL is a credential and is never copied into the attempt).
function reconcileTarget(destination, { publisherId, marker, reference, media = null }) {
    if (!destination || !/^\d{6,25}$/.test(String(publisherId || '')) || !marker || !reference) return null;
    const { createHash } = require('node:crypto');
    const items = media ? (Array.isArray(media) ? media : [media]) : [];
    return {
        ...destination, expectedPublisherId: String(publisherId),
        marker: String(marker), reference: String(reference),
        ...(items.length ? { attachment: items.map(item => ({
            filename: String(item.filename || 'attachment.bin').split(/[\\/]/).pop(),
            bytes: item.buffer?.length || null,
            contentType: item.contentType || null,
            sha256: Buffer.isBuffer(item.buffer) ? createHash('sha256').update(item.buffer).digest('hex') : null
        })) } : {})
    };
}

// Lateness is decided by the canonical ledger. Once it is confirmed, a mirror
// follow-up must not relabel the entry (or its read-back marker) as late.
function isLate(state = {}) {
    return state.ledger_confirmed_at && state.ledger_late !== undefined ? !!state.ledger_late : !!state.gap;
}
const deliveredDisposition = state => isLate(state) ? 'delivered_late' : 'delivered';

// Visible entry number: book-local once numbered. Rows accepted before tenant
// numbering keep their original index so their label never changes mid-flight.
const entryNumber = entry => entry?.number ?? entry?.index;

function entryLabel(row) {
    const entry = row?.delivery_state?.entry;
    if (!entry || entry.kind === 'notice') return '';
    return `${isLate(row.delivery_state) ? 'Late arrival — original entry' : 'Entry'} #${entryNumber(entry)}`;
}

function stageTimeout(stage) {
    if (stage === 'prepare') return PREPARATION_MS;
    if (stage === 'ledger') return BINARY_UPLOAD_MS;
    if (stage === 'archive') return TEXT_PUBLICATION_MS;
    if (stage === 'subscribers') return 0;
    if (String(stage).startsWith('outpipe:')) return BINARY_UPLOAD_MS;
    return 0;
}

module.exports = {
    ATTEMPT_MS, PREPARATION_MS, BINARY_UPLOAD_MS, TEXT_PUBLICATION_MS,
    RECONCILE_MS, RECONCILE_GRACE_MS, ABORT_SETTLE_MS, RECOVERY_MS, RETENTION_MS,
    MAX_MEDIA_BYTES, MAX_STAGED_BYTES, MAX_TENANT_BYTES, MAX_ACTIVE,
    MAX_ATTEMPTS, fault, providerDetail, disposition, entryLabel, entryNumber, stageTimeout, hasUncertainPublications,
    hasLedgerUncertainty, startedPublications, deliveredDisposition, isMirrorStage, isMirrorFailure, settleMirrors, reconcileTarget
};
