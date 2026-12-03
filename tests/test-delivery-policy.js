'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OrderedInpipe, deliveryContext } = require('../lib/ordered-inpipe');
const {
    disposition, ATTEMPT_MS, PREPARATION_MS, BINARY_UPLOAD_MS, TEXT_PUBLICATION_MS,
    RECONCILE_GRACE_MS, stageTimeout, RECOVERY_MS, RETENTION_MS
} = require('../lib/delivery-policy');

test('foreground timeout aborts the transport and fences late publications', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const queue = new OrderedInpipe({});
    queue.checkpoint = async (row, value) => { row.delivery_state = value; };
    let context, complete;
    const row = { id: 1, payload: {}, delivery_state: { flow: 2 } };
    const running = queue.run(row, async () => {
        context = deliveryContext.getStore();
        await new Promise(resolve => { complete = resolve; });
        await context.deliver('late', async () => { throw Error('must never send'); });
    });
    const checked = assert.rejects(running, { code: 'INPIPE_ATTEMPT_TIMEOUT' });
    t.mock.timers.tick(ATTEMPT_MS);
    await checked;
    assert.equal(context.signal.aborted, true);
    complete();
    await Promise.resolve();
    assert.equal(row.delivery_state.deliveries, undefined);
});

test('a late remote receipt cannot mutate a packet after its lease deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const queue = new OrderedInpipe({});
    queue.checkpoint = async (row, value) => { row.delivery_state = value; };
    let context, finishSend;
    const row = { id: 2, payload: {}, delivery_state: { flow: 2 } };
    const running = queue.run(row, async () => {
        context = deliveryContext.getStore();
        return context.deliver('publication', () => new Promise(resolve => { finishSend = resolve; }),
            { requireReceipt: true });
    });
    await new Promise(resolve => setImmediate(resolve));
    const checked = assert.rejects(running, { code: 'INPIPE_ATTEMPT_TIMEOUT' });
    t.mock.timers.tick(ATTEMPT_MS);
    await checked;
    finishSend({ data: { id: 'late-remote-receipt' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(row.delivery_state.deliveries.publication.state, 'started');
    assert.equal(context.lost, true);
});

test('the recovery deadline is acceptance-based and never resets on retry', () => {
    const now = Date.now(), accepted = now-1000;
    const row = { payload: { acceptance: { at: new Date(accepted).toISOString() } },
        delivery_state: {}, retry_count: 0 };
    const first = disposition(row, {}, now);
    row.delivery_state = first; row.retry_count = 3;
    const next = disposition(row, {}, now+15000);
    assert.equal(first.recoveryDeadline, next.recoveryDeadline);
    assert.equal(new Date(first.recoveryDeadline).getTime(), accepted+RECOVERY_MS);
    assert.ok(RETENTION_MS > RECOVERY_MS);
    assert.equal(disposition(row, {}, accepted+RECOVERY_MS).escalated, true);
});

test('unknown publication is never converted to safe automatic resend', () => {
    const row = { payload: { acceptance: { at: new Date().toISOString() } },
        delivery_state: { deliveries: { discord: { state: 'started' } } } };
    const next = disposition(row, Error('network outcome unknown'));
    assert.equal(next.disposition, 'unconfirmed');
    assert.equal(next.gap, true);
    assert.equal(next.escalated, false);
});

test('stage deadlines allow video upload while keeping preparation and text bounded', () => {
    assert.equal(PREPARATION_MS, 30_000);
    assert.equal(BINARY_UPLOAD_MS, 60_000);
    assert.equal(TEXT_PUBLICATION_MS, 10_000);
    assert.equal(stageTimeout('prepare'), PREPARATION_MS);
    assert.equal(stageTimeout('ledger'), BINARY_UPLOAD_MS);
    assert.equal(stageTimeout('subscribers'), 0);
    assert.ok(ATTEMPT_MS > BINARY_UPLOAD_MS + TEXT_PUBLICATION_MS);
    assert.equal(RECONCILE_GRACE_MS, 15_000);
});

test('preparation timing is checkpointed without retaining media bytes', async () => {
    const queue = new OrderedInpipe({});
    queue.checkpoint = async (row, value) => { row.delivery_state = structuredClone(value); };
    const row = { id: 4, delivery_state: { flow: 2 } };
    await queue.run(row, () => deliveryContext.getStore().bounded('prepare', PREPARATION_MS,
        async () => ({ byteLength: 3 })));
    assert.equal(row.delivery_state.stageTimings.prepare.outcome, 'confirmed');
    assert.ok(row.delivery_state.stageTimings.prepare.durationMs >= 0);
    assert.equal(JSON.stringify(row.delivery_state).includes('byteLength'), false);
});
