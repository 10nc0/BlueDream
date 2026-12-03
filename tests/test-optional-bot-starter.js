'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOptionalBotStarter } = require('../lib/optional-bot-starter');

function harness({ random = () => 0, stopping = () => false } = {}) {
    const timers = [];
    const logs = [];
    const events = [];
    const starter = createOptionalBotStarter({
        logger: { warn: (...args) => logs.push(args) },
        isStopping: stopping,
        isReady: bot => bot.ready === true,
        wireBot: name => events.push(`wire:${name}`),
        onStarting: name => events.push(`starting:${name}`),
        onReady: name => events.push(`ready:${name}`),
        onUnavailable: name => events.push(`unavailable:${name}`),
        setTimeoutFn: (callback, delay) => {
            const timer = { callback, delay, cleared: false, unref() {} };
            timers.push(timer);
            return timer;
        },
        clearTimeoutFn: timer => { timer.cleared = true; },
        random
    });
    return { starter, timers, logs, events };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

async function runTimer(timer) {
    assert.equal(timer.cleared, false);
    timer.callback();
    await flush();
    await flush();
}

test('retries a transient Discord login failure and clears retry state on readiness', async () => {
    const h = harness();
    let calls = 0;
    const bot = {
        ready: false,
        async initialize() {
            calls++;
            if (calls === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
            this.ready = true;
        }
    };
    h.starter.startAll([['hermes', bot]]);
    await flush();
    await flush();
    assert.equal(calls, 1);
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].delay, 1000);
    await runTimer(h.timers[0]);
    assert.equal(calls, 2);
    assert.ok(h.events.includes('ready:hermes'));
    assert.equal(h.timers.length, 1, 'only the original retry timer was scheduled');
});

test('backs off to a bounded retry interval instead of retrying in a tight loop', async () => {
    const h = harness();
    const bot = { async initialize() { throw Object.assign(new Error('temporary'), { code: 'ECONNRESET' }); } };
    h.starter.startAll([['thoth', bot]]);
    await flush();
    await flush();
    const delays = [];
    for (let i = 0; i < 8; i++) {
        const timer = h.timers.at(-1);
        delays.push(timer.delay);
        await runTimer(timer);
    }
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
});

test('does not retry permanent authentication failures or missing credentials', async () => {
    const invalid = harness();
    const bot = { async initialize() { throw Object.assign(new Error('invalid'), { code: 'TokenInvalid' }); } };
    invalid.starter.startAll([['hermes', bot]]);
    await flush();
    await flush();
    assert.equal(invalid.timers.length, 0);

    const missing = harness();
    missing.starter.startAll([['thoth', { async initialize() {} }]]);
    await flush();
    await flush();
    assert.equal(missing.timers.length, 0);
    assert.ok(missing.events.includes('unavailable:thoth'));
});

test('shutdown cancels pending retries', async () => {
    const h = harness();
    let calls = 0;
    const bot = { async initialize() { calls++; throw Object.assign(new Error('offline'), { code: 'ECONNRESET' }); } };
    h.starter.startAll([['idris', bot]]);
    await flush();
    await flush();
    assert.equal(h.timers.length, 1);
    h.starter.stop();
    assert.equal(h.timers[0].cleared, true);
    assert.equal(calls, 1);
});
