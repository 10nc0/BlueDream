'use strict';

// One policy for intake, media preparation and destination recovery. No timer or
// retry engine lives here: the shared coordinator owns the persisted deadlines.
const ATTEMPT_MS = 20_000;
const RECOVERY_MS = 30 * 60_000;
const RETENTION_MS = 24 * 60 * 60_000;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_STAGED_BYTES = 1024 * 1024 * 1024;
const MAX_TENANT_BYTES = 256 * 1024 * 1024;
const MAX_ACTIVE = 4;
const MAX_ATTEMPTS = 8;

function fault(error, stage = 'processing') {
    const status = Number(error?.response?.status);
    const provider = error?.response?.data?.code;
    return {
        stage: /^[a-zA-Z0-9:_-]{1,100}$/.test(stage) ? stage : 'processing',
        code: /^[A-Z0-9_]{1,40}$/.test(error?.code || '') ? error.code : 'PROCESSING_FAILED',
        ...(status >= 100 && status <= 599 ? { httpStatus: status } : {}),
        ...(/^[A-Z0-9_]{1,40}$/.test(String(provider || '')) ? { providerCode: String(provider) } : {})
    };
}

function disposition(row, error, now = Date.now()) {
    const state = row.delivery_state || {};
    const accepted = new Date(row.payload?.acceptance?.at || row.created_at || now).getTime();
    const deadline = state.recoveryDeadline || new Date(accepted + RECOVERY_MS).toISOString();
    const uncertain = hasUncertainPublications(state);
    const exhausted = now >= new Date(deadline).getTime() || (row.retry_count || 0) + 1 >= MAX_ATTEMPTS;
    const permanent = ['INPIPE_MEDIA_EXPIRED', 'INPIPE_MEDIA_CORRUPT', 'INPIPE_MEDIA_TYPE',
        'INPIPE_MEDIA_SIZE','INPIPE_MEDIA_TENANT','INPIPE_ROUTE_INVALID'].includes(error.code);
    return {
        gap: true,
        disposition: uncertain ? 'unconfirmed' : exhausted || permanent ? 'unrecoverable' : 'delayed',
        recoveryDeadline: deadline,
        escalated: exhausted || permanent || uncertain,
        retryAt: new Date(now + Math.max(
            Math.min(5000 * 2 ** (row.retry_count || 0), 300_000),
            Number(error.retryAfterMs) || 0
        )).toISOString(),
        failure: fault(error, error.deliveryStage || state.phase)
    };
}

function hasUncertainPublications(state) {
    return Object.entries(state.deliveries || {}).some(([stage,d]) =>
        !stage.startsWith('staging:') && d.state === 'started');
}

function entryLabel(row) {
    const entry = row?.delivery_state?.entry;
    if (!entry || entry.kind === 'notice') return '';
    return `${row.delivery_state.gap ? 'Late arrival — original entry' : 'Entry'} #${entry.index}`;
}

module.exports = {
    ATTEMPT_MS, RECOVERY_MS, RETENTION_MS, MAX_MEDIA_BYTES, MAX_STAGED_BYTES,
    MAX_TENANT_BYTES, MAX_ACTIVE, MAX_ATTEMPTS, fault, disposition, entryLabel, hasUncertainPublications
};
