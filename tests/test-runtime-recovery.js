'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatLog } = require('../lib/log-format');
const { HealQueue } = require('../lib/heal-queue');
const { DeliveryCoordinator } = require('../lib/ordered-inpipe');
const { MaintenanceQueue } = require('../lib/maintenance-queue');
const { isTransientDatabaseError } = require('../lib/db-resolver');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('operational logs retain diagnostics without timestamps, secrets or stack walls', () => {
    const output = formatLog({
        msg: 'Claim failed', time: 123, pid: 99, hostname: 'private',
        backoffMs: 1000, attempt: 2, instanceBootId: 'fixture-boot',
        err: { type: 'Error', message: 'Connection terminated due to connection timeout',
            stack: 'SECRET STACK', cause: { message: 'Connection terminated unexpectedly' } },
        payload: { token: 'secret' }, password: 'secret', threadId: 'secret',
        url: 'postgres://secret', code: '55P03'
    });
    assert.match(output, /Claim failed.*code="55P03"/);
    assert.match(output, /backoffMs="1000"/);
    assert.match(output, /reason="timeout"/);
    assert.match(output, /cause="connection_closed"/);
    assert.equal(output.split('\n').length, 2);
    assert.doesNotMatch(output, /secret|SECRET|time=|pid=|hostname=|stack/i);
    assert.equal(formatLog({ msg: 'plain message' }), 'plain message\n');
    assert.equal(formatLog({ msg: 'line\nbreak' }), 'line break\n');
    assert.equal(formatLog({ level: 40, msg: 'Retry scheduled' }), 'WARN Retry scheduled\n');
    assert.equal(formatLog({ level: 50, msg: 'Query failed' }), 'ERROR Query failed\n');
});

function fixture() {
    const heal = new HealQueue();
    const events = [];
    const client = {
        async query(sql) {
            events.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
            return { rows: sql.includes('SELECT id,') ? [{ id: 'fixture' }] : [] };
        },
        release() { events.push('release'); }
    };
    heal.setDependencies({ async connect() { return client; } }, { isReady: () => true });
    heal.healSingleBook = async () => {
        assert.equal(events.at(-1), 'release', 'connection released before external healing');
        events.push('heal');
    };
    return { heal, client, events };
}

test('connection acquisition failure is contained and the next heal cycle recovers', async () => {
    const { heal, client, events } = fixture();
    let attempts = 0;
    heal.pool.connect = async () => {
        if (++attempts === 1) throw new Error('Connection terminated due to connection timeout');
        return client;
    };
    await heal.runCycle();
    assert.equal(heal.running, false);
    await heal.runCycle();
    assert.equal(attempts, 2);
    assert.equal(events.at(-1), 'heal');
    assert.equal(heal.running, false);
});

test('heal cycles do not overlap while acquiring a connection', async () => {
    const { heal, client } = fixture();
    let release;
    let calls = 0;
    heal.pool.connect = () => { calls++; return new Promise(resolve => { release = resolve; }); };
    const first = heal.runCycle();
    await heal.runCycle();
    assert.equal(calls, 1);
    release(client);
    await first;
    assert.equal(heal.running, false);
});

test('scheduled acquisition timeouts stay contained instead of becoming unhandled rejections', async () => {
    const { heal } = fixture();
    let attempted;
    const entered = new Promise(resolve => { attempted = resolve; });
    heal.pool.connect = async () => {
        attempted();
        throw Object.assign(new Error('Connection terminated due to connection timeout'), { code: 'ETIMEDOUT' });
    };
    try {
        heal.start(5);
        await entered;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(heal.running, false);
    } finally { heal.stop(); }
});

test('query failure rolls back and releases; an empty cycle also releases', async () => {
    const { heal, client, events } = fixture();
    const original = client.query;
    client.query = async sql => {
        if (sql.includes('SELECT id,')) throw Object.assign(new Error('SQL fixture'), { code: '42P01' });
        return original(sql);
    };
    await heal.runCycle();
    assert.deepEqual(events.slice(-2), ['ROLLBACK', 'release']);
    assert.equal(heal.running, false);
    client.query = async sql => { events.push(sql.trim()); return { rows: [] }; };
    await heal.runCycle();
    assert.deepEqual(events.slice(-2), ['COMMIT', 'release']);
});

test('busy global claim lock yields without recovery scans and releases its connection', async () => {
    const calls = [];
    const queue = new DeliveryCoordinator({
        async connect() {
            return {
                async query(sql) { calls.push(sql); return { rows: [{ acquired: false }] }; },
                release() { calls.push('release'); }
            };
        }
    });
    queue.recover = queue.escalate = () => { throw new Error('Must not scan behind a busy lock'); };
    assert.equal(await queue.claim(), null);
    assert.match(calls[1], /pg_try_advisory_xact_lock/);
    assert.deepEqual(calls.slice(-2), ['COMMIT', 'release']);
});

test('transaction errors identify connect, begin, work or commit without losing SQL error codes', async () => {
    for (const phase of ['connect', 'begin', 'transaction', 'commit']) {
        const error = Object.assign(new Error('fixture'), { code: '08006' });
        const calls = [];
        const coordinator = new DeliveryCoordinator({
            async connect() {
                if (phase === 'connect') throw error;
                return {
                    async query(sql) {
                        calls.push(sql);
                        if ((phase === 'begin' && sql.startsWith('BEGIN')) ||
                            (phase === 'commit' && sql === 'COMMIT')) throw error;
                    },
                    release() { calls.push('release'); }
                };
            }
        });
        await assert.rejects(coordinator.transaction(async () => {
            if (phase === 'transaction') throw error;
        }), result => result === error && result.code === '08006' && result.dbPhase === phase);
        if (phase === 'connect') assert.equal(calls.length, 0);
        else assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'release']);
    }
});

test('one transient database failure pauses all optional work, then resumes it', async () => {
    const errors = [];
    const queue = new MaintenanceQueue({ cooldownMs: 80, onError: (name, error) => errors.push([name, error.code]) });
    // Keep the test alive while the production scheduler intentionally unrefs timers.
    const keepAlive = setInterval(() => {}, 1000);
    try {
        const first = queue.enqueue('failed-db', async () => {
            throw Object.assign(new Error('connection timeout'), { code: 'ETIMEDOUT' });
        }, { attempts: 1 }).catch(error => error);
        let ranAt = 0;
        const second = queue.enqueue('unrelated-cleanup', async () => { ranAt = Date.now(); });
        await first;
        const failedAt = Date.now();
        await pause(35);
        assert.equal(ranAt, 0, 'other jobs do not rediscover the same outage');
        await second;
        assert.ok(ranAt - failedAt >= 60);
        assert.deepEqual(errors, [['failed-db', 'ETIMEDOUT']]);
    } finally { clearInterval(keepAlive); await queue.stop(); }
});

test('periodic maintenance checks dependencies, coalesces ticks and stops cleanly', async () => {
    const queue = new MaintenanceQueue();
    let ready = false, calls = 0, release;
    const stop = queue.periodic('media-cleanup', async () => {
        calls++;
        await new Promise(resolve => { release = resolve; });
    }, 5, { ready: () => ready });
    try {
        await pause(40);
        assert.equal(calls, 0, 'no work before dependency readiness');
        ready = true;
        for (let i = 0; i < 30 && !release; i++) await pause(5);
        assert.ok(release);
        await pause(40);
        assert.equal(calls, 1, 'slow jobs do not overlap or build duplicate jobs');
        stop();
        release();
        await pause(40);
        assert.equal(calls, 1);
    } finally { release?.(); stop(); await queue.stop(); }
});

test('database cooldown classifies connectivity and contention, not programming errors', () => {
    for (const code of ['ECONNRESET', 'ETIMEDOUT', '08006', '55P03', '57014']) {
        assert.equal(isTransientDatabaseError({ code }), true, code);
    }
    assert.equal(isTransientDatabaseError(new Error('Connection terminated unexpectedly')), true);
    assert.equal(isTransientDatabaseError({ code: '42P01' }), false);
    assert.equal(isTransientDatabaseError(new Error('bad SQL fixture')), false);
});

test('media purge discovers actual buffers once, releases between statements and propagates DB failures', async () => {
    const phi = require('../lib/phi-breathe');
    const previous = phi.pool;
    const queries = [];
    phi.pool = { async query(sql) {
        queries.push(sql);
        return sql.includes('information_schema.tables')
            ? { rows: [{ schema_name: 'tenant_123' }, { schema_name: 'bad;schema' }, { schema_name: 'tenant_456' }] }
            : { rowCount: 3 };
    } };
    try {
        await phi._purgeOldMedia();
        assert.equal(queries.length, 3);
        assert.match(queries[0], /table_name='media_buffer'/);
        for (const sql of queries.slice(1)) {
            assert.match(sql, /created_at < NOW\(\) - INTERVAL '3 days'/);
            assert.doesNotMatch(sql, /RETURNING|bad;schema/);
        }
        phi.pool.query = async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); };
        await assert.rejects(phi._purgeOldMedia(), { code: 'ETIMEDOUT' });
    } finally { phi.pool = previous; }
});

test('dequeue gates readiness, serializes slow claims, shares cooldown and reports recovery', async () => {
    const phi = require('../lib/phi-breathe');
    const { setPool, startQueueProcessor } = require('../lib/packet-queue');
    const priorEnv = process.env.REPLIT_DEPLOYMENT;
    const priorCounter = phi.isCounterReady;
    let botReady = false, counterReady = false, connections = 0;
    const logs = [];
    const pool = { async connect() {
        connections++;
        if (connections === 1) {
            await pause(150);
            throw Object.assign(new Error('connection timeout'), { code: 'ETIMEDOUT' });
        }
        return {
            async query() { return { rows: [{ acquired: false }] }; },
            release() {}
        };
    } };
    const maintenance = new MaintenanceQueue({ pool, cooldownMs: 1000 });
    let worker;
    try {
        process.env.REPLIT_DEPLOYMENT = '1';
        phi.isCounterReady = () => counterReady;
        setPool(pool);
        worker = startQueueProcessor({ pool, maintenance,
            bots: { hermes: { client: { isReady: () => botReady } } },
            logger: Object.fromEntries(['info', 'warn', 'error'].map(level =>
                [level, (fields, message) => logs.push({ level, fields, message })])) });
        await pause(30);
        assert.equal(connections, 0, 'no dequeue before Hermes readiness');
        botReady = true;
        await pause(270);
        assert.equal(connections, 0, 'no dequeue before a valid breath');
        counterReady = true;
        for (let i = 0; i < 60 && !connections; i++) await pause(5);
        assert.equal(connections, 1);
        await pause(120);
        assert.equal(connections, 1, 'one slow claim does not open four connections');
        await pause(80);
        assert.equal(connections, 1, 'workers do not hammer the unavailable DB');
        assert.ok(maintenance.databaseRetryMs > 0);
        const warning = logs.find(log => log.level === 'warn');
        assert.equal(warning.fields.phase, 'connect');
        assert.match(warning.message, /packets retained/);
        assert.equal(logs.filter(log => log.level === 'warn').length, 1);
        assert.equal(logs.filter(log => log.level === 'error').length, 0);
        for (let i = 0; i < 150 && connections === 1; i++) await pause(10);
        assert.ok(connections > 1, 'polling resumes after cooldown without restart or intake');
        assert.ok(logs.some(log => log.message?.includes('database access recovered')));
    } finally {
        await worker?.stop();
        await maintenance.stop();
        setPool(null);
        phi.isCounterReady = priorCounter;
        if (priorEnv === undefined) delete process.env.REPLIT_DEPLOYMENT;
        else process.env.REPLIT_DEPLOYMENT = priorEnv;
    }
});
