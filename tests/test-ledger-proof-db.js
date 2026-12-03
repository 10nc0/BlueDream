'use strict';

// Read-back proof replaces "stopped waiting" alarms. The canonical ledger
// decides delivery; mirrors are followed up per mirror; notices are final-only,
// grouped per book, and posted to the ledger thread alone.
const assert = require('node:assert/strict');
const axios = require('axios');
const { fixture } = require('./helpers/flood-fixture');

const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom-ledger-proof-bytes')]);
const media = { buffer: bytes, contentType: 'video/mp4', filename: 'video.mp4' };
const channel = { async downloadMedia() { return media; } };
const ambiguous = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
const rejected = status => Object.assign(new Error('fixture rejection'), { response: { status, data: {} } });
const webhook = n => `https://discord.com/api/webhooks/70000000000000000${n}/fixture-token-${n}`;
const textOf = payload => {
    if (typeof payload?.getBuffer === 'function') {
        const json = JSON.parse(payload._streams.find(s => typeof s === 'string' && s.startsWith('{"')));
        return json.embeds?.[0]?.description || json.content || '';
    }
    return payload?.embeds?.[0]?.description || payload?.content || '';
};

async function run() {
    const f = await fixture();
    const post = axios.post, get = axios.get;
    const rowOf = async id => (await f.pool.query('SELECT * FROM core.message_queue WHERE id=$1', [id])).rows[0];
    const outboxCount = async () => (await f.pool.query(
        "SELECT COUNT(*)::int AS n FROM core.message_queue WHERE payload->>'channel'='outbox'")).rows[0].n;
    // Make a recorded attempt old enough for its settle window to have passed.
    const settle = id => f.pool.query(`UPDATE core.message_queue SET next_attempt_at=NOW(),
        delivery_state=jsonb_set(delivery_state,'{deliveries}',(SELECT jsonb_object_agg(d.key,
            CASE WHEN d.value->>'state'='started' THEN d.value || jsonb_build_object('attempt',
                d.value->'attempt' || jsonb_build_object('startedAt',(NOW()-INTERVAL '3 minutes')::text,
                    'transportSettledAt',(NOW()-INTERVAL '170 seconds')::text)) ELSE d.value END)
            FROM jsonb_each(delivery_state->'deliveries') d)) WHERE id=$1`, [id]);
    let posts = [], mirrorFailures = 0, ledgerFailures = 0;
    axios.post = async (url, payload) => {
        const mirror = url.includes('/api/webhooks/');
        posts.push({ url, mirror, text: textOf(payload) });
        if (mirror && mirrorFailures > 0) { mirrorFailures--; throw ambiguous(); }
        if (!mirror && ledgerFailures > 0) { ledgerFailures--; throw rejected(400); }
        return { data: { id: String(800000000 + posts.length), attachments: typeof payload?.getBuffer === 'function'
            ? [{ id: String(900000000 + posts.length), url: 'https://cdn.discordapp.com/fixture/video.mp4',
                content_type: 'video/mp4' }] : [] } };
    };
    const lookups = [];
    axios.get = async url => {
        lookups.push(url);
        if (url.includes('fixture-token-4')) throw rejected(404);
        return { data: { channel_id: '600000000000000001' } };
    };
    const reads = [];
    let readResult = { state: 'found', receipt: { id: '810000000000000001' } };
    f.deps.bots = { thoth: { async reconcileMessages(target) { reads.push(target); return readResult; } } };
    try {
        // 1. Mirror reply lost after the ledger confirmed: no alarm, no hold,
        //    the successor continues, and read-back proves it landed (no resend).
        const book1 = await f.book(1, [{ type: 'discord', url: webhook(1) }]);
        mirrorFailures = 1;
        const first = await f.queue.enqueue(f.item(book1, 'mirror-user', 'mirror-lost'));
        const second = await f.queue.enqueue(f.item(book1, 'mirror-user', 'next-entry'));
        await f.drain(channel);
        let row = await rowOf(first.id);
        assert.equal(row.status, 'pending', 'a mirror timeout never holds the entry');
        assert.ok(row.delivery_state.ledger_confirmed_at);
        assert.equal(row.delivery_state.mirrorFollowUp, true);
        assert.equal(row.delivery_state.disposition, 'mirror_pending', 'never entry-level "unconfirmed"');
        assert.equal(row.delivery_state.phase, 'reconcile');
        assert.equal((await rowOf(second.id)).status, 'done', 'the same-book successor is not blocked');
        await settle(first.id);
        await f.drain(channel);
        row = await rowOf(first.id);
        assert.equal(row.status, 'done');
        assert.equal(row.delivery_state.disposition, 'delivered', 'ledger was on time, so the entry is not late');
        assert.equal(row.delivery_state.deliveries['outpipe:0:chunk:0'].readBack, 'found');
        assert.equal(posts.filter(p => p.mirror && p.text.includes('mirror-lost')).length, 1, 'found → no resend');
        assert.equal(reads[0].channelId, '600000000000000001', 'threadless webhook resolved to its channel');
        assert.equal(reads[0].expectedPublisherId, '700000000000000001');
        assert.match(reads[0].reference, /\S/);
        assert.equal(lookups.length, 1);
        assert.equal(await f.packet.summarizeUnresolvedEntries(f.queue), 0);
        assert.equal(await outboxCount(), 0, 'no notice for a recovered mirror');
        console.log('PASS: mirror timeout after ledger confirmation is proven by read-back; no alarm, no resend.');

        // 2. Proven absence: exactly one resend with the original label/reference.
        await f.clear(); posts = []; reads.length = 0;
        const book2 = await f.book(2, [{ type: 'discord', url: webhook(2) }]);
        mirrorFailures = 1; readResult = { state: 'absent' };
        const absent = await f.queue.enqueue(f.item(book2, 'absent-user', 'mirror-absent'));
        await f.drain(channel);
        await settle(absent.id);
        await f.drain(channel);
        row = await rowOf(absent.id);
        assert.equal(row.status, 'done');
        const mirrorPosts = posts.filter(p => p.mirror);
        assert.equal(mirrorPosts.length, 2, 'proven absence → a single resend');
        assert.equal(mirrorPosts[0].text, mirrorPosts[1].text, 'resend reuses the frozen entry label and reference');
        assert.equal(row.delivery_state.deliveries['outpipe:0:chunk:0'].state, 'done');
        console.log('PASS: proven absence resends the mirror once with its original reference.');

        // 3. Mirror Thoth cannot see (or whose webhook is gone): simply "sent".
        for (const [n, result, label] of [[3, { state: 'inconclusive', reason: 'destination_unavailable' }, 'unreadable channel'],
            [4, { state: 'found', receipt: { id: '1' } }, 'deleted webhook']]) {
            await f.clear(); posts = []; reads.length = 0;
            const book = await f.book(n, [{ type: 'discord', url: webhook(n) }]);
            mirrorFailures = 1; readResult = result;
            const queued = await f.queue.enqueue(f.item(book, 'unverified-user', `unverified-${n}`));
            await f.drain(channel);
            await settle(queued.id);
            await f.drain(channel);
            row = await rowOf(queued.id);
            assert.equal(row.status, 'done', `${label}: the entry is not held`);
            assert.deepEqual(Object.keys(row.delivery_state.deliveries['outpipe:0:chunk:0']).filter(key => /reason|unverified/i.test(key)), []);
            assert.equal(row.delivery_state.deliveries['outpipe:0:chunk:0'].state, 'sent');
            assert.equal(posts.filter(p => p.mirror).length, 1, `${label}: never resent blindly`);
            if (n === 4) assert.equal(reads.length, 0, 'no read is attempted without a channel');
        }
        console.log('PASS: unreadable mirror channels are recorded as sent without holding the entry.');

        // 4. Recovery window ends with mirror follow-up unresolved: the entry is
        //    complete, its mirror is recorded as sent, and nothing is announced.
        await f.clear(); posts = [];
        const book5 = await f.book(5, [{ type: 'discord', url: webhook(5) }]);
        mirrorFailures = 1;
        const late = await f.queue.enqueue(f.item(book5, 'window-user', 'window-ends'));
        await f.drain(channel);
        await f.pool.query(`UPDATE core.message_queue SET delivery_state=jsonb_set(delivery_state,'{recoveryDeadline}',
            to_jsonb((NOW()-INTERVAL '1 second')::text)) WHERE id=$1`, [late.id]);
        await f.queue.escalate();
        row = await rowOf(late.id);
        assert.equal(row.status, 'done');
        assert.equal(row.delivery_state.disposition, 'delivered');
        assert.equal(row.delivery_state.deliveries['outpipe:0:chunk:0'].state, 'sent');
        assert.equal(await f.packet.summarizeUnresolvedEntries(f.queue), 0);
        console.log('PASS: an unresolved mirror at the end of the window never turns into an entry alarm.');

        // 5. Only final ledger outcomes are reported: one grouped summary per
        //    book, in its ledger thread only, once per final state.
        await f.clear(); posts = [];
        const book6 = await f.book(6, [{ type: 'discord', url: webhook(6) }]);
        const snapshot = (await f.pool.query(`SELECT id,name,fractal_id,output_credentials,outpipes_user
            FROM ${f.tenant}.books WHERE fractal_id=$1`, [book6])).rows[0];
        const held = async (disposition, deadline) => {
            const accepted = await f.queue.enqueue(f.item(book6, 'held-user', disposition));
            await f.pool.query(`UPDATE core.message_queue SET status='failed',delivery_state=$2 WHERE id=$1`, [accepted.id, {
                flow: 2, phase: 'deliver', gap: true, escalated: true, disposition, bookSnapshot: snapshot,
                recoveryDeadline: new Date(Date.now() + deadline).toISOString(),
                entry: { book: `${f.tenant}:${book6}`, tenant: f.tenant, fractalId: book6, index: accepted.id }
            }]);
            return accepted.id;
        };
        const a = await held('unconfirmed', -60_000), b = await held('unrecoverable', -60_000);
        await held('unconfirmed', 10 * 60_000); // still inside its window
        assert.equal(await f.packet.summarizeUnresolvedEntries(f.queue), 1);
        assert.equal(await f.packet.summarizeUnresolvedEntries(f.queue), 0, 'at most one notice per final state');
        const summary = (await f.pool.query(`SELECT payload FROM core.message_queue
            WHERE payload->'rawPayload'->>'isDeliverySummary'='true'`)).rows;
        assert.equal(summary.length, 1);
        const text = summary[0].payload.rawPayload.capsule.text;
        assert.match(text, /2 entries need attention/);
        assert.match(text, new RegExp(`#${a} — delivery could not be confirmed`));
        assert.match(text, new RegExp(`#${b} — attachment could not be recovered`));
        assert.equal(text.split('Later entries were not affected').length - 1, 1, 'explanation appears once');
        // A per-entry notice queued by an earlier build completes silently.
        await f.queue.enqueue({ channel: 'outbox', messageSid: 'legacy-gap-notice',
            msg: { tenantSchema: f.tenant, fractalId: book6, phone: 'delivery-status', body: 'Entry #1: attachment delayed', hasMedia: false },
            rawPayload: { capsule: { id: 'legacy', text: 'Entry #1: attachment delayed' }, options: {}, book: snapshot,
                isGapNotice: true, noticeThread: '100000000000000006' } });
        await f.drain(channel);
        assert.equal(posts.length, 1, 'only the grouped summary is published');
        assert.equal(posts[0].mirror, false, 'delivery status never reaches a mirror');
        assert.match(posts[0].url, /\/channels\/100000000000000006\/messages$/);
        assert.equal((await f.pool.query(`SELECT COUNT(*)::int AS n FROM core.message_queue
            WHERE payload->>'channel'='outbox' AND status='done'`)).rows[0].n, 2);
        console.log('PASS: final-only, grouped, ledger-thread-only notices; legacy notices complete silently.');

        // 6. The temporary Limbo copy is removed once the ledger copy confirms;
        //    retries read the ledger attachment instead.
        await f.clear(); posts = [];
        const book7 = await f.book(7, [{ type: 'discord', url: webhook(7) }]);
        ledgerFailures = 1; mirrorFailures = 1; readResult = { state: 'found', receipt: { id: '1' } };
        const photo = await f.queue.enqueue(f.item(book7, 'limbo-user', 'with-media', true));
        await f.drain(channel);
        row = await rowOf(photo.id);
        const key = row.delivery_state.staged.key;
        assert.equal(f.objects.has(key), true, 'bytes kept in Limbo while the ledger is unproven');
        await f.pool.query('UPDATE core.message_queue SET next_attempt_at=NOW() WHERE id=$1', [photo.id]);
        await f.drain(channel);
        row = await rowOf(photo.id);
        assert.equal(row.status, 'pending', 'mirror follow-up continues after the ledger confirmed');
        assert.equal(row.delivery_state.staged.kind, 'ledger');
        assert.equal(row.delivery_state.ledger_late, true);
        assert.ok(row.delivery_state.limboCleanup);
        await f.staging.cleanup({ authority: true });
        row = await rowOf(photo.id);
        assert.equal(f.objects.has(key), false, 'Limbo message deleted after ledger confirmation');
        assert.equal(row.delivery_state.limboCleanup, undefined);
        assert.equal(row.delivery_state.staged.state, 'ready', 'the ledger copy remains the retry source');
        await settle(photo.id);
        await f.drain(channel);
        row = await rowOf(photo.id);
        assert.equal(row.status, 'done');
        assert.equal(row.delivery_state.disposition, 'delivered_late');
        console.log('PASS: Limbo copy removed once the ledger copy is confirmed.');

        // 7. Legacy held rows: a read-only found/absent/unknown report.
        await f.clear();
        const { legacyReport } = require('../lib/queue-operations');
        const legacy = async (ref, deliveries, outpipePlan) => {
            const accepted = await f.queue.enqueue(f.item(book1, 'legacy-user', ref));
            await f.pool.query(`UPDATE core.message_queue SET status='failed',delivery_state=$2 WHERE id=$1`,
                [accepted.id, { messageRef: ref, deliveries, ...(outpipePlan ? { outpipePlan } : {}) }]);
            return accepted.id;
        };
        const ledgerDone = { 'thread:100000000000000001': { state: 'done' } };
        await legacy('msg_ref_found', { ...ledgerDone, 'outpipe:0:chunk:0': { state: 'started' } },
            { configs: [{ type: 'discord', url: webhook(1) }] });
        await legacy('msg_ref_absent', { 'thread:100000000000000001': { state: 'started' } });
        await legacy('msg_ref_gone', { ...ledgerDone, 'outpipe:0:chunk:0': { state: 'started' } },
            { configs: [{ type: 'discord', url: webhook(4) }] });
        await legacy('msg_ref_settled', ledgerDone); // nothing uncertain: not reported
        const before = (await f.pool.query('SELECT md5(string_agg(t::text,\',\' ORDER BY id)) h FROM core.message_queue t')).rows[0].h;
        const looked = [];
        const report = await legacyReport(f.queue, {}, {
            resolveChannel: url => require('../lib/discord-webhooks').resolveWebhookChannel(url),
            reader: { async findReference(query) {
                looked.push(query);
                return query.reference === 'msg_ref_found' ? { state: 'found', messageId: '1' } : { state: 'absent' };
            } }
        });
        assert.equal(report.readOnly, true);
        assert.equal(report.rows, 3);
        assert.deepEqual(report.destinations, { found: 1, absent: 1, unknown: 1 });
        assert.deepEqual(report.report.map(row => [row.ledgerConfirmed, row.destinations[0].kind, row.destinations[0].result]),
            [[true, 'mirror', 'found'], [false, 'ledger', 'absent'], [true, 'mirror', 'unknown']]);
        assert.equal(report.report[2].destinations[0].reason, 'destination_unavailable');
        assert.equal(looked[0].channelId, '600000000000000001');
        assert.equal(looked[1].channelId, '100000000000000001');
        assert.equal((await f.pool.query('SELECT md5(string_agg(t::text,\',\' ORDER BY id)) h FROM core.message_queue t')).rows[0].h,
            before, 'the report never changes a row');
        assert.equal(await outboxCount(), 0);
        console.log('PASS: legacy held rows produce a read-only found/absent/unknown report.');

        // 8. Visible labels are book-local entry numbers in arrival order; no
        //    internal reference is ever printed to a mirror.
        await f.clear(); posts = [];
        await f.pool.query('DELETE FROM core.book_entry_counters');
        const book8 = await f.book(8, [{ type: 'discord', url: webhook(8) }]);
        const book9 = await f.book(9, [{ type: 'discord', url: webhook(9) }]);
        const ids = [];
        for (const [book, ref] of [[book8, 'n-one'], [book9, 'n-two'], [book8, 'n-three']])
            ids.push((await f.queue.enqueue(f.item(book, 'number-user', ref))).id);
        await f.drain(channel);
        const numbers = [];
        for (const id of ids) numbers.push((await rowOf(id)).delivery_state.entry.number);
        assert.deepEqual(numbers, [1, 1, 2], 'each book counts its own entries in arrival order');
        const mirrored = posts.filter(p => p.mirror);
        assert.equal(mirrored.length, 3);
        for (const [n, ref] of [[numbers[0], 'n-one'], [numbers[1], 'n-two'], [numbers[2], 'n-three']])
            assert.ok(mirrored.some(p => p.text.startsWith(`Entry #${n}\n`) && p.text.includes(ref)));
        assert.ok(mirrored.every(p => !/Ref:|msg_t\d+_/.test(p.text)), 'no internal reference reaches a mirror');
        console.log('PASS: book-local entry numbers label mirrors without internal references.');
    } finally {
        axios.post = post; axios.get = get;
        await f.close();
    }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
