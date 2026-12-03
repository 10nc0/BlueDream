'use strict';

const assert = require('node:assert/strict');
const axios = require('axios');
const { fixture } = require('./helpers/flood-fixture');
const { disposition, RECOVERY_MS, ATTEMPT_MS } = require('../lib/delivery-policy');
const { OrderedInpipe, deliveryContext } = require('../lib/ordered-inpipe');
const { MediaStaging } = require('../lib/media-staging');

const bytes = Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom-fixture-video-bytes')]);
const media = { buffer: bytes, contentType: 'video/mp4', filename: 'video.mp4' };
const rejected = status => Object.assign(new Error('fixture rejection'), { response: { status, data: {} } });
function bodyOf(payload) {
    if (typeof payload.getBuffer === 'function') {
        const json = payload._streams.find(s => typeof s === 'string' && s.startsWith('{"'));
        return JSON.parse(json);
    }
    return payload;
}

async function run() {
    const f = await fixture();
    const post = axios.post;
    try {
        const bookA = await f.book(1), bookB = await f.book(2);
        let failThird = true, unavailableSource = false, downloads = 0, lateLabel = '';
        const delivered = [];
        const channel = { async downloadMedia() {
            downloads++;
            if (unavailableSource) throw Error('Expired source URL should not be fetched');
            return media;
        } };
        axios.post = async (url, payload) => {
            const body = bodyOf(payload), text = body.embeds?.[0]?.description || body.content || '';
            if (text === '3' && failThird) { failThird = false; throw rejected(400); }
            delivered.push(text);
            if (text==='3') lateLabel=body.embeds[0].fields.find(field=>field.name==='Entry').value;
            return { data: { id: `receipt-${delivered.length}`, attachments: text==='3'
                ? [{url:'https://cdn.discordapp.com/fixture/recovered.mp4',content_type:'video/mp4'}] : [] } };
        };
        for (let i = 1; i <= 7; i++) await f.queue.enqueue(f.item(bookA, 'same-user', String(i), i === 3));
        await f.queue.enqueue(f.item(bookB, 'same-user', 'other-book'));
        await f.drain(channel);
        assert.deepEqual(delivered.filter(v=>v!=='other-book'), ['1','2','4','5','6','7']);
        assert.ok(delivered.includes('other-book'));
        let third = (await f.pool.query("SELECT * FROM core.message_queue WHERE id=3")).rows[0];
        assert.equal(third.delivery_state.gap, true);
        assert.equal(third.delivery_state.entry.index, 3);
        assert.equal(third.delivery_state.staged.state, 'ready');
        assert.equal(downloads, 1);
        const counts=await f.queue.diagnostics(`${f.tenant}:${bookA}`);
        assert.equal(counts.pending,1);
        assert.equal(counts.blocked_successors,0);
        assert.equal(counts.gaps,1);
        assert.ok(Number(counts.oldest_seconds)>=0);
        assert.equal((await f.db.query(`SELECT COUNT(*)::int AS n FROM ${f.tenant}.anatta_messages WHERE body='3'`)).rows[0].n,0,
            'the canonical ledger must confirm before archive and subscriber fan-out');
        await f.pool.query("UPDATE core.message_queue SET next_attempt_at=NOW()+INTERVAL '1 minute' WHERE id=3");
        // Still inside its recovery window: no notice anywhere (ledger or mirrors).
        assert.equal(await f.packet.summarizeUnresolvedEntries(f.queue), 0);
        assert.equal((await f.pool.query("SELECT COUNT(*)::int AS n FROM core.message_queue WHERE payload->>'channel'='outbox'")).rows[0].n, 0,
            'temporary delays are silent');
        // The durable staged bytes survive a worker/client restart AND expiry
        // of the source. No source refetch or pointer-only success is allowed.
        unavailableSource = true;
        const restarted = new MediaStaging(new OrderedInpipe(f.pool), f.client);
        assert.deepEqual((await restarted.read(third, f.tenant)).buffer, bytes);
        await f.pool.query("UPDATE core.message_queue SET next_attempt_at=NOW() WHERE id=3");
        await f.drain(channel);
        third = (await f.pool.query("SELECT * FROM core.message_queue WHERE id=3")).rows[0];
        assert.equal(third.status, 'done');
        assert.equal(downloads, 1);
        assert.equal(delivered.at(-1), '3');
        assert.match(lateLabel,/Late arrival/);
        assert.equal(third.delivery_state.disposition,'delivered_late');
        assert.equal((await f.db.query(`SELECT media_url FROM ${f.tenant}.anatta_messages WHERE body='3'`)).rows[0].media_url,
            'https://cdn.discordapp.com/fixture/recovered.mp4');
        const fields = third.delivery_state.deliveries[Object.keys(third.delivery_state.deliveries)[0]];
        assert.equal(fields.state, 'done');
        assert.equal(await f.packet.summarizeUnresolvedEntries(f.queue), 0);
        assert.equal((await f.pool.query("SELECT COUNT(*)::int AS n FROM core.message_queue WHERE payload->>'channel'='outbox'")).rows[0].n, 0,
            'a recovered late entry carries its own label; no recovery notice is sent');
        await f.drain(channel);
        console.log('PASS: 1,2,4,5,6,7 and other book progress; #3 recovers real media late after source expiry/restart.');

        // Tenant and integrity boundaries are checked before bytes are used.
        await assert.rejects(restarted.read(third, 'tenant_123'), /INPIPE_MEDIA_TENANT/);
        const key = third.delivery_state.staged.key;
        f.objects.set(key, Buffer.from('tampered'));
        await assert.rejects(restarted.read(third, f.tenant), /INPIPE_MEDIA_(SIZE|CORRUPT)/);
        f.objects.set(key, bytes);
        third.delivery_state.staged.expiresAt = new Date(Date.now()-1).toISOString();
        await assert.rejects(restarted.read(third, f.tenant), /EXPIRED/);
        // A 30-minute recovery deadline is NOT the 24-hour object retention.
        const accepted = Date.now() - RECOVERY_MS - 1;
        const expired = disposition({ payload: { acceptance: { at: new Date(accepted).toISOString() } },
            delivery_state: {}, retry_count: 0 }, {});
        assert.equal(expired.escalated, true);
        assert.equal(f.objects.has(key), true);
        assert.equal(await f.staging.cleanup({ authority: false }), 0);
        await f.pool.query("UPDATE core.message_queue SET status='processing',lease_until=NOW()+INTERVAL '1 minute' WHERE id=3");
        await f.staging.cleanup({ authority: true });
        assert.equal(f.objects.has(key), true, 'cleanup must not delete active media');
        await f.pool.query("UPDATE core.message_queue SET status='done',lease_until=NULL WHERE id=3");
        await f.staging.cleanup({ authority: true });
        assert.equal(f.objects.has(key), false, 'confirmed temporary media is cleaned up');
        const originalRef=third.delivery_state.messageRef;
        await f.pool.query(`UPDATE core.message_queue SET updated_at=NOW()-INTERVAL '8 days',
            delivery_state=delivery_state || '{"discordChunks":{"fixture":[{"content":"old chunk"}]}}'::jsonb WHERE id=3`);
        await f.queue.compactDone();
        const compact=(await f.pool.query("SELECT * FROM core.message_queue WHERE id=3")).rows[0];
        assert.equal(compact.delivery_state.entry.index,3);
        assert.equal(compact.delivery_state.messageRef,originalRef);
        assert.equal(compact.payload.rawPayload,undefined);
        assert.equal(compact.delivery_state.bookSnapshot,undefined);
        assert.equal(compact.delivery_state.discordChunks,undefined);
        console.log('PASS: tenant denial, corrupt bytes, retention expiry, no delete at escalation, active-use-safe cleanup.');

        // Reconciliation runs as a gapped task in the shared queue: same-book
        // successors remain claimable while the canonical entry is unresolved.
        await f.clear();
        const ambiguous = await f.queue.enqueue(f.item(bookA, 'mirror-user', 'canonical pending'));
        const successor = await f.queue.enqueue(f.item(bookA, 'mirror-user-2', 'next canonical entry'));
        let heldRow = await f.queue.claim();
        const threadId = '100000000000000001';
        await f.queue.checkpoint(heldRow, {
            flow: 2, phase: 'deliver',
            entry: { index: heldRow.id, book: `${f.tenant}:${bookA}`, tenant: f.tenant, fractalId: bookA },
            deliveries: { [`thread:${threadId}`]: { state: 'started', attempt: {
                startedAt: new Date(Date.now() - 90_000).toISOString(), timeoutMs: 60_000, graceMs: 15_000,
                reconcile: { kind: 'thread', threadId, expectedPublisherId: '100000000000000099',
                    marker: `Entry #${heldRow.id}`, reference: `acceptance-${heldRow.id}` }
            } } }
        });
        assert.equal(await f.queue.defer(heldRow, Object.assign(Error('lost canonical receipt'), {
            code: 'ECONNRESET', deliveryStage: `thread:${threadId}`
        })), 'pending');
        const available = [await f.queue.claim(), await f.queue.claim()].filter(Boolean).map(row => row.id);
        assert.ok(available.includes(successor.id), 'same-book successor remains claimable while earlier row awaits Thoth');
        assert.ok(available.includes(ambiguous.id), 'due reconciliation stays in the shared claim path');
        console.log('PASS: ledger reconciliation shares the queue without blocking a same-book successor.');
        await f.clear();
        const lineBook=await f.book(3);
        for(let i=1;i<=7;i++) {
            const item=f.item(lineBook,'platform-user',`line-${i}`,i===3);
            item.channel=item.msg.channel='line';
            if(i>1) item.msg.joinCode=null;
            await f.queue.enqueue(item);
        }
        unavailableSource=false; delivered.length=0;
        await f.drain(channel);
        assert.deepEqual(delivered,['line-1','line-2','line-3','line-4','line-5','line-6','line-7']);
        console.log('PASS: LINE reuses accepted book affinity for a code followed by six ordinary messages/media.');

        await f.clear();
        await f.queue.enqueue(f.item(bookA,'route-user','established route'));
        await f.drain(channel);
        const failedRoute=await f.queue.enqueue(f.item('missing-book','route-user','failed switch'));
        await f.pool.query(`UPDATE core.message_queue SET status='failed',
            delivery_state='{"flow":2,"phase":"route","routeBarrier":true,"gap":true}'::jsonb
            WHERE id=$1`,[failedRoute.id]);
        const continuation=f.item(bookA,'route-user','continue established book');
        continuation.msg.joinCode=null;
        const continuationAccepted=await f.queue.enqueue(continuation);
        const routed=await f.queue.claim();
        assert.equal(routed?.id,continuationAccepted.id,
            'a terminal failed route must not freeze later accepted packets');
        await f.packet.processQueuePhase(f.queue,routed,channel,f.deps);
        const routedRow=(await f.pool.query('SELECT status,delivery_state FROM core.message_queue WHERE id=$1',
            [continuationAccepted.id])).rows[0];
        assert.equal(routedRow.status,'pending');
        assert.equal(routedRow.delivery_state.phase,'deliver');
        assert.equal(routedRow.delivery_state.routing.bookRecord.fractal_id,bookA,
            'ordinary follow-ups retain the last confirmed book instead of inheriting the failed switch');
        assert.equal((await f.queue.diagnostics()).blocked_successors,0);
        console.log('PASS: terminal failed route leaves its index held but does not block an ordinary follow-up.');

        await f.clear();
        const legacyFailed=await f.queue.enqueue(f.item(bookA,'legacy-route-user','old failed route'));
        await f.pool.query(`UPDATE core.message_queue SET status='failed',
            payload=payload #- '{acceptance,flow}',
            delivery_state='{"phase":"route","routeBarrier":true}'::jsonb WHERE id=$1`,
            [legacyFailed.id]);
        const legacyContinuation=await f.queue.enqueue(f.item(bookA,'legacy-route-user','old successor'));
        await f.pool.query(`UPDATE core.message_queue SET
            payload=payload #- '{acceptance,flow}',delivery_state='{}'::jsonb WHERE id=$1`,
            [legacyContinuation.id]);
        const legacyClaim=await f.queue.claim();
        assert.equal(legacyClaim?.id,legacyContinuation.id,
            'a failed legacy head must not freeze the pending legacy sender queue');
        assert.equal((await f.queue.diagnostics()).blocked_successors,0);
        console.log('PASS: failed legacy route heads no longer strand pending legacy packets.');

        await f.clear();
        // One bad destination must not suppress another destination or archive.
        let badCalls = 0, goodCalls = 0;
        const { routeUserOutput } = require('../lib/outpipes/router');
        axios.post = async url => {
            if (url.includes('/bad')) { badCalls++; throw Error('unknown-send fixture'); }
            goodCalls++; return { data: { id: 'healthy' } };
        };
        const admission = await f.queue.enqueue(f.item(bookA, 'user', 'two mirrors'));
        let row = (await f.pool.query("SELECT * FROM core.message_queue WHERE id=$1", [admission.id])).rows[0];
        row.delivery_state = { flow: 2, phase: 'deliver', entry: { book: `${f.tenant}:${bookA}`, tenant: f.tenant, index: row.id } };
        // Use a claimed row for the real receipt writes.
        await f.pool.query("UPDATE core.message_queue SET delivery_state=$2 WHERE id=$1", [row.id,row.delivery_state]);
        row = await f.queue.claim();
        const send = () => routeUserOutput({ text: 'two mirrors' }, {}, {
            fractal_id: bookA, outpipes_user: [
                { type: 'discord', url: 'https://discord.invalid/bad' },
                { type: 'discord', url: 'https://discord.invalid/good' }
            ]
        });
        await assert.rejects(f.queue.run(row, send), /unknown-send/);
        await f.queue.retry(row, Error('unknown'));
        assert.equal(goodCalls, 1);
        assert.equal(badCalls, 1);
        assert.equal((await f.pool.query("SELECT status FROM core.message_queue WHERE id=$1", [row.id])).rows[0].status, 'failed');
        // Quarantined uncertainty does not block another user in the same book.
        const next = await f.queue.enqueue(f.item(bookA, 'other-user', 'after unknown'));
        const following = await f.queue.claim();
        assert.equal(following.id, next.id);
        await f.queue.finish(following);
        console.log('PASS: unknown send quarantined without duplicates; healthy mirror and same-book successor continue.');

        // A real 429 is safely retryable and publishes a shared destination
        // cooldown across instances, without holding the global worker lease.
        await f.clear();
        axios.post = async () => { throw Object.assign(rejected(429), { response: { status: 429, data: { retry_after: 60 } } }); };
        await f.queue.enqueue(f.item(bookA, 'rate-user', 'rate limited'));
        row = await f.queue.claim();
        row.delivery_state = { flow: 2, phase: 'deliver' };
        await assert.rejects(f.queue.run(row, () => deliveryContext.getStore().deliver('rate',
            () => axios.post('fixture'), { destination: 'discord:fixture' })));
        assert.ok(row.delivery_state.cooldowns['discord:fixture']);
        assert.equal(row.delivery_state.deliveries.rate.state, 'rejected',
            'an explicit rejection is recorded as known non-delivery, not an uncertain send');
        await f.queue.retry(row, Object.assign(rejected(429), { retryAfterMs: 60000 }));
        const retained = (await f.pool.query("SELECT * FROM core.message_queue WHERE id=$1", [row.id])).rows[0];
        assert.equal(retained.status, 'pending');
        assert.equal(retained.lease_token, null);
        console.log('PASS: 429 retains retry deadline, shared cooldown and releases capacity.');

        await f.clear();
        // Reservations are serialized across clients, not merely capped in RAM.
        await f.queue.enqueue(f.item(bookA, 'quota-owner', 'quota'));
        let owner = await f.queue.claim();
        await f.queue.checkpoint(owner, { flow:2,phase:'prepare',entry:{tenant:f.tenant,book:`${f.tenant}:${bookA}`},
            staged:{state:'reserved',tenant:f.tenant,bytes:256*1024*1024-25*1024*1024} });
        await f.pool.query("UPDATE core.message_queue SET status='failed',lease_token=NULL,lease_until=NULL WHERE id=$1",[owner.id]);
        await f.queue.enqueue(f.item(bookA,'quota-a','a'));
        await f.queue.enqueue(f.item(bookA,'quota-b','b'));
        const contenders=[await f.queue.claim(),await f.queue.claim()];
        for(const c of contenders) await f.queue.checkpoint(c,{flow:2,phase:'prepare',entry:{tenant:f.tenant,book:`${f.tenant}:${bookA}`}});
        const reservations=await Promise.allSettled(contenders.map(c=>f.staging.reserve(c,f.tenant)));
        assert.equal(reservations.filter(r=>r.status==='fulfilled').length,1);
        assert.equal(reservations.find(r=>r.status==='rejected').reason.code,'INPIPE_STAGING_CAPACITY');
        const blocked=contenders[reservations.findIndex(r=>r.status==='rejected')];
        await f.pool.query(`UPDATE core.message_queue SET delivery_state=jsonb_set(delivery_state,'{staged,bytes}',$2)
            WHERE id=$1`,[owner.id,JSON.stringify(1024*1024*1024)]);
        await assert.rejects(f.staging.reserve(blocked,f.tenant),{code:'INPIPE_STAGING_CAPACITY'});
        assert.equal(f.objects.size,0,'quota rejection precedes source allocation/upload');
        console.log('PASS: concurrent tenant/global reservations cannot overrun storage quotas.');

        await f.clear();
        await f.queue.enqueue(f.item(bookA,'receipt-user','receipt uncertainty'));
        row=await f.queue.claim(); row.delivery_state={flow:2,phase:'deliver'};
        const checkpoint=f.queue.checkpoint.bind(f.queue);
        let publications=0;
        f.queue.checkpoint=async (claimed,state)=>{
            if(state.deliveries?.receipt?.state==='done') throw Object.assign(Error('fixture lost receipt write'),{code:'FIXTURE_RECEIPT_WRITE'});
            return checkpoint(claimed,state);
        };
        await assert.rejects(f.queue.run(row,()=>deliveryContext.getStore().deliver('receipt',async()=>{
            publications++;return{data:{id:'remote-receipt'}};
        },{requireReceipt:true})),/lost receipt/);
        f.queue.checkpoint=checkpoint;
        await f.queue.retry(row,Error('receipt write failed'));
        assert.equal(publications,1);
        assert.equal((await f.pool.query('SELECT status FROM core.message_queue WHERE id=$1',[row.id])).rows[0].status,'failed');
        assert.equal(await new OrderedInpipe(f.pool).claim(),null);
        // Escalation is independently durable even if no retry becomes eligible.
        await f.pool.query(`UPDATE core.message_queue SET status='pending',
            payload=jsonb_set(payload,'{acceptance,at}',to_jsonb((NOW()-INTERVAL '31 minutes')::text)),
            delivery_state=jsonb_set(delivery_state,'{recoveryDeadline}',to_jsonb((NOW()-INTERVAL '1 minute')::text)),
            next_attempt_at=NOW()+INTERVAL '1 hour' WHERE id=$1`,[row.id]);
        await f.queue.escalate();
        const overdue=(await f.pool.query('SELECT * FROM core.message_queue WHERE id=$1',[row.id])).rows[0];
        assert.equal(overdue.status,'failed');
        assert.equal(overdue.delivery_state.escalated,true);
        assert.equal(overdue.delivery_state.disposition,'unconfirmed');
        console.log('PASS: lost receipt writes quarantine without replay; persisted acceptance drives overdue escalation.');

        await f.clear();
        for(let i=1;i<=7;i++) await f.queue.enqueue(f.item(bookA,'timeout-user',String(i),i===3));
        const realTimers=f.queue.timers, realRun=f.queue.run.bind(f.queue), scheduled=new Map();
        let timerId=0, timerOwner, enterThird, thirdSends=0;
        const enteredThird=new Promise(resolve=>{enterThird=resolve;});
        const order=[];
        f.queue.timers={
            setTimeout(fn,ms) { scheduled.set(++timerId,{fn,owner:timerOwner,ms});return timerId; },
            clearTimeout(id) { scheduled.delete(id); }
        };
        f.queue.run=(claimed,work)=>{timerOwner=claimed.id;return realRun(claimed,work);};
        axios.post=async (url,payload,options)=>{
            const text=bodyOf(payload).embeds?.[0]?.description;
            if(text==='3') {
                thirdSends++; enterThird();
                await new Promise((resolve,reject)=>options.signal.addEventListener('abort',
                    ()=>reject(Object.assign(Error('fixture timed-out send'),{code:'ERR_CANCELED'})),{once:true}));
            }
            order.push(text); return{data:{id:`timeout-receipt-${text}`,attachments:[]}};
        };
        try {
            const draining=f.drain(channel);
            await Promise.race([enteredThird,draining.then(()=>{throw Error('Third send never entered');})]);
            const thirdTimer=[...scheduled.values()].filter(t=>t.owner===3 && t.ms===ATTEMPT_MS);
            assert.equal(thirdTimer.length,1);
            // Advance ONLY the coordinator's hard cap: PostgreSQL and sockets
            // retain real clocks; stage timers remain independent.
            thirdTimer[0].fn();
            await draining;
            await new Promise(resolve=>setImmediate(resolve));
            assert.deepEqual(order,['1','2','4','5','6','7']);
        } finally { f.queue.timers=realTimers; f.queue.run=realRun; }
        await f.pool.query("UPDATE core.message_queue SET next_attempt_at=NOW() WHERE id=3 AND status='pending'");
        await f.drain(channel);
        assert.equal(thirdSends,1,'a timed-out publication must not be replayed');
        const timed=(await f.pool.query("SELECT * FROM core.message_queue WHERE id=3")).rows[0];
        assert.equal(timed.delivery_state.gap,true);
        assert.equal(timed.delivery_state.disposition,'unconfirmed');
        assert.equal(timed.delivery_state.entry.index,3);
        assert.equal(timed.delivery_state.staged.state,'ready','overflow bytes survive the timed-out book upload');
        console.log('PASS: controlled packet deadline releases #4–#7; uncertain #3 is not replayed.');
    } finally { axios.post = post; await f.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
