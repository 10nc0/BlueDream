'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OWNER_MARKER = 'nyanbook-owned-disposable-postgres-v1';
const DATABASE_NAME = 'nyanbook_test';

function assertDisposablePostgres({ env = process.env, scope = 'SQL test' } = {}) {
    const reject = () => {
        const error = new Error(
            `Refusing ${scope}: this SQL test requires the owned disposable PostgreSQL runner; no database was contacted.`
        );
        error.code = 'TEST_DATABASE_NOT_ISOLATED';
        throw error;
    };

    if (env.NYAN_TEST_DB_OWNER !== OWNER_MARKER) reject();

    let url, directory;
    try {
        url = new URL(env.DATABASE_URL);
        directory = fs.realpathSync(env.NYAN_TEST_PGDATA);
    } catch {
        reject();
    }

    const tmp = fs.realpathSync(os.tmpdir());
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.pathname !== `/${DATABASE_NAME}` ||
        env.PGDATABASE !== DATABASE_NAME ||
        env.PGHOST !== '127.0.0.1' ||
        !/^\d+$/.test(env.PGPORT || '') ||
        env.PGPORT !== env.NYAN_TEST_PG_PORT ||
        url.port !== env.PGPORT ||
        env.INPIPE_TEST_PORT !== env.PGPORT ||
        !directory.startsWith(`${tmp}${path.sep}`) ||
        !path.basename(directory).startsWith('nyanbook-inpipe-')) {
        reject();
    }

    let expectedPid, runningPid;
    try {
        expectedPid = Number(env.NYAN_TEST_PG_PID);
        runningPid = Number(fs.readFileSync(path.join(directory, 'postmaster.pid'), 'utf8').split(/\r?\n/, 1)[0]);
        if (!Number.isSafeInteger(expectedPid) || expectedPid < 1 || runningPid !== expectedPid) reject();
        process.kill(expectedPid, 0);
    } catch {
        reject();
    }

    return { host: '127.0.0.1', port: Number(env.PGPORT), database: DATABASE_NAME };
}

module.exports = { assertDisposablePostgres, OWNER_MARKER, DATABASE_NAME };
