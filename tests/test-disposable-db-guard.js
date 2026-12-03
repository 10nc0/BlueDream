'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { assertDisposablePostgres, OWNER_MARKER, DATABASE_NAME } = require('./helpers/require-disposable-postgres');

function fixture() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nyanbook-inpipe-'));
    fs.writeFileSync(path.join(directory, 'PG_VERSION'), '16\n');
    fs.writeFileSync(path.join(directory, 'postmaster.pid'), `${process.pid}\n`);
    const port = '55432';
    const env = {
        NYAN_TEST_DB_OWNER: OWNER_MARKER,
        NYAN_TEST_PGDATA: directory,
        NYAN_TEST_PG_PID: String(process.pid),
        NYAN_TEST_PG_PORT: port,
        INPIPE_TEST_PORT: port,
        DATABASE_URL: `postgresql://fixture@127.0.0.1:${port}/${DATABASE_NAME}`,
        PGHOST: '127.0.0.1',
        PGPORT: port,
        PGDATABASE: DATABASE_NAME
    };
    return { directory, env };
}

test('destructive SQL guard rejects ambient environment before opening a pool', () => {
    assert.throws(() => assertDisposablePostgres({ env: {}, scope: 'fixture test' }),
        error => error.code === 'TEST_DATABASE_NOT_ISOLATED' && /no database was contacted/.test(error.message));
});

test('destructive SQL guard rejects a remote connection even with a marker', () => {
    const f = fixture();
    try {
        f.env.DATABASE_URL = `postgresql://fixture@db.example.test:${f.env.PGPORT}/${DATABASE_NAME}`;
        assert.throws(() => assertDisposablePostgres({ env: f.env }), { code: 'TEST_DATABASE_NOT_ISOLATED' });
    } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
    }
});

test('destructive SQL guard requires a matching live server pid and port', () => {
    const f = fixture();
    try {
        f.env.NYAN_TEST_PG_PID = String(process.pid + 1);
        assert.throws(() => assertDisposablePostgres({ env: f.env }), { code: 'TEST_DATABASE_NOT_ISOLATED' });
    } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
    }
});

test('destructive SQL guard accepts only the marked owned temporary server', () => {
    const f = fixture();
    try {
        assert.deepEqual(assertDisposablePostgres({ env: f.env }), {
            host: '127.0.0.1', port: Number(f.env.PGPORT), database: DATABASE_NAME
        });
    } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
    }
});

test('direct SQL entrypoints all refuse an unowned database', () => {
    for (const file of [
        'test-core.js', 'test-ordered-inpipe-db.js', 'test-inpipe-bursts-db.js',
        'test-flood-inpipe-db.js', 'test-ai-capacity-db.js',
        'test-heartbeat-lease-db.js', 'benchmark-inpipe-flood.js'
    ]) {
        const result = spawnSync(process.execPath, [path.join(__dirname, file)], {
            // Never pass the real shared database or credentials to this check.
            env: { PATH: process.env.PATH, HOME: os.homedir(), NODE_ENV: 'test' },
            encoding: 'utf8', timeout: 10000
        });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0, `${file} must fail closed`);
        assert.match(result.stderr, /requires the owned disposable PostgreSQL runner/, file);
    }
});
