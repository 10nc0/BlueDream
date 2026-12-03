'use strict';

// Every destructive SQL test runs against this owned PostgreSQL cluster. The
// guard in each test also verifies the live server PID, port, and DB name.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { OWNER_MARKER, DATABASE_NAME } = require('../tests/helpers/require-disposable-postgres');

const SUITES = {
    inpipe: {
        unitFiles: [
            'tests/test-disposable-db-guard.js',
            'tests/test-delivery-policy.js',
            'tests/test-ordered-inpipe.js',
            'tests/test-shared-delivery.js',
            'tests/test-spring-cleaning.js',
            'tests/test-queue-admission.js',
            'tests/test-limbo-media.js',
            'tests/test-discord-recovery.js'
        ],
        dbFiles: [
            'tests/test-queue-operations-db.js',
            'tests/test-ordered-inpipe-db.js',
            'tests/test-inpipe-bursts-db.js',
            'tests/test-flood-inpipe-db.js',
            'tests/test-ledger-proof-db.js'
        ]
    },
    ordered: { dbFiles: ['tests/test-ordered-inpipe-db.js'] },
    operations: { dbFiles: ['tests/test-queue-operations-db.js'] },
    bursts: { dbFiles: ['tests/test-inpipe-bursts-db.js'] },
    flood: { dbFiles: ['tests/test-flood-inpipe-db.js'] },
    proof: { dbFiles: ['tests/test-ledger-proof-db.js'] },
    capacity: { dbFiles: ['tests/test-ai-capacity-db.js'] },
    heartbeat: { dbFiles: ['tests/test-heartbeat-lease-db.js'] },
    core: { dbFiles: ['tests/test-core.js'], app: true }
};

function command(program, args, env) {
    const result = spawnSync(program, args, { env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error(`${program} exited ${result.status}`);
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function freePort() {
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', resolve);
    });
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

function fixtureEnvironment({ directory, pgPort, postgresPid, appPort } = {}) {
    const user = os.userInfo().username;
    return {
        PATH: process.env.PATH || '',
        HOME: process.env.HOME || os.homedir(),
        TMPDIR: os.tmpdir(),
        LANG: process.env.LANG || 'C.UTF-8',
        NODE_ENV: 'test',
        DATABASE_URL: `postgresql://${encodeURIComponent(user)}@127.0.0.1:${pgPort}/${DATABASE_NAME}`,
        PGHOST: '127.0.0.1',
        PGPORT: String(pgPort),
        PGUSER: user,
        PGDATABASE: DATABASE_NAME,
        PGPASSWORD: '',
        INPIPE_TEST_PORT: String(pgPort),
        NYAN_TEST_DB_OWNER: OWNER_MARKER,
        NYAN_TEST_PGDATA: directory,
        NYAN_TEST_PG_PID: String(postgresPid),
        NYAN_TEST_PG_PORT: String(pgPort),
        ...(appPort ? { PORT: String(appPort), TEST_CORE_PORT: String(appPort), TEST_CORE_HOST: '127.0.0.1' } : {}),
        SESSION_SECRET: 'isolated-test-session-secret-32-chars',
        FRACTAL_SALT: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
        OPENROUTER_API_KEY: 'isolated-test-placeholder-not-a-credential'
    };
}

async function waitForPostgres(port, env) {
    for (let attempt = 0; attempt < 120; attempt++) {
        if (spawnSync('pg_isready', ['-h', '127.0.0.1', '-p', String(port), '-d', 'postgres'],
            { env, stdio: 'ignore' }).status === 0) return;
        await delay(50);
    }
    throw Error('Disposable PostgreSQL did not start');
}

async function startApp(port, env) {
    let output = '';
    const appEnv = { ...env, PORT: String(port), TEST_CORE_PORT: String(port), TEST_CORE_HOST: '127.0.0.1' };
    const app = spawn(process.execPath, ['vegapunk.js'], { env: appEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [app.stdout, app.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', chunk => { output = (output + chunk).slice(-12000); });
    }

    const endpoint = `http://127.0.0.1:${port}/health/ready`;
    for (let attempt = 0; attempt < 300; attempt++) {
        if (app.exitCode !== null) throw Error(`Isolated app exited before ready:\n${output}`);
        try {
            const response = await fetch(endpoint, { signal: AbortSignal.timeout(750) });
            if (response.ok && (await response.json()).status === 'ready') return app;
        } catch {}
        await delay(100);
    }
    await stopProcess(app);
    throw Error(`Isolated app did not become ready:\n${output}`);
}

async function stopProcess(child, timeoutMs = 8000) {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    await Promise.race([exited, delay(timeoutMs)]);
    if (child.exitCode === null) {
        const killed = new Promise(resolve => child.once('exit', resolve));
        child.kill('SIGKILL');
        await killed;
    }
}

async function main() {
    const selected = process.argv.find(arg => arg.startsWith('--suite='))?.slice('--suite='.length) || 'inpipe';
    const suite = SUITES[selected];
    if (!suite) throw Error(`Unknown suite "${selected}". Choose: ${Object.keys(SUITES).join(', ')}`);

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nyanbook-inpipe-'));
    const pgPort = await freePort();
    const appPort = suite.app ? await freePort() : null;
    let postgres, app;
    try {
        const initialEnv = {
            PATH: process.env.PATH || '',
            HOME: process.env.HOME || os.homedir(),
            TMPDIR: os.tmpdir(),
            LANG: process.env.LANG || 'C.UTF-8'
        };
        command('initdb', ['-D', directory, '-A', 'trust', '--no-locale', '--encoding=UTF8'], initialEnv);
        postgres = spawn('postgres', ['-D', directory, '-h', '127.0.0.1', '-p', String(pgPort), '-k', directory],
            { env: initialEnv, stdio: 'ignore' });

        const env = fixtureEnvironment({ directory, pgPort, postgresPid: postgres.pid, appPort });
        await waitForPostgres(pgPort, env);
        command('createdb', ['-h', '127.0.0.1', '-p', String(pgPort), '-U', env.PGUSER, DATABASE_NAME], env);

        if (suite.unitFiles?.length) {
            command(process.execPath, ['--test', '--experimental-test-isolation=none', '--test-concurrency=1',
                ...suite.unitFiles], env);
        }

        if (suite.app) app = await startApp(appPort, env);
        for (const file of suite.dbFiles || []) command(process.execPath, [file], env);
        if (selected === 'inpipe' && process.argv.includes('--benchmark')) {
            command(process.execPath, ['--expose-gc', 'tests/benchmark-inpipe-flood.js'], env);
        }
    } finally {
        await stopProcess(app);
        await stopProcess(postgres, 5000);
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
