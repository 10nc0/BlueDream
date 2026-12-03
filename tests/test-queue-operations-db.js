'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { fixture } = require('./helpers/flood-fixture');
const ops = require('../lib/queue-operations');
const { parse, run } = require('../scripts/ops-queue');

async function main() {
    const f = await fixture(); // Refuses shared DBs before contacting PostgreSQL.
    try {
        const book = await f.book(1);
        const held = async (extra = {}, payload = {}) => {
            const accepted = await f.queue.enqueue({ ...f.item(book, 'sender-fixture', 'private-body'), ...payload },
                undefined, { breathCount: 17, runtime: 'production', instanceBootId: 'fixture-boot' });
            const state = {
                flow: 2, phase: 'deliver', gap: true, disposition: 'unrecoverable',
                entry: { tenant: f.tenant, fractalId: book, book: `${f.tenant}:${book}`, index: accepted.id },
                recoveryDeadline: new Date(Date.now() - 1000).toISOString(),
                failure: { code: 'INPIPE_HELD', stage: 'thread:999999999999999999' },
                deliveries: {}, ...extra
            };
            await f.pool.query(`UPDATE core.message_queue SET status='failed',retry_count=8,delivery_state=$2 WHERE id=$1`,
                [accepted.id, state]);
            return accepted.id;
        };
        const row = async id => (await f.pool.query('SELECT * FROM core.message_queue WHERE id=$1', [id])).rows[0];
        const action = (id, command = 'requeue', more = {}) => ({
            action: command, id, actor: 'fixture-operator', reason: 'fixture evidence reviewed', ...more
        });
        const id = await held({
            deliveries: {
                'thread:999999999999999999': {
                    state: 'done', receipt: { data: { id: '123456789', attachments: [{ url: 'https://secret.invalid/signed?token=private' }] } },
                    outpipe: { attempt: { breathCount: 20 }, confirmed: { breathCount: 21 }, inpipeToAttemptBreathDelta: 3 }
                }
            }
        });
        const original = await row(id);
        const preview = await ops.act(f.queue, action(id));
        assert.equal(preview.applied, false);
        assert.deepEqual(await row(id), original, 'dry run changes no queue data');
        const listed = await ops.list(f.queue, {
            tenant: f.tenant, book, sender: 'sender-fixture', state: 'held', olderThanMs: 0, limit: 20
        });
        assert.deepEqual(listed.map(p => p.id), [id]);
        assert.equal((await ops.list(f.queue, { state: 'held', olderThanMs: 86400000 })).length, 0);
        const inspected = await ops.inspect(f.queue, id);
        assert.equal(inspected.inpipe.breathCount, 17);
        assert.equal(inspected.outpipe[0].confirmed.breathCount, 21);
        assert.equal(inspected.outpipe[0].breathDelta, 3);
        for (const secret of ['private-body', 'secret.invalid', 'token=private', '999999999999999999', 'sender-fixture'])
            assert.ok(!JSON.stringify(inspected).includes(secret), secret);
        await assert.rejects(ops.list(f.queue, { state: 'invalid' }), /OPS_INVALID_STATE/);
        await assert.rejects(ops.inspect(f.queue, '1 OR true'), /OPS_INVALID_ID/);
        await assert.rejects(ops.act(f.queue, action(id, 'skip', { reason: '' })), /OPS_ACTOR_AND_REASON_REQUIRED/);
        assert.equal(parse(['requeue', String(id), '--actor=fixture', '--reason', 'check']).apply, false);
        assert.throws(() => parse(['skip', String(id), '--aply']), /Unknown/);
        assert.throws(() => parse(['list', '--apply']), /Options/);
        assert.throws(() => parse(['requeue', String(id), '--apply=false']), /Boolean/);
        assert.throws(() => parse(['inspect', String(id), '--reason', 'irrelevant']), /Options/);
        assert.equal(parse(['list', '--older-than=30m']).olderThanMs, 1800000);
        assert.throws(() => parse(['requeue', String(id), '--apply']), /Actor and reason/);

        // Explicit manual retry gets precisely one claim beyond the original
        // deadline/counter ceiling, without resetting either or losing receipts.
        await run(action(id, 'requeue', { apply: true }), f.queue);
        const pending = await row(id);
        assert.equal(pending.retry_count, 8);
        assert.equal(pending.payload.acceptance.id, original.payload.acceptance.id);
        assert.deepEqual(pending.delivery_state.deliveries, original.delivery_state.deliveries);
        assert.equal(pending.delivery_state.recoveryDeadline, original.delivery_state.recoveryDeadline);
        const claimed = await f.queue.claim();
        assert.equal(claimed.id, id);
        assert.equal(claimed.delivery_state.operatorRetry, undefined);
        assert.equal(claimed.delivery_state.operatorAttempt, true);
        await assert.rejects(ops.act(f.queue, action(id, 'skip', { apply: true })), /OPS_BUSY/);
        await f.queue.retry(claimed, { code: 'FIXTURE_REJECTION' });
        assert.equal((await row(id)).status, 'failed');
        assert.equal(await f.queue.claim(), null);
        assert.equal((await row(id)).delivery_state.operatorHistory.length, 1);

        const routedId = await held({ entry: null, phase: 'route' });
        await ops.act(f.queue, action(routedId, 'requeue', { apply: true }));
        const routing = await f.queue.claim();
        assert.equal(routing.id, routedId);
        await f.queue.advance(routing, 'deliver', {
            entry: { tenant: f.tenant, book: `${f.tenant}:${book}`, fractalId: book, index: routedId }
        });
        const delivering = await f.queue.claim();
        assert.equal(delivering.id, routedId, 'manual recovery includes route-to-deliver transition');
        assert.equal(delivering.delivery_state.operatorAttempt, true);
        await f.queue.finish(delivering);

        const uncertainWithoutStage = await held({ disposition: 'unconfirmed' });
        await assert.rejects(ops.act(f.queue, action(uncertainWithoutStage)), /OPS_REPLAY_CONFIRMATION_REQUIRED/);

        // Unknown customer publications require explicit risk acceptance; done
        // stages remain untouched and cleared attempts remain in audit evidence.
        const unknown = await held({
            disposition: 'unconfirmed',
            deliveries: { uncertain: { state: 'started' }, known: { state: 'done', receipt: { data: { id: '123456789' } } } }
        });
        await assert.rejects(ops.act(f.queue, action(unknown, 'requeue', { apply: true })), /OPS_REPLAY_CONFIRMATION_REQUIRED/);
        await ops.act(f.queue, action(unknown, 'requeue', { apply: true, confirmReplayRisk: true }));
        let changed = await row(unknown);
        assert.equal(changed.delivery_state.deliveries.uncertain, undefined);
        assert.equal(changed.delivery_state.deliveries.known.state, 'done');
        assert.equal(changed.delivery_state.operatorHistory[0].clearedAttempts.uncertain.state, 'started');
        const expired = await f.queue.claim();
        await f.pool.query("UPDATE core.message_queue SET lease_until=NOW()-INTERVAL '1 second' WHERE id=$1", [expired.id]);
        await f.queue.recover();
        assert.equal((await row(unknown)).status, 'failed', 'expired manual attempts require reconciliation');

        const legacy = await held({ flow: 1 });
        await assert.rejects(ops.act(f.queue, action(legacy)), /OPS_REPLAY_CONFIRMATION_REQUIRED/);
        const beforeSkip = await f.queue.diagnostics();
        const skipped = await ops.act(f.queue, action(legacy, 'skip', { apply: true }));
        assert.equal(skipped.packet.disposition, 'skipped');
        assert.equal((await f.queue.diagnostics()).held, beforeSkip.held - 1);
        assert.equal((await row(legacy)).status, 'failed', 'skip never fabricates delivery');
        await assert.rejects(ops.act(f.queue, action(legacy)), /OPS_TERMINAL/);
        const terminal = await held();
        await f.pool.query("UPDATE core.message_queue SET status='done' WHERE id=$1", [terminal]);
        await assert.rejects(ops.act(f.queue, action(terminal, 'skip', { apply: true })), /OPS_TERMINAL/);

        // Temporary staging confirmation uses the existing read/hash boundary.
        const bytes = Buffer.from('fixture retained bytes');
        const storageState = () => ({
            state: 'unconfirmed', tenant: f.tenant, threadId: f.client.threadId,
            key: `inpipe-staging/${f.tenant}/${randomUUID()}`, bytes: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            expiresAt: new Date(Date.now() + 60000).toISOString()
        });
        const staged = storageState(), stage = `staging:${staged.threadId}`;
        const storageId = await held({ staged, deliveries: { [stage]: { state: 'started' } } });
        f.objects.set(staged.key, bytes);
        const confirm = action(storageId, 'staging-confirm', {
            messageId: '123456789012345678', attachmentId: '234567890123456789'
        });
        let reads = 0;
        const read = f.client.read;
        f.client.read = async value => { reads++; return read(value); };
        assert.equal((await ops.act(f.queue, confirm, { staging: f.staging })).storageReadBackVerified, false);
        assert.equal(reads, 0, 'dry run has no Discord reads');
        await assert.rejects(ops.act(f.queue, action(storageId, 'requeue', {
            apply: true, confirmReplayRisk: true
        })), /OPS_RESOLVE_STAGING_FIRST/);
        await ops.act(f.queue, { ...confirm, apply: true }, { staging: f.staging });
        assert.equal(reads, 1);
        assert.equal((await row(storageId)).delivery_state.staged.state, 'ready');
        assert.equal((await row(storageId)).delivery_state.deliveries[stage].state, 'done');
        await f.pool.query(`UPDATE core.message_queue SET delivery_state=jsonb_set(
            delivery_state,'{staged,expiresAt}',to_jsonb((NOW()-INTERVAL '1 second')::text)) WHERE id=$1`, [storageId]);
        await f.staging.cleanup({ authority: true });
        assert.equal((await row(storageId)).delivery_state.staged.state, 'deleted');
        assert.equal(f.objects.has(staged.key), false);

        const releaseState = storageState();
        const releaseId = await held({ staged: releaseState, deliveries: { [stage]: { state: 'started' } } });
        await assert.rejects(ops.act(f.queue, action(releaseId, 'staging-release', { apply: true })),
            /OPS_MEDIA_LOSS_CONFIRMATION_REQUIRED/);
        await ops.act(f.queue, action(releaseId, 'staging-release', { apply: true, confirmMediaLoss: true }));
        assert.equal((await row(releaseId)).delivery_state.staged.state, 'released');
        assert.equal((await row(releaseId)).delivery_state.deliveries[stage], undefined);
        const used = await f.pool.query(`SELECT COALESCE(SUM((delivery_state->'staged'->>'bytes')::bigint),0) AS bytes
            FROM core.message_queue WHERE delivery_state->'staged'->>'state' IN ('reserved','ready','deleting','unconfirmed')`);
        assert.equal(Number(used.rows[0].bytes), 0, 'released references no longer consume quota');
        const ledgerId = await held({ staged: { ...storageState(), kind: 'ledger' } });
        await assert.rejects(ops.act(f.queue, action(ledgerId, 'staging-release', {
            apply: true, confirmMediaLoss: true
        })), /OPS_STAGING_NOT_UNCONFIRMED/);

        const mismatchState = storageState();
        const mismatchId = await held({ staged: mismatchState });
        f.objects.set(mismatchState.key, Buffer.from('wrong'));
        await assert.rejects(ops.act(f.queue, { ...confirm, id: mismatchId, apply: true }, { staging: f.staging }),
            /INPIPE_MEDIA_CORRUPT/);
        assert.equal((await row(mismatchId)).delivery_state.staged.state, 'unconfirmed');
        f.client.read = async value => {
            await f.pool.query(`UPDATE core.message_queue SET delivery_state=delivery_state||'{"changed":true}'::jsonb WHERE id=$1`, [mismatchId]);
            return bytes;
        };
        await assert.rejects(ops.act(f.queue, { ...confirm, id: mismatchId, apply: true }, { staging: f.staging }),
            /OPS_CHANGED_DURING_VERIFICATION/);
        assert.equal((await row(mismatchId)).delivery_state.staged.state, 'unconfirmed');
        f.client.read = read;

        // Real lifecycle: save reserves bytes and checkpoints 'started'; the
        // remote upload exists, but the send result is lost before its receipt.
        // Cleanup has NOT run, so the live uncertain reference is still reserved.
        const upload = f.client.upload;
        f.client.upload = async (packet, media) => require('../lib/ordered-inpipe').orderedDelivery(
            `staging:${f.client.threadId}`, async () => {
                f.objects.set(packet.delivery_state.staged.key, Buffer.from(media.buffer));
                throw Object.assign(new Error('fixture upload response lost'), { code: 'ECONNRESET' });
            }, { requireReceipt: true, requireAttachment: true });
        const uncertainUpload = async () => {
            const accepted = await f.queue.enqueue(f.item(book, 'lifecycle-sender', 'retained', true));
            const routing = await f.queue.claim();
            assert.equal(routing.id, accepted.id);
            await f.packet.processQueuePhase(f.queue, routing, {}, f.deps);
            const packet = await f.queue.claim();
            assert.equal(packet.id, accepted.id);
            let failure;
            try {
                await f.queue.run(packet, () => f.staging.save(packet, f.tenant, {
                    buffer: bytes, filename: 'fixture.bin', contentType: 'application/octet-stream'
                }));
            } catch (error) { failure = error; }
            assert.equal(failure.code, 'ECONNRESET');
            await f.packet.handlePacketFailure(f.queue, packet, failure, f.deps);
            const current = await row(accepted.id);
            assert.equal(current.delivery_state.staged.state, 'reserved');
            assert.equal(current.delivery_state.deliveries[stage].state, 'started');
            assert.ok(current.lease_until === null);
            return current;
        };
        const actual = await uncertainUpload();
        assert.ok((await ops.list(f.queue, { state: 'unconfirmed' })).some(packet => packet.id === actual.id));
        await ops.act(f.queue, { ...confirm, id: actual.id, apply: true }, { staging: f.staging });
        const reconciled = await row(actual.id);
        assert.equal(reconciled.delivery_state.staged.state, 'ready');
        assert.equal(reconciled.delivery_state.staged.expiresAt, actual.delivery_state.staged.expiresAt);
        // Keep this delayed recovery out of the next first-attempt fixture.
        await ops.act(f.queue, action(actual.id, 'skip', { apply: true }));
        const expiredUpload = await uncertainUpload();
        await f.pool.query(`UPDATE core.message_queue SET delivery_state=jsonb_set(
            delivery_state,'{staged,expiresAt}',to_jsonb((NOW()-INTERVAL '1 second')::text)) WHERE id=$1`,
        [expiredUpload.id]);
        const expiredReference = (await row(expiredUpload.id)).delivery_state.staged;
        await assert.rejects(ops.act(f.queue, { ...confirm, id: expiredUpload.id, apply: true }, { staging: f.staging }),
            /OPS_STAGING_EXPIRED_OR_INCOMPLETE/);
        await f.staging.cleanup({ authority: true });
        assert.equal((await row(expiredUpload.id)).delivery_state.staged.state, 'unconfirmed');
        await assert.rejects(ops.act(f.queue, { ...confirm, id: expiredUpload.id, apply: true }, { staging: f.staging }),
            /OPS_STAGING_EXPIRED_OR_INCOMPLETE/);
        assert.equal((await row(expiredUpload.id)).delivery_state.staged.expiresAt, expiredReference.expiresAt);
        await ops.act(f.queue, action(expiredUpload.id, 'staging-release', {
            apply: true, confirmMediaLoss: true
        }));
        assert.equal((await row(expiredUpload.id)).delivery_state.staged.state, 'released');
        f.client.upload = upload;
        const leased = await held();
        await f.pool.query("UPDATE core.message_queue SET lease_until=NOW()+INTERVAL '1 minute' WHERE id=$1", [leased]);
        await assert.rejects(ops.act(f.queue, action(leased, 'skip', { apply: true })), /OPS_BUSY/);

        // Requeue is not another admission bypass when production is full.
        const capacityTarget = await held();
        await f.pool.query(`INSERT INTO core.message_queue(payload,status)
            SELECT '{}'::jsonb,'pending' FROM generate_series(1,10000)`);
        await assert.rejects(ops.act(f.queue, action(capacityTarget, 'requeue', { apply: true })), /OPS_QUEUE_FULL/);
        assert.equal((await row(capacityTarget)).status, 'failed');
        console.log('Queue operator: dry run, filters/privacy, audit history, replay guards, single-attempt recovery, busy/terminal guards, staging read-back/race/quota release passed.');
    } finally { await f.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
