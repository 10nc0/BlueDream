'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { PlaygroundStream, cleanAnswer } = require('../public/js/playground-stream');
const { stripConfidenceMetadataLines } = require('../utils/confidence-metadata');
const frame = data => `data: ${JSON.stringify(data)}\r\n\r\n`;
const setup = () => {
    const events = [];
    return { events, stream: new PlaygroundStream(event => events.push(event)) };
};
const send = (stream, ...events) => stream.push(Buffer.from(events.map(frame).join('')));

test('split UTF-8, CRLF, multiline data and terminal frame without newline remain intact', () => {
    const { stream, events } = setup();
    const input = ': heartbeat\r\n\r\n' +
        'data: {"type":"token",\r\ndata: "content":"Hello 猫\\nSecond paragraph"}\r\n\r\n' +
        'data:{"type":"done","fullContent":"Authoritative 猫 answer"}';
    for (const byte of Buffer.from(input)) stream.push(Uint8Array.of(byte));
    stream.finish();
    assert.equal(events.find(event => event.type === 'content').content, 'Hello 猫\nSecond paragraph');
    assert.equal(events.at(-1).fullContent, 'Authoritative 猫 answer');
});

test('final tokens replace a draft; final answer and audit are emitted exactly once', () => {
    const { stream, events } = setup();
    send(stream,
        { type: 'draft', answerId: 'a' },
        { type: 'draft-token', answerId: 'wrong', content: 'stale' },
        { type: 'draft-token', answerId: 'a', content: 'Old draft' },
        { type: 'token', content: 'New ' },
        { type: 'draft-token', answerId: 'a', content: 'late draft' },
        { type: 'token', content: 'answer' },
        { type: 'audit', answerId: 'wrong', audit: { badge: 'refused' } },
        { type: 'audit', answerId: 'a', audit: { badge: 'verified', confidence: 80 } },
        { type: 'done', answerId: 'wrong', fullContent: 'wrong answer' },
        { type: 'done', answerId: 'a', fullContent: 'Corrected final\nConfidence: 80%', replacesDraft: true, corrected: true },
        { type: 'done', fullContent: 'duplicate' });
    stream.finish();
    assert.deepEqual(events.filter(event => event.type === 'content').map(event => event.content),
        ['', 'Old draft', 'New ', 'New answer']);
    assert.equal(events.filter(event => event.type === 'done').length, 1);
    assert.equal(events.at(-1).fullContent, 'Corrected final');
    assert.equal(events.at(-1).audit.badge, 'verified');
    assert.equal(events.at(-1).audit.confidence, 80);
});

test('a new draft resets old content and identical draft announcements do not duplicate it', () => {
    const { stream, events } = setup();
    send(stream, { type: 'draft', answerId: 'a' }, { type: 'draft-token', answerId: 'a', content: 'old' },
        { type: 'audit', answerId: 'a', audit: { badge: 'verified' } },
        { type: 'draft', answerId: 'b' }, { type: 'draft', answerId: 'b' },
        { type: 'draft-token', answerId: 'a', content: 'stale' },
        { type: 'draft-token', answerId: 'b', content: 'new' },
        { type: 'done', answerId: 'b', fullContent: '' });
    assert.equal(events.at(-1).fullContent, ''); // Never resurrect a rejected draft.
    assert.equal(events.at(-1).audit, null);
    assert.equal(events.filter(event => event.type === 'draft').length, 2);
});

test('EOF without application completion never saves even an audited non-draft answer', () => {
    for (const draft of [false, true]) {
        const { stream, events } = setup();
        if (draft) send(stream, { type: 'draft', answerId: 'a' });
        send(stream, { type: draft ? 'draft-token' : 'token', answerId: 'a', content: 'partial' },
            { type: 'audit', audit: { badge: 'verified' } });
        stream.push(Buffer.from('data: [DONE]\n\n'));
        assert.throws(() => stream.finish(), { code: 'PLAYGROUND_STREAM_INCOMPLETE' });
        assert.equal(events.some(event => event.type === 'done'), false);
    }
});

test('server errors terminate once and ignore later success frames or transport noise', () => {
    const { stream, events } = setup();
    send(stream, { type: 'token', content: 'partial' }, { type: 'error', message: 'Unavailable' },
        { type: 'done', fullContent: 'late' });
    stream.push(Buffer.from('data: invalid\n\n'));
    stream.finish();
    assert.equal(events.at(-1).type, 'error');
    assert.equal(events.filter(event => event.type === 'error').length, 1);
});

test('malformed JSON, invalid UTF-8 and oversized frames fail rather than silently dropping content', () => {
    assert.throws(() => setup().stream.push(Buffer.from('data: invalid\n\n')), SyntaxError);
    assert.throws(() => setup().stream.push(Uint8Array.of(0xff)), TypeError);
    assert.throws(() => setup().stream.push(Buffer.from('data:' + 'x'.repeat(1024 * 1024))), /too large/);
    const { stream } = setup();
    assert.throws(() => {
        for (let n = 0; n < 20; n++) stream.push(Buffer.from('data:' + 'x'.repeat(65536) + '\n'));
    }, /too large/);
});

test('confidence metadata disappears, while prose and fenced examples are preserved', () => {
    for (const line of [
        '**Confidence:** 100%',
        '**Confidence: 80%**',
        'Confidence: 95.5%',
        '__Confidence:__ 80%',
        'Confidence: %95',
        '**Confidence:** %95'
    ]) {
        assert.equal(cleanAnswer('Hello\n' + line + '\nGoodbye'), 'Hello\nGoodbye');
    }
    const ordinary = 'A 95% confidence interval.\n```text\nConfidence: 95%\n```\nConfidence: ask an expert.';
    assert.equal(cleanAnswer(ordinary), ordinary);
    const nested = '````text\n```example\nConfidence: 95%\n```\n````';
    assert.equal(cleanAnswer(nested), nested);
    const { stream, events } = setup();
    for (const content of ['Hello\n', '**Confi', 'dence:** ', '100', '%']) send(stream, { type: 'token', content });
    send(stream, { type: 'done', fullContent: 'Hello\n**Confidence:** 100%' });
    assert(events.filter(event => event.type === 'content').every(event => !/Conf|100/.test(event.content)));
    assert.equal(events.at(-1).fullContent, 'Hello');
    const prefixPercent = setup();
    send(prefixPercent.stream, { type: 'done', fullContent: 'Hello\nConfidence: %95' });
    assert.equal(prefixPercent.events.at(-1).fullContent, 'Hello');
});

test('server answer formatting removes confidence footers before the API response', () => {
    const answer = 'Answer\nConfidence: %95\n**Confidence: 95%**\n```text\nConfidence: 95%\n```';
    const cleaned = stripConfidenceMetadataLines(answer);
    assert(!cleaned.includes('Confidence: %95'));
    assert(!cleaned.includes('**Confidence: 95%**'));
    assert.match(cleaned, /```text\nConfidence: 95%\n```/);
});

test('confidence appears beside the verdict inside the single badge', () => {
    const source = fs.readFileSync(require.resolve('../public/js/playground.js'), 'utf8');
    const badgeSource = source.slice(source.indexOf('function createAuditBadge('),
        source.indexOf('// ── Sources footer helpers'));
    const context = {
        document: {
            createElement: () => ({
                style: {},
                children: [],
                appendChild(child) { this.children.push(child); }
            })
        }
    };
    vm.createContext(context);
    vm.runInContext(`${badgeSource}; this.createAuditBadge = createAuditBadge;`, context);
    const badge = context.createAuditBadge({ badge: 'verified', confidence: 95 });
    assert.deepEqual(Array.from(badge.children, child => child.textContent), ['🟢', 'Verified', '(95%)']);
    assert.match(badge.title, /Confidence: 95%/);

    const noConfidence = context.createAuditBadge({ badge: 'unverified', confidence: null });
    assert.equal(noConfidence.children[2].textContent, '(—)');
});

test('the pending badge occupies layout space and bubbles cannot shrink over each other', () => {
    const html = fs.readFileSync(require.resolve('../public/playground.html'), 'utf8');
    const pending = html.match(/\.audit-badge-placeholder\s*\{([^}]+)\}/)[1];
    assert(!/height\s*:\s*0/.test(pending));
    assert.match(html, /\.audit-badge-placeholder:empty\s*\{\s*display:\s*none/);
    assert.match(html.match(/\.message\s*\{([^}]+)\}/)[1], /flex-shrink:\s*0/);
});

test('actual send handler ignores a non-cancelling old transport without resetting the next request', async () => {
    const source = fs.readFileSync(require.resolve('../public/js/playground.js'), 'utf8');
    const handler = source.slice(source.indexOf('async function sendMessage('),
        source.indexOf('// Clear history handler'));
    const readers = Array.from({ length: 3 }, () => ({
        read() { return new Promise(resolve => { this.deliver = events => resolve({
            done: false, value: Buffer.from(events.map(frame).join(''))
        }); }); },
        async cancel() { this.cancelled = true; },
        releaseLock() {}
    }));
    const removed = [], completed = [];
    let currentReader = 0, bubbles = 0;
    const context = {
        Event, AbortController, console, requestGeneration: 0, isProcessing: false,
        activeAbortController: null, _warmupPoller: null, _origSendBtnText: 'Send',
        messageInput: { value: 'hello', style: {}, blur() {}, focus() {} },
        sendBtn: { classList: { add() {}, remove() {} } },
        attachments: [], cachedFileHashes: [], conversationHistory: [], urlFetchHint: null,
        PlaygroundResponse: { PlaygroundStream, cleanAnswer },
        addMessage() {}, saveConversationHistory() {}, clearAllAttachments() {},
        pickOpeningFrame() {}, startOrbClock() {}, stopOrbClock() {},
        addStreamingMessage: () => ({ id: ++bubbles }),
        updateStreamingContent() {},
        teardownStreamingMessage: bubble => removed.push(bubble.id),
        finalizeStreamingMessage: (content, audit, bubble) => completed.push({ content, id: bubble.id }),
        setTimeout() {},
        fetch: async () => ({ ok: true, body: { getReader: () => readers[currentReader++] } })
    };
    vm.createContext(context);
    vm.runInContext(handler, context);
    const tick = () => new Promise(setImmediate);
    const old = context.sendMessage();
    await tick();
    // Reproduce New Chat's local invalidation; transport deliberately ignores abort.
    context.requestGeneration++;
    context.activeAbortController.abort();
    context.activeAbortController = null;
    context.isProcessing = false;
    context.conversationHistory = [];
    context.messageInput.value = 'fresh hello';
    const fresh = context.sendMessage();
    await tick();
    const freshController = context.activeAbortController;
    readers[0].deliver([{ type: 'done', fullContent: 'STALE' }]);
    await old;
    assert.equal(context.activeAbortController, freshController);
    assert.equal(context.isProcessing, true);
    assert.deepEqual(removed, [1]);
    assert.deepEqual(completed, []);
    readers[1].deliver([{ type: 'done', fullContent: 'Fresh' }]);
    await fresh;
    assert.deepEqual(completed, [{ content: 'Fresh', id: 2 }]);
    assert.equal(context.conversationHistory.at(-1).content, 'Fresh');
    assert.equal(context.isProcessing, false);
    // Stop must also remove its own bubble if the transport delivers after abort.
    context.messageInput.value = 'stop this';
    const stopped = context.sendMessage();
    await tick();
    context.activeAbortController.abort();
    readers[2].deliver([{ type: 'done', fullContent: 'STOPPED' }]);
    await stopped;
    assert.deepEqual(removed, [1, 3]);
    assert.equal(completed.length, 1);
    assert.equal(context.isProcessing, false);
    assert.equal(context.sendBtn.disabled, false);
});

test('a delayed warmup response cannot resume an old chat or cancel a newer poller', async () => {
    const source = fs.readFileSync(require.resolve('../public/js/playground.js'), 'utf8');
    const handler = source.slice(source.indexOf('function _startWarmupPolling('),
        source.indexOf('async function sendMessage('));
    let poll, finishFetch, resumes = 0, clears = 0;
    const context = {
        requestGeneration: 1, _warmupPoller: null, document: { getElementById: () => null },
        Date, WARMUP_TOTAL_TIMEOUT_MS: 10000, WARMUP_POLL_INTERVAL_MS: 50,
        sendBtn: {}, setInterval: callback => { poll = callback; return 1; },
        fetch: () => new Promise(resolve => { finishFetch = resolve; }),
        _clearWarmupPoller: () => { clears++; }, _resendAfterWarmup: () => { resumes++; }
    };
    vm.createContext(context);
    vm.runInContext(handler, context);
    context._startWarmupPolling({});
    const pending = poll();
    context.requestGeneration++;
    context._warmupPoller = 2;
    finishFetch({ ok: true });
    await pending;
    assert.equal(resumes, 0);
    assert.equal(clears, 0);
    assert.equal(context._warmupPoller, 2);
});
