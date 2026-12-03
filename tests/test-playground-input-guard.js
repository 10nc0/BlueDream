'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const express = require('express');

const logger = { info() {}, debug() {}, error() {}, warn() {} };

function loadPlaygroundRoutes(stubs) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(require.resolve('../routes/nyan-ai/playground'), 'utf8'), {
        module,
        exports: module.exports,
        require: name => stubs[name] || (name === '../../lib/playground-input'
            ? require('../lib/playground-input')
            : name === 'node:crypto' ? require(name) : {}),
        process: { env: {} },
        console: logger,
        AbortController,
        AbortSignal,
        URL,
        Buffer,
        setTimeout,
        clearTimeout,
        Date
    }, { filename: 'routes/nyan-ai/playground.js' });
    return module.exports;
}

async function createHttpFixture() {
    const calls = {
        extraction: 0,
        documents: 0,
        transcription: 0,
        research: 0,
        capacity: 0,
        ingestion: 0,
        inference: 0
    };
    const events = [];
    const stubs = {
        'express-rate-limit': () => (req, res, next) => next(),
        './shared': {
            logger,
            orchestrator: {
                execute: async () => {
                    calls.inference++;
                    return { success: true, answer: 'Fixture answer', badge: 'unverified', fastPath: true };
                }
            },
            setupSSE: res => ({
                isClientDisconnected: () => false,
                sseStage: event => {
                    events.push(event);
                    res.write(`data: ${JSON.stringify(event)}\n\n`);
                },
                cleanup: () => res.end()
            }),
            fastStreamPersonality: async (res, answer) => {
                events.push({ type: 'done', fullContent: answer });
                res.end();
            }
        },
        './media': {
            normalizePhotoList: (photos, photo) => [
                ...(Array.isArray(photos) ? photos.filter(item => typeof item === 'string'
                    ? item.trim() : item?.data?.trim()).map(item => typeof item === 'string'
                    ? { name: 'photo', data: item } : item) : []),
                ...(photo?.trim() ? [{ name: 'photo', data: photo }] : [])
            ],
            normalizeDocList: (documents, document, documentName) => [
                ...(Array.isArray(documents) ? documents.filter(item => item?.data?.trim()) : []),
                ...(document?.trim() ? [{ name: documentName || 'document', data: document }] : [])
            ],
            collectAudioList: (audios, audio) => [
                ...(Array.isArray(audios) ? audios.filter(item => item?.data?.trim()) : []),
                ...(audio?.trim() ? [{ name: 'audio', data: audio }] : [])
            ],
            buildDocAttachmentMeta: () => null,
            extractZipAttachments: async zipData => {
                calls.extraction++;
                return zipData === 'valid-fixture-zip'
                    ? { photos: [], audios: [], documents: [{ name: 'fixture.txt', data: 'aGk=' }] }
                    : { photos: [], audios: [], documents: [] };
            },
            transcribeAudioList: async audioItems => {
                calls.transcription++;
                return audioItems.length > 0 ? ['Fixture audio question'] : [];
            },
            fetchUrlsFromMessage: async () => { calls.research++; }
        },
        '../../utils/doc-cache': { processAndCacheDocList: async () => { calls.documents++; } },
        '../../utils/attachment-ingestion': {
            AttachmentIngestion: { ingest: async () => { calls.ingestion++; return {}; } }
        },
        '../../utils/context-extractor': { recordInMemory() {} },
        '../../utils/preflight-router': { detectCompoundQuery: () => null },
        '../../lib/url-fetcher': { extractUrls: () => [] },
        '../../utils/url-anchor-store': { addAnchor() {}, tickAnchors() {}, clearAnchors() {} },
        '../../utils/playground-capacity': {
            recordActivity() {},
            consumeToken: async () => {
                calls.capacity++;
                return { allowed: true };
            }
        },
        '../../utils/playground-usage': { getAllUsageStats: () => ({}) },
        '../../lib/public-reader': {
            PublicReader: class {
                constructor({ signal }) { this.signal = signal; }
                async dispose() {}
            }
        },
        '../../lib/ai-errors': { publicAIError: error => ({ status: 500, code: 'INTERNAL', message: error.message }) }
    };
    const { registerPlaygroundRoutes } = loadPlaygroundRoutes(stubs);
    const app = express();
    app.use(express.json());
    registerPlaygroundRoutes(app, { middleware: { requireAuth: (req, res, next) => next() } });
    const server = await new Promise(resolve => {
        const listeningServer = app.listen(0, '127.0.0.1', () => resolve(listeningServer));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return {
        calls,
        events,
        async post(path, body) {
            return fetch(`${baseUrl}${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
        },
        async close() {
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
    };
}

test('both playground HTTP endpoints reject empty and invalid prompts before processing', async () => {
    const fixture = await createHttpFixture();
    try {
        const invalidBodies = [
            { message: '', history: [] },
            { message: ' \t\n ', history: [{ role: 'assistant', content: 'unrelated prior answer' }] },
            { history: [{ role: 'user', content: 'old question' }] },
            { message: null, photos: [{ data: 'aW1hZ2U=' }] },
            { message: 12 },
            { message: {} },
            { message: [] },
            { message: '', photos: [{}] },
            { message: '', photo: {} },
            { message: '', contextAttachments: { files: [{}] } }
        ];
        for (const path of ['/api/playground', '/api/playground/stream']) {
            for (const body of invalidBodies) {
                const response = await fixture.post(path, body);
                assert.equal(response.status, 400, `${path} should reject ${JSON.stringify(body)}`);
                const result = await response.json();
                assert.match(result.code, /PLAYGROUND_INPUT_REQUIRED|INVALID_PLAYGROUND_MESSAGE/);
            }
        }
        assert.deepEqual(fixture.calls, {
            extraction: 0,
            documents: 0,
            transcription: 0,
            research: 0,
            capacity: 0,
            ingestion: 0,
            inference: 0
        });
    } finally {
        await fixture.close();
    }
});

test('attachment-only photo, document, context, and ZIP requests remain valid', async () => {
    const fixture = await createHttpFixture();
    try {
        for (const path of ['/api/playground', '/api/playground/stream']) {
            for (const body of [
                { message: '  ', photos: ['aW1hZ2U='] },
                { photo: { name: 'fixture.jpg', data: 'aW1hZ2U=' } },
                { audio: { name: 'fixture.webm', data: 'YXVkaW8=' } },
                { document: { name: 'fixture.txt', data: 'aGk=' } },
                { documents: [{ name: 'fixture.txt', data: 'aGk=' }] },
                { audios: [{ name: 'fixture.webm', data: 'YXVkaW8=' }] },
                { contextAttachments: { text: 'previously attached source text' } },
                { zipData: 'valid-fixture-zip' }
            ]) {
                const response = await fixture.post(path, body);
                assert.equal(response.status, 200, `${path} should accept ${JSON.stringify(body)}`);
                if (path === '/api/playground') {
                    assert.equal((await response.json()).response, 'Fixture answer');
                } else {
                    assert.match(await response.text(), /"type":"done"/);
                }
            }
        }
        assert.equal(fixture.calls.inference, 16);
        assert.ok(fixture.calls.capacity > 0);
        assert.ok(fixture.calls.ingestion > 0);
        assert.ok(fixture.calls.extraction > 0);
    } finally {
        await fixture.close();
    }
});

test('empty prompt with an invalid ZIP is rejected before research or inference', async () => {
    const fixture = await createHttpFixture();
    try {
        for (const path of ['/api/playground', '/api/playground/stream']) {
            const response = await fixture.post(path, {
                message: '',
                zipData: 'not-a-valid-fixture'
            });
            assert.equal(response.status, 400);
            assert.equal((await response.json()).code, 'PLAYGROUND_INPUT_REQUIRED');
        }
        assert.equal(fixture.calls.extraction, 2);
        assert.equal(fixture.calls.research, 0);
        assert.equal(fixture.calls.capacity, 0);
        assert.equal(fixture.calls.inference, 0);
    } finally {
        await fixture.close();
    }
});
