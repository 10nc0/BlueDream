'use strict';

const BASE_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

function safeCode(error) {
    const code = String(error?.code || '');
    return /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
}

function isPermanentLoginFailure(error) {
    const code = safeCode(error).toUpperCase();
    return ['4004', '401', '4014', '403', 'TOKENINVALID', 'TOKEN_INVALID',
        'DISALLOWEDINTENTS', 'DISALLOWED_INTENTS', 'UNAUTHORIZED'].includes(code) ||
        error?.status === 401 || error?.status === 403;
}

function createOptionalBotStarter({
    logger, isStopping, isReady, wireBot, onStarting, onReady, onUnavailable,
    setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, random = Math.random
}) {
    const timers = new Map();
    const inFlight = new Map();
    const failures = new Map();

    function scheduleRetry(name, bot, error) {
        if (isStopping() || isPermanentLoginFailure(error)) return;
        const attempt = (failures.get(name) || 0) + 1;
        failures.set(name, attempt);
        const base = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * (2 ** Math.min(attempt - 1, 6)));
        const delay = base + Math.floor(random() * Math.min(5000, Math.floor(base / 5)));
        const timer = setTimeoutFn(() => {
            timers.delete(name);
            startOne(name, bot);
        }, delay);
        timer?.unref?.();
        timers.set(name, timer);
        logger.warn({ err: error, service: name, code: safeCode(error), retryInMs: delay },
            'Optional startup service unavailable; retry scheduled');
    }

    function startOne(name, bot) {
        if (isStopping() || inFlight.has(name)) return;
        const pending = timers.get(name);
        if (pending) clearTimeoutFn(pending);
        timers.delete(name);
        onStarting(name);

        const operation = (async () => {
            const initializing = bot.initialize();
            wireBot(name, bot);
            await initializing;
        })();
        inFlight.set(name, operation);
        operation.then(async () => {
            if (isStopping()) {
                await bot.shutdown?.();
                return;
            }
            if (!isReady(bot)) {
                onUnavailable(name);
                return; // Missing credentials are a configuration issue, not a retry.
            }
            failures.delete(name);
            onReady(name);
        }).catch(error => {
            onUnavailable(name, error);
            scheduleRetry(name, bot, error);
        }).finally(() => {
            if (inFlight.get(name) === operation) inFlight.delete(name);
        });
    }

    return {
        startAll(entries) {
            for (const [name, bot] of entries) startOne(name, bot);
        },
        stop() {
            for (const timer of timers.values()) clearTimeoutFn(timer);
            timers.clear();
        }
    };
}

module.exports = { createOptionalBotStarter, isPermanentLoginFailure };
