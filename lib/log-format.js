'use strict';

// Deliberately do not print arbitrary objects, provider payloads, SQL, URLs,
// credentials, or error stacks. Keep the useful operational fields on one line.
const FIELDS = new Set([
    'code', 'errorCode', 'errorName', 'errorType', 'reason', 'cause', 'sqlState',
    'backoffMs', 'retryMs', 'attempt', 'attempts',
    'count', 'pending', 'total', 'idle', 'waiting', 'max', 'usage', 'elapsedMs',
    'phase', 'status', 'runtime', 'instanceBootId', 'workers', 'cycleSeconds',
    'batch', 'leaseSec', 'queueId', 'httpStatus', 'providerCode', 'service', 'retryInMs'
]);
const scalar = value => typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string' && /^[\w .:-]{1,120}$/.test(value) ? value : null;

function errorDetails(error) {
    if (!error || typeof error !== 'object') return {};
    const details = {};
    const code = scalar(error.code);
    if (code) details.errorCode = code;
    const message = String(error.message || '');
    if (/timeout|timed out/i.test(message)) details.reason = 'timeout';
    else if (/connection.*(?:terminated|closed)|socket hang up/i.test(message))
        details.reason = 'connection_closed';
    else if (/deadlock/i.test(message)) details.reason = 'deadlock';
    else if (/lock/i.test(message)) details.reason = 'lock_error';
    if (error.cause && error.cause !== error) {
        const cause = errorDetails({ code: error.cause.code, message: error.cause.message });
        if (cause.errorCode || cause.reason) details.cause = cause.errorCode || cause.reason;
    }
    if (!Object.keys(details).length) details.errorType = scalar(error.type || error.name) || 'Error';
    return details;
}

function formatLog(record) {
    const fields = Object.entries(record).filter(([key]) => FIELDS.has(key))
        .map(([key, value]) => [key, scalar(value)]).filter(([, value]) => value !== null);
    for (const [key, value] of Object.entries(errorDetails(record.err || record.error))) {
        if (!fields.some(([existing]) => existing === key)) fields.push([key, value]);
    }
    const suffix = fields.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' ');
    const severity = record.level >= 60 ? 'FATAL ' : record.level >= 50 ? 'ERROR ' : record.level >= 40 ? 'WARN ' : '';
    // Replit supplies timestamps. Escaping embedded newlines keeps one event on
    // one physical line without emitting a wall of stack-trace fragments.
    return `${severity}${String(record.msg || '').replace(/[\r\n]+/g, ' ')}${suffix ? ` | ${suffix}` : ''}\n`;
}

module.exports = { formatLog, errorDetails };
