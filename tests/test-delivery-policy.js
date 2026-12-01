'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OrderedInpipe, deliveryContext } = require('../lib/ordered-inpipe');
const { disposition, ATTEMPT_MS, RECOVERY_MS, RETENTION_MS } = require('../lib/delivery-policy');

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
});
