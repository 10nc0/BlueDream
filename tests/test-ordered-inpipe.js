'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { OrderedInpipe } = require('../lib/ordered-inpipe');
const { assertCanonicalLedger, reconcileUncertainPublications } = require('../lib/packet-queue');
const { routeUserOutput } = require('../lib/outpipes/router');
const { TwilioChannel } = require('../lib/channels/twilio');

test('ordered subscribers await publication and reuse checkpoints instead of outbox replay', async () => {
    const original = axios.post;
    const queue = new OrderedInpipe({ query() { throw new Error('Independent outbox must not be used'); } });
    queue.checkpoint = async (row, value) => { row.delivery_state = structuredClone(value); };
    const row = { id: 1, delivery_state: {} };
    const sent = [];
    axios.post = async (url, body) => { sent.push(body.content); return { data: { id: 'fixture' } }; };
    const book = { fractal_id: 'fixture', outpipes_user: [{ type: 'discord', url: 'https://discord.invalid/fixture' }] };
    const send = () => routeUserOutput({ text: '#A' }, {}, book, { pool: queue.pool, tenantSchema: 'fixture' });
    try {
        await queue.run(row, send);
        await queue.run(structuredClone(row), send);
        assert.deepEqual(sent, ['#A']);
        assert.equal(row.delivery_state.deliveries['outpipe:0:chunk:0'].state, 'done');
    } finally { axios.post = original; }
});

test('a confirmed mirror receipt preserves intake and outpipe breath stamps', async () => {
    const original = axios.post;
    let sequence = 0;
    const queue = new OrderedInpipe({}, {
        breathSnapshot: () => ({
            kind: 'outpipe', instanceBootId: 'mirror-boot', sequence: ++sequence,
            eventAtLocal: `2026-12-02T00:00:0${sequence}.000Z`, breathCount: 40 + sequence
        })
    });
    queue.checkpoint = async (row, value) => { row.delivery_state = structuredClone(value); };
    const row = {
        id: 9, payload: { acceptance: { inpipe: { breathCount: 31 } } },
        delivery_state: {}
    };
    axios.post = async () => ({ data: { id: 'mirror-receipt' } });
    const book = { outpipes_user: [{ type: 'discord', url: 'https://discord.invalid/fixture' }] };
    try {
        await queue.run(row, () => routeUserOutput({ text: 'indexed packet' }, {}, book));
        const delivery = row.delivery_state.deliveries['outpipe:0:chunk:0'];
        assert.equal(delivery.state, 'done');
        assert.equal(delivery.outpipe.attempt.breathCount, 41);
        assert.equal(delivery.outpipe.confirmed.breathCount, 42);
        assert.equal(delivery.outpipe.inpipeToAttemptBreathDelta, 10);
        assert.equal(delivery.receipt.data.id, 'mirror-receipt');
    } finally { axios.post = original; }
});

test('partial multi-chunk subscriber publication holds when the last chunk has an unknown outcome', async () => {
    const original = axios.post;
    const queue = new OrderedInpipe({});
    queue.checkpoint = async (row, value) => { row.delivery_state = structuredClone(value); };
    const row = { id: 2, delivery_state: {} };
    let calls = 0;
    axios.post = async () => {
        calls++;
        if (calls === 2) throw new Error('fixture network loss');
        return { data: { id: 'first-chunk' } };
    };
    const send = () => routeUserOutput({ text: 'a'.repeat(2500) }, {},
        { outpipes_user: [{ type: 'discord', url: 'https://discord.invalid/fixture' }] });
    try {
        await assert.rejects(queue.run(row, send), /fixture network loss/);
        assert.equal(row.delivery_state.deliveries['outpipe:0:chunk:0'].state, 'done');
        assert.equal(row.delivery_state.deliveries['outpipe:0:chunk:1'].state, 'started');
        await assert.rejects(queue.run(row, send), /unknown/);
        assert.equal(calls, 2, 'the already delivered first chunk must not be replayed');
    } finally { axios.post = original; }
});

test('a publication error swallowed by a handler still fails the queue lifecycle', async () => {
    const queue = new OrderedInpipe({});
    queue.checkpoint = async (row, value) => { row.delivery_state = value; };
    await assert.rejects(queue.run({ id: 3, delivery_state: {} }, async () => {
        const { orderedDelivery } = require('../lib/ordered-inpipe');
        try { await orderedDelivery('ledger', async () => { throw new Error('fixture network loss'); }); }
        catch { /* legacy handlers must not turn this into success */ }
    }), /fixture network loss/);
});

test('WhatsApp replies are disabled without constructing a sending client', async () => {
    const channel = new TwilioChannel({ logger: {} });
    channel.twilioHelper = { getTwilioClient() { throw new Error('Sending is not permitted'); } };
    assert.equal(await channel.sendReply('fixture', 'ignored'), false);
});

test('configured Discord subscriber retries a rate-limited mixed burst without holding later groups', async () => {
    const original = axios.post;
    const { deliveryContext } = require('../lib/ordered-inpipe');
    const queue = new OrderedInpipe({});
    queue.checkpoint = async (row, value) => { row.delivery_state = structuredClone(value); };
    const sequence = ['#A', 'photo A1', 'photo A2', 'video A', '#B', 'photo B'];
    const delivered = [];
    const book = { outpipes_user: [{ type: 'discord', url: 'https://discord.invalid/fixture' }] };
    let attempts = 0, rejectedAt, retryAt;
    axios.post = async () => {
        attempts++;
        if (attempts === 3) {
            rejectedAt = performance.now();
            throw { response: { status: 429, data: { retry_after: 0.01 } } };
        }
        if (attempts === 4) retryAt = performance.now();
        delivered.push(deliveryContext.getStore().row.fixtureText);
        return { data: { id: `accepted-${attempts}` } };
    };
    try {
        for (let i = 0; i < sequence.length; i++) {
            const row = { id: 10 + i, delivery_state: {}, fixtureText: sequence[i] };
            const options = sequence[i].startsWith('#') ? {} :
                { mediaBuffer: Buffer.from('fixture'), mediaContentType: i === 3 ? 'video/mp4' : 'image/png' };
            await queue.run(row, () => routeUserOutput({ text: sequence[i] }, options, book));
            assert.ok(Object.values(row.delivery_state.deliveries).every(value => value.state === 'done'));
        }
        assert.deepEqual(delivered, sequence);
        assert.equal(attempts, 7);
        assert.ok(retryAt - rejectedAt >= 8, 'honor the server delay before retrying the rejected chunk');
    } finally { axios.post = original; }
});

test('a later chunk rate limit retries that chunk only, not accepted earlier chunks', async () => {
    const original = axios.post;
    const queue = new OrderedInpipe({});
    queue.checkpoint = async (row, value) => { row.delivery_state = structuredClone(value); };
    let attempts = 0;
    const accepted = [];
    axios.post = async (url, payload) => {
        attempts++;
        if (attempts === 2) throw { response: { status: 429, data: { retry_after: 0 } } };
        accepted.push(payload.content);
        return { data: { id: `accepted-${attempts}` } };
    };
    const row = { id: 30, delivery_state: {} };
    try {
        await queue.run(row, () => routeUserOutput({ text: 'a'.repeat(2500) }, {},
            { outpipes_user: [{ type: 'discord', url: 'https://discord.invalid/fixture' }] }));
        assert.equal(attempts, 3);
        assert.deepEqual(accepted.map(text => text.length), [2000, 500]);
    } finally { axios.post = original; }
});

test('long rate-limit waits release the lease for a safe durable retry at the server deadline', async () => {
    const original = axios.post;
    let retryParams;
    const queue = new OrderedInpipe({ async query(sql, params) { retryParams = params; return { rows: [{ status: 'pending' }] }; } });
    queue.checkpoint = async (row, value) => { row.delivery_state = structuredClone(value); };
    axios.post = async () => { throw Object.assign(new Error('fixture rate limit'), { response: { status: 429, data: { retry_after: 90 } } }); };
    const row = { id: 40, retry_count: 0, delivery_state: {} };
    let error;
    try {
        try {
            await queue.run(row, () => routeUserOutput({ text: 'defer safely' }, {},
                { outpipes_user: [{ type: 'discord', url: 'https://discord.invalid/fixture' }] }));
        } catch (caught) { error = caught; }
        assert.equal(error.retryAfterMs, 90000);
        assert.equal(Object.values(row.delivery_state.deliveries).some(stage => stage.state === 'started'), false);
        assert.equal(await queue.retry(row, error), 'pending');
        assert.equal(retryParams[2], false, 'definite rejection must not become an uncertain-send hold');
        assert.equal(retryParams[5], 90000);
    } finally { axios.post = original; }
});

test('uncertain ledger sends schedule fenced reconciliation without consuming send retries', async () => {
    let query;
    const queue = new OrderedInpipe({ async query(sql, params) {
        query = { sql, params };
        return { rows: [{ status: params[2] }] };
    } });
    const acceptedAt = new Date().toISOString();
    const row = {
        id: 51, status: 'processing', lease_token: 'lease', retry_count: 2,
        payload: { acceptance: { id: 'acceptance-51', at: acceptedAt } },
        delivery_state: { flow: 2, phase: 'deliver', entry: { index: 51 }, deliveries: {
            'thread:400000000000000001': { state: 'started', attempt: {
                startedAt: new Date(Date.now() - 2000).toISOString(), timeoutMs: 60_000,
                graceMs: 15_000, reconcile: {
                    kind: 'thread', threadId: '400000000000000001',
                    expectedPublisherId: '100000000000000001',
                    marker: 'Entry #51', reference: 'acceptance-51'
                }
            } }
        } }
    };
    const status = await queue.defer(row, Object.assign(Error('lost response'), {
        code: 'ECONNRESET', deliveryStage: 'thread:400000000000000001'
    }));
    assert.equal(status, 'pending');
    assert.equal(query.params[2], 'pending');
    assert.equal(query.params[6], true);
    assert.equal(row.delivery_state.phase, 'reconcile');
    assert.equal(row.delivery_state.disposition, 'unconfirmed');
    assert.equal(row.delivery_state.gap, true);
    assert.equal(new Date(query.params[3]).getTime() - Date.now() >= 70_000, true,
        'reconciliation waits for the configured transport timeout plus grace');
    assert.match(query.sql, /retry_count=retry_count\+CASE WHEN \$7 THEN 0 ELSE 1 END/);
});

test('legacy ambiguous sends without exact Thoth identity stay held, not auto-replayed', async () => {
    let query;
    const queue = new OrderedInpipe({ async query(sql, params) {
        query = { sql, params };
        return { rows: [{ status: params[2] }] };
    } });
    const row = {
        id: 52, status: 'processing', lease_token: 'lease', retry_count: 0,
        payload: { acceptance: { id: 'acceptance-52', at: new Date().toISOString() } },
        delivery_state: { flow: 2, deliveries: { legacy: { state: 'started' } } }
    };
    const status = await queue.defer(row, Object.assign(Error('legacy unknown'), {
        code: 'INPIPE_HELD'
    }));
    assert.equal(status, 'failed');
    assert.equal(query.params[2], 'failed');
    assert.equal(query.params[6], false);
});

test('subscriber fan-out gate requires every canonical ledger chunk receipt', async () => {
    const context = {
        errors: [],
        row: { delivery_state: { deliveries: {
            'webhook-ledger:chunk:0': { state: 'done' },
            'webhook-ledger:chunk:1': { state: 'started' }
        } } },
        coordinator: { async checkpoint(row, state) { row.delivery_state = structuredClone(state); } }
    };
    await assert.rejects(assertCanonicalLedger(context, 'webhook-ledger:chunk:'), {
        code: 'INPIPE_LEDGER_UNCONFIRMED'
    });
    context.row.delivery_state.deliveries['webhook-ledger:chunk:1'] = { state: 'done' };
    await assertCanonicalLedger(context, 'webhook-ledger:chunk:');
    assert.ok(context.row.delivery_state.ledger_confirmed_at);
});

test('Thoth-confirmed canonical entry restores its receipt and opens subscriber fan-out', async () => {
    const queue = new OrderedInpipe({});
    queue.checkpoint = async (row, value) => { row.delivery_state = structuredClone(value); };
    const row = {
        id: 53, delivery_state: { flow: 2, phase: 'reconcile', gap: true, deliveries: {
            'thread:400000000000000001': { state: 'started', attempt: {
                startedAt: new Date(Date.now() - 120_000).toISOString(),
                timeoutMs: 60_000, graceMs: 15_000,
                reconcile: { kind: 'thread', threadId: '400000000000000001',
                    expectedPublisherId: '100000000000000001', marker: 'Entry #53', reference: 'acceptance-53' }
            } }
        } }
    };
    const context = queue.context(row);
    let reads = 0;
    const deps = { bots: { thoth: { reconcileMessages: async target => {
        reads++;
        assert.equal(target.marker, 'Entry #53');
        assert.equal(target.reference, 'acceptance-53');
        return { state: 'found', receipt: {
            id: '200000000000000001',
            attachment: { id: '300000000000000001', filename: 'video.mp4', size: 123, content_type: 'video/mp4' }
        } };
    } } } };
    await reconcileUncertainPublications(queue, row, deps, context);
    assert.equal(reads, 0, 'Thoth must not read while the previous transport may still publish');
    assert.equal(context.errors[0].code, 'INPIPE_ATTEMPT_UNSETTLED');
    context.errors.length = 0;
    row.delivery_state.deliveries['thread:400000000000000001'].attempt.transportSettledAt =
        new Date(Date.now() - 50_000).toISOString();
    await queue.checkpoint(row, row.delivery_state);
    await reconcileUncertainPublications(queue, row, deps, context);
    assert.equal(row.delivery_state.phase, 'deliver');
    const receipt = row.delivery_state.deliveries['thread:400000000000000001'];
    assert.equal(receipt.state, 'done');
    assert.equal(receipt.receipt.data.id, '200000000000000001');
    assert.equal(receipt.receipt.data.attachments[0].id, '300000000000000001');
    assert.equal(context.errors.length, 0);
    assert.equal(reads, 1);
});
