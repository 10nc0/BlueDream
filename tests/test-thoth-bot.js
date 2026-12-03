'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { createHash } = require('node:crypto');
const fixtureBytes = Buffer.from('video-fixture-42');
const fixtureDigest = createHash('sha256').update(fixtureBytes).digest('hex');
const readFixtureAttachment = async () => ({ buffer: fixtureBytes });
const bots = [
    ['Hermes', 'HERMES_TOKEN', require('../bots/hermes-bot')],
    ['Thoth', 'THOTH_TOKEN', require('../bots/thoth-bot')],
    ['Idris', 'IDRIS_AI_LOG_TOKEN', require('../bots/idris-bot')],
    ['Horus', 'HORUS_AI_LOG_TOKEN', require('../bots/horus-bot')]
];
for (const [, key] of bots) process.env[key] = 'isolated-discord-test-token';
process.env.NYAN_AUDIT_WEBHOOK_URL = 'https://fixture.invalid/webhook';

class FakeClient extends EventEmitter {
    static clients = [];
    constructor() {
        super();
        this.user = null;
        this.destroyed = false;
        FakeClient.clients.push(this);
    }
    login(token) {
        assert.equal(token, 'isolated-discord-test-token');
        return new Promise((resolve, reject) => { this.finishLogin = resolve; this.failLogin = reject; });
    }
    async destroy() { this.destroyed = true; }
}

function initializeWithFakeClient(bot, setupTimers = () => {}) {
    const load = Module._load;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    let timeoutHandler;
    global.setTimeout = (fn, ms, ...args) => {
        if (ms === 30000) { timeoutHandler = fn; return { thothTimeout: true }; }
        return originalSetTimeout(fn, ms, ...args);
    };
    global.clearTimeout = timer => {
        if (timer?.thothTimeout) return;
        originalClearTimeout(timer);
    };
    Module._load = function(request, parent, isMain) {
        if (request === 'discord.js') return {
            Client: FakeClient,
            GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4 }
        };
        return load.call(this, request, parent, isMain);
    };
    let pending;
    let testData;
    try { pending = bot.initialize(); }
    finally {
        Module._load = load;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
    }
    testData = setupTimers(() => timeoutHandler);
    return { pending, timeout: () => timeoutHandler?.(), testData };
}

for (const [name, , Bot] of bots) {
test(`${name}: timeout destroys the failed client and late readiness cannot poison reconnect`, async () => {
    FakeClient.clients = [];
    const bot = new Bot();
    const { pending, timeout, testData: duplicateCall } = initializeWithFakeClient(bot, getTimeout => {
        const duplicateCall = bot.initialize();
        assert.equal(bot.client, FakeClient.clients[0]);
        assert.equal(bot.client.listenerCount('clientReady'), 1);
        assert.equal(typeof getTimeout(), 'function');
        assert.equal(bot.isReady(), false);
        assert.ok(duplicateCall instanceof Promise);
        return duplicateCall;
    });
    const failedClient = FakeClient.clients[0];
    timeout();
    await assert.rejects(pending, /login timeout/);
    await assert.rejects(duplicateCall, /login timeout/);
    assert.equal(failedClient.destroyed, true);
    assert.equal(failedClient.listenerCount('clientReady'), 0);
    failedClient.emit('clientReady');
    assert.equal(bot.client, null);
    assert.equal(bot.isReady(), false);

    const reconnect = initializeWithFakeClient(bot);
    const currentClient = FakeClient.clients[1];
    failedClient.emit('clientReady');
    assert.equal(bot.client, currentClient);
    assert.equal(bot.isReady(), false);
    currentClient.user = { tag: 'thoth#0001' };
    currentClient.emit('clientReady');
    await reconnect.pending;
    assert.equal(bot.client, currentClient);
    assert.equal(bot.isReady(), true);
});

test(`${name}: shutdown invalidates an initializing client before late readiness`, async () => {
    FakeClient.clients = [];
    const bot = new Bot();
    const { pending } = initializeWithFakeClient(bot);
    const client = FakeClient.clients[0];
    const shutdown = bot.shutdown();
    client.user = { tag: 'thoth#0001' };
    client.emit('clientReady');
    await shutdown;
    await assert.rejects(pending, /client replaced/);
    assert.equal(client.destroyed, true);
    assert.equal(client.listenerCount('clientReady'), 0);
    assert.equal(bot.client, null);
    assert.equal(bot.isReady(), false);
});

test(`${name}: login resolving cannot mark the client ready before clientReady`, async () => {
    FakeClient.clients = [];
    const bot = new Bot();
    const { pending } = initializeWithFakeClient(bot);
    const client = FakeClient.clients[0];
    let settled = false;
    pending.then(() => { settled = true; });
    client.finishLogin();
    await Promise.resolve();
    assert.equal(bot.isReady(), false);
    assert.equal(settled, false);
    client.user = { tag: 'thoth#0001' };
    client.emit('clientReady');
    await pending;
    assert.equal(bot.isReady(), true);
});

test(`${name}: login rejection cleans up listeners and the failed client`, async () => {
    FakeClient.clients = [];
    const bot = new Bot();
    const { pending } = initializeWithFakeClient(bot);
    const client = FakeClient.clients[0];
    client.failLogin(new Error('fixture login failure'));
    await assert.rejects(pending, /fixture login failure/);
    assert.equal(client.destroyed, true);
    assert.equal(client.listenerCount('clientReady'), 0);
    assert.equal(bot.client, null);
    assert.equal(bot.isReady(), false);
});
test(`${name}: ready without an identity is rejected without a process crash`, async () => {
    FakeClient.clients = [];
    const bot = new Bot();
    const { pending } = initializeWithFakeClient(bot);
    const client = FakeClient.clients[0];
    client.emit('clientReady');
    await assert.rejects(pending, /without identity/);
    assert.equal(client.destroyed, true);
    assert.equal(bot.isReady(), false);
    client.emit('clientReady');
});

test(`${name}: timeout cleanup owns late errors from the abandoned gateway socket`, async () => {
    FakeClient.clients = [];
    const bot = new Bot();
    const { pending, timeout } = initializeWithFakeClient(bot);
    const client = FakeClient.clients[0];
    const socket = new EventEmitter();
    socket.readyState = 0;
    socket.terminate = () => {
        socket.readyState = 3;
        socket.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
        socket.emit('close');
    };
    client.ws = { _ws: { strategy: { shards: new Map([[0, { connection: socket }]]) } } };
    timeout();
    await assert.rejects(pending, { code: 'DISCORD_LOGIN_TIMEOUT' });
    assert.equal(client.destroyed, true);
    assert.equal(socket.readyState, 3, 'orphaned connecting socket was terminated');
    assert.equal(socket.listenerCount('error'), 0, 'cleanup handler released after close');
    assert.equal(bot.client, null);
    assert.equal(bot.isReady(), false);
});
}

test('Thoth reconciliation accepts one exact publisher, marker, and attachment match', async () => {
    const ThothBot = require('../bots/thoth-bot');
    const bot = new ThothBot({ fetchAttachmentBytes: readFixtureAttachment });
    const timestamp = Date.now() - 120_000;
    const message = {
        id: '200000000000000001', createdTimestamp: timestamp + 1000,
        author: { id: '100000000000000001' }, webhookId: null,
        content: 'Entry #8\nRef: acceptance-8\nbody', embeds: [], attachments: new Map([['file', {
            id: '300000000000000001', name: 'clip.mp4', size: fixtureBytes.length,
            contentType: 'video/mp4', url: 'https://cdn.discordapp.com/fixture'
        }]])
    };
    bot.ready = true;
    bot.client = { channels: { fetch: async () => ({
        isThread: () => true,
        messages: { fetch: async () => new Map([[message.id, message]]) }
    }) } };
    const result = await bot.reconcileMessages({
        threadId: '400000000000000001', marker: 'Entry #8',
        reference: 'acceptance-8',
        attemptStartedAt: new Date(timestamp).toISOString(),
        transportSettledAt: new Date(timestamp + 70_000).toISOString(),
        transportTimeoutMs: 60_000,
        settleGraceMs: 15_000,
        expectedPublisherId: '100000000000000001',
        attachment: [{ filename: 'clip.mp4', bytes: fixtureBytes.length,
            contentType: 'video/mp4', sha256: fixtureDigest }]
    });
    assert.equal(result.state, 'found');
    assert.equal(result.receipt.attachment.id, '300000000000000001');
});

test('Thoth matches label-only posts and rejects a post carrying a different legacy Ref', async () => {
    const ThothBot = require('../bots/thoth-bot');
    const bot = new ThothBot({ fetchAttachmentBytes: readFixtureAttachment });
    const timestamp = Date.now() - 120_000;
    let content;
    bot.ready = true;
    bot.client = { channels: { fetch: async () => ({
        isThread: () => true,
        messages: { fetch: async () => new Map([['200000000000000009', {
            id: '200000000000000009', createdTimestamp: timestamp + 1000,
            author: { id: '100000000000000001' }, webhookId: null, content, embeds: [], attachments: new Map()
        }]]) }
    }) } };
    const read = () => bot.reconcileMessages({
        threadId: '400000000000000001', marker: 'Entry #9', reference: 'acceptance-9',
        attemptStartedAt: new Date(timestamp).toISOString(),
        transportSettledAt: new Date(timestamp + 70_000).toISOString(),
        transportTimeoutMs: 60_000, settleGraceMs: 15_000,
        expectedPublisherId: '100000000000000001'
    });
    content = 'Entry #9\nbody';
    assert.equal((await read()).state, 'found', 'the visible label alone identifies a new post');
    content = 'Entry #9\nRef: acceptance-other\nbody';
    assert.notEqual((await read()).state, 'found', 'an older post with another reference is not this entry');
    content = 'note\nEntry #9\nbody';
    assert.notEqual((await read()).state, 'found', 'the label must head the post');
});

test('Thoth scans newer messages even when the page also contains older history', async () => {
    const ThothBot = require('../bots/thoth-bot');
    const bot = new ThothBot({ fetchAttachmentBytes: readFixtureAttachment });
    const started = Date.now() - 120_000;
    const messages = new Map(Array.from({ length: 100 }, (_, i) => {
        const message = {
            id: String(500 - i), createdTimestamp: started - 10_000 + i * 1_000,
            author: { id: '100000000000000001' }, content: 'unrelated',
            embeds: [], attachments: new Map()
        };
        if (i === 20) Object.assign(message, {
            createdTimestamp: started + 1_000,
            content: 'Entry #10\nRef: acceptance-10\nbody',
            attachments: new Map([['file', { id: '300000000000000010', name: 'video.mp4',
                size: fixtureBytes.length, contentType: 'video/mp4', url: 'https://cdn.discordapp.com/fixture' }]])
        });
        return [message.id, message];
    }));
    bot.ready = true;
    bot.client = { channels: { fetch: async () => ({
        isThread: () => true, messages: { fetch: async () => messages }
    }) } };
    const result = await bot.reconcileMessages({
        threadId: '400000000000000001', marker: 'Entry #10', reference: 'acceptance-10',
        attemptStartedAt: new Date(started).toISOString(),
        transportSettledAt: new Date(started + 70_000).toISOString(),
        transportTimeoutMs: 60_000, settleGraceMs: 15_000,
        expectedPublisherId: '100000000000000001',
        attachment: [{ filename: 'video.mp4', bytes: fixtureBytes.length,
            contentType: 'video/mp4', sha256: fixtureDigest }]
    });
    assert.equal(result.state, 'found');
    assert.equal(result.receipt.id, '480');
});

test('Thoth rejects wrong publishers and keeps attachment or duplicate ambiguity unresolved', async () => {
    const ThothBot = require('../bots/thoth-bot');
    let readBytes = fixtureBytes;
    const bot = new ThothBot({ fetchAttachmentBytes: async () => ({ buffer: readBytes }) });
    const started = Date.now() - 120_000;
    const expected = '100000000000000001';
    const message = (id, author, fileId = '300000000000000010') => ({
        id, createdTimestamp: started + 1_000,
        author: { id: author }, webhookId: null,
        content: 'Entry #11\nRef: acceptance-11\nbody', embeds: [],
        attachments: new Map([['file', { id: fileId, name: 'video.mp4',
            size: fixtureBytes.length, contentType: 'video/mp4', url: 'https://cdn.discordapp.com/fixture' }]])
    });
    const options = {
        threadId: '400000000000000001', marker: 'Entry #11', reference: 'acceptance-11',
        attemptStartedAt: new Date(started).toISOString(),
        transportSettledAt: new Date(started + 70_000).toISOString(),
        transportTimeoutMs: 60_000, settleGraceMs: 15_000,
        expectedPublisherId: expected,
        attachment: [{ filename: 'video.mp4', bytes: fixtureBytes.length,
            contentType: 'video/mp4', sha256: fixtureDigest }]
    };
    const setMessages = messages => {
        bot.ready = true;
        bot.client = { channels: { fetch: async () => ({
            isThread: () => true, messages: { fetch: async () => new Map(messages.map(item => [item.id, item])) }
        }) } };
    };
    setMessages([message('200000000000000011', '100000000000000099')]);
    assert.equal((await bot.reconcileMessages(options)).state, 'absent',
        'a complete read from the wrong publisher cannot confirm the entry');
    readBytes = Buffer.from('different attachment bytes');
    setMessages([message('200000000000000012', expected, '300000000000000099')]);
    assert.equal((await bot.reconcileMessages(options)).reason, 'attachment_mismatch');
    readBytes = fixtureBytes;
    setMessages([
        message('200000000000000013', expected),
        message('200000000000000014', expected)
    ]);
    assert.equal((await bot.reconcileMessages(options)).reason, 'multiple_matches');
});

test('Thoth never calls an empty or incomplete history proof of absence', async () => {
    const ThothBot = require('../bots/thoth-bot');
    const bot = new ThothBot();
    bot.ready = true;
    bot.client = { channels: { fetch: async () => ({
        isThread: () => true, messages: { fetch: async () => new Map() }
    }) } };
    const options = {
        threadId: '400000000000000001', marker: 'Entry #9',
        reference: 'acceptance-9',
        attemptStartedAt: new Date(Date.now() - 120_000).toISOString(),
        transportSettledAt: new Date(Date.now() - 50_000).toISOString(),
        transportTimeoutMs: 60_000,
        settleGraceMs: 15_000,
        expectedPublisherId: '100000000000000001'
    };
    assert.equal((await bot.reconcileMessages(options)).state, 'inconclusive');
    const unsettled = await bot.reconcileMessages({
        ...options, attemptStartedAt: new Date(Date.now() - 10_000).toISOString(),
        transportSettledAt: new Date(Date.now() - 5_000).toISOString(),
        transportTimeoutMs: 60_000, settleGraceMs: 15_000
    });
    assert.equal(unsettled.reason, 'settle_window');

    const many = new Map(Array.from({ length: 100 }, (_, i) => [`${i}`, {
        id: String(500 - i), createdTimestamp: Date.now() - i * 100,
        author: { id: '100000000000000001' }, content: 'unrelated',
        embeds: [], attachments: new Map()
    }]));
    bot.client.channels.fetch = async () => ({
        isThread: () => true, messages: { fetch: async () => many }
    });
    assert.equal((await bot.reconcileMessages(options)).state, 'inconclusive');
});

test('shutdown safely aborts a real WebSocket stuck in an HTTP upgrade handshake', async () => {
    const http = require('node:http');
    const { once } = require('node:events');
    const WebSocket = require('ws');
    const { shutdownDiscordClient } = require('../lib/discord-client-lifecycle');
    const server = http.createServer();
    let peer;
    server.on('upgrade', (_req, socket) => { peer = socket; }); // Intentionally never completes the handshake.
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    const bot = { ready: false, client: {
        ws: { _ws: { strategy: { shards: new Map([[0, { connection: socket }]]) } } },
        async destroy() { socket.onerror = null; } // Installed SDK's CONNECTING cleanup path.
    } };
    try {
        await once(server, 'upgrade');
        const closed = new Promise(resolve => socket.once('close', resolve));
        await shutdownDiscordClient(bot, { info() {}, warn() {} }, 'Fixture');
        await closed;
        assert.equal(socket.readyState, WebSocket.CLOSED);
        assert.equal(bot.client, null);
    } finally {
        peer?.destroy();
        await new Promise(resolve => server.close(resolve));
    }
});

test('Thoth reference lookup reports found, absent only after the full window, and unknown otherwise', async () => {
    const ThothBot = require('../bots/thoth-bot');
    const bot = new ThothBot();
    const start = Date.now() - 3_600_000, end = start + 600_000;
    const at = (ms, content, embeds = []) => ({ id: String((BigInt(ms) - 1420070400000n) << 22n),
        createdTimestamp: ms, createdAt: new Date(ms), content, embeds });
    const history = [at(start + 1000, 'other'), at(start + 2000, '', [{ fields: [{ name: 'Ref', value: 'msg_ref_1234' }] }]),
        at(end + 1000, 'after window')];
    const queries = [];
    bot.ready = true;
    bot.client = { channels: { fetch: async id => {
        if (id === '500000000000000009') throw Object.assign(new Error('Missing Access'), { code: 50001 });
        return { messages: { fetch: async query => {
            queries.push(query);
            return new Map(history.filter(message => BigInt(message.id) > BigInt(query.after)).map(m => [m.id, m]));
        } } };
    } } };
    const window = { channelId: '500000000000000001', from: new Date(start).toISOString(), to: new Date(end).toISOString() };
    const found = await bot.findReference({ ...window, reference: 'msg_ref_1234' });
    assert.equal(found.state, 'found');
    assert.equal(found.messageId, history[1].id);
    assert.equal(BigInt(queries[0].after) >> 22n, BigInt(start) - 1420070400000n, 'reads from the window start');
    assert.equal((await bot.findReference({ ...window, reference: 'msg_ref_9999' })).state, 'absent');
    assert.deepEqual(await bot.findReference({ ...window, channelId: '500000000000000009', reference: 'msg_ref_9999' }),
        { state: 'unknown', reason: 'destination_unavailable' });
    assert.equal((await bot.findReference({ ...window, reference: 'short' })).state, 'unknown');
});
