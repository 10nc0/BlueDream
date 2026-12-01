'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const axios = require('axios');
const { execFileSync } = require('node:child_process');
const { fixture } = require('./helpers/flood-fixture');
const { OrderedInpipe, deliveryContext } = require('../lib/ordered-inpipe');

async function run() {
    const f = await fixture();
    const originalPost = axios.post;
    const video = Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom'),Buffer.alloc(64*1024-12)]);
    let liveMedia = 0, peakMedia = 0;
    const footprints = new Map();
    const track = buffer => {
        const id = deliveryContext.getStore().row.id;
        footprints.set(id, (footprints.get(id) || 0)+buffer.length);
        liveMedia += buffer.length; peakMedia = Math.max(peakMedia, liveMedia);
        return buffer;
    };
    const channel = { async downloadMedia() {
        return { buffer: track(Buffer.from(video)), contentType: 'video/mp4', filename: 'fixture.mp4' };
    } };
    const read = f.staging.read.bind(f.staging);
    f.staging.read = async (...args) => { const media = await read(...args); track(media.buffer); return media; };
    let arrivals = [], acceptedAt;
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => setTimeout(() => {
            arrivals.push(Date.now()-acceptedAt);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"id":"fixture-http-receipt"}');
        }, 25));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/sink`;
    axios.post = (destination, body, options) => originalPost(url, body, options);
    try {
        const books = await Promise.all(Array.from({ length: 20 }, (_, i) => f.book(i+1)));
        const beforeSource = execFileSync('git', ['show', 'HEAD:lib/ordered-inpipe.js'], { encoding: 'utf8' });
        const baseline = f.load('../../lib/ordered-inpipe', {
            'node:async_hooks': { AsyncLocalStorage: class { constructor() { return deliveryContext; } } }
        }, beforeSource);
        const baselineQueue = new baseline.OrderedInpipe(f.pool);
        const oldContext = baselineQueue.context.bind(baselineQueue);
        baselineQueue.context = row => {
            const context = oldContext(row);
            context.isolate = (_, work) => work();
            return context;
        };
        const results = [];
        for (const mode of ['before','after']) {
            await f.clear();
            global.gc?.();
            liveMedia = peakMedia = 0; footprints.clear();
            arrivals = []; acceptedAt = Date.now();
            const queue = mode === 'before' ? baselineQueue : new OrderedInpipe(f.pool);
            const packets = Array.from({ length: 600 }, (_, i) => {
                const sender = Math.floor(i/30), book = books[sender];
                const item=f.item(book, `sender-${sender}`, `entry-${i}`, i%3 === 0);
                if(i%30!==0) item.msg.joinCode=null;
                return item;
            });
            const acks = await Promise.all(packets.map(async item => {
                await queue.enqueue(item);
                return Date.now()-acceptedAt;
            }));
            const intakeMs = Date.now()-acceptedAt;
            let peakRss = process.memoryUsage().rss;
            const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 20);
            const start = Date.now(), instances = [queue, new OrderedInpipe(f.pool)];
            let done = 0;
            try {
                while (done < 600) {
                    const rows = (await Promise.all(Array.from({ length: mode === 'before' ? 2 : 4 },
                        (_, i) => (mode === 'before' ? queue : instances[i%2]).claim()))).filter(Boolean);
                    assert.ok(rows.length, `no eligible rows with ${done}/600 done`);
                    await Promise.all(rows.map(async row => { try {
                        if (mode === 'before') {
                            await queue.run(row, () => f.packet.processQueuedMessage(row.payload.msg,
                                row.payload.rawPayload, channel, f.deps, 'twilio'));
                            await queue.finish(row); done++;
                        } else if (await f.packet.processQueuePhase(queue, row, channel, f.deps)) {
                            await queue.finish(row); done++;
                        }
                    } finally {
                        liveMedia -= footprints.get(row.id) || 0; footprints.delete(row.id);
                    }
                    }));
                }
            } finally { clearInterval(sampler); }
            const drainMs = Date.now()-start;
            assert.equal(arrivals.length, 600);
            const p95 = values => [...values].sort((a,b) => a-b)[Math.floor(values.length*.95)];
            results.push({ mode, messages: done, intakeMs, ackP95Ms: p95(acks), drainMs,
                deliveryWaitP95Ms: p95(arrivals), messagesPerSecond: +(600000/drainMs).toFixed(1),
                oldestDeliveryWaitMs: Math.max(...arrivals),
                peakPrimaryMediaMiB: +(peakMedia/1024/1024).toFixed(3),
                dispositions: (await f.pool.query('SELECT status,COUNT(*)::int AS count FROM core.message_queue GROUP BY status')).rows,
                peakRssMiB: +(peakRss/1024/1024).toFixed(1) });
        }
        console.log(JSON.stringify({ workload: '20 senders × 30 entries (200 × 64KiB video fixtures), 20 books, fake HTTP sinks with 25ms latency, local real PostgreSQL; RSS includes in-process fake storage', results }, null, 2));
    } finally {
        await new Promise(resolve => server.close(resolve));
        axios.post = originalPost;
        await f.close();
    }
}
run().catch(error => { console.error(error); process.exitCode=1; });
