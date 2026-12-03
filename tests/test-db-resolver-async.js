'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function fixture(env, fail = []) {
    const pools=[];
    class Pool {
        constructor(config) { this.config=config; this.release=[]; pools.push(this); }
        async connect() {
            const owner=this;
            return { query: async query => {
                owner.probe=query;
                if (typeof fail === 'function') return fail(pools.indexOf(owner), owner);
                if (fail.includes(pools.indexOf(owner))) throw Object.assign(new Error('Private connection details must not escape.'), {code:'28P01'});
            }, release: destroy => owner.release.push(!!destroy) };
        }
        async end() { this.closed=true; }
    }
    const box={module:{exports:{}},process:{env},__dirname:require('node:path').dirname(require.resolve('../lib/db-resolver')),
        URL,Date,console,require:name=>name==='pg'?{Pool}:require(name)};
    vm.runInNewContext(fs.readFileSync(require.resolve('../lib/db-resolver'),'utf8'),box);
    return { api:box.module.exports,pools };
}
async function main() {
    const first=fixture({DATABASE_URL:'postgres://test:dummy@db.example.test/app',DATABASE_CA_CERT:'test-ca'});
    const accepted=await first.api.resolveRuntimePool({max:20,statement_timeout:30000});
    assert.equal(first.pools.length,1);
    assert.equal(accepted.pool,first.pools[0]);
    assert.equal(accepted.pool.config.ssl.rejectUnauthorized,true);
    assert.equal(accepted.pool.config.ssl.ca,'test-ca');
    assert.equal(accepted.pool.config.max,20);
    assert.equal(accepted.pool.config.statement_timeout,30000);
    assert.deepEqual(accepted.pool.release,[false]);
    assert(accepted.pool.probe.query_timeout>0 && accepted.pool.probe.query_timeout<=4500);
    assert.equal(first.api.getActiveResolution(),accepted.resolution);
    const fallback=fixture({DATABASE_URL:'postgres://test:dummy@aws.pooler.example.test/app',
        PGHOST:'127.0.0.1',PGUSER:'test',PGDATABASE:'app'},[0]);
    const resolved=await fallback.api.resolveRuntimePool();
    assert.equal(resolved.resolution.source,'PG_VARS');
    assert(fallback.pools[0].config.connectionString.includes('pool_mode=transaction'));
    assert.equal(fallback.pools[0].closed,true);
    assert.deepEqual(fallback.pools[0].release,[true]);
    assert.equal(fallback.pools[1].config.ssl,false);
    const rejected=fixture({DATABASE_URL:'postgres://test:dummy@db.example.test/app',PGHOST:'localhost',PGUSER:'test',PGDATABASE:'app'},[0,1]);
    await assert.rejects(()=>rejected.api.resolveRuntimePool(),error=>{
        assert.equal(error.attempts.length,2); assert(!error.message.includes('Private')); return true;
    });
    await assert.rejects(()=>fixture({}).api.resolveRuntimePool());
    const transient = fixture({DATABASE_URL:'postgres://test:dummy@db.example.test/app'}, index => {
        if (index === 0) throw Error('Private provider URL: connection terminated unexpectedly');
    });
    const sleeps = [];
    const retried = await transient.api.resolveRuntimePool({}, { sleep: async ms => sleeps.push(ms), random: () => 0 });
    assert.equal(retried.pool, transient.pools[1]);
    assert.equal(sleeps.length, 1);
    assert.equal(sleeps[0], 150);
    assert.equal(retried.resolution.attempts[0].code, 'CONNECTION_CLOSED');
    assert.equal(transient.pools[0].closed, true);
    const auth = fixture({DATABASE_URL:'postgres://test:dummy@db.example.test/app'}, () => {
        throw Error('Private credentials: password authentication failed');
    });
    await assert.rejects(auth.api.resolveRuntimePool(), error => {
        assert.equal(error.attempts[0].code, 'AUTH_FAILED');
        assert.ok(!error.message.includes('Private'));
        return true;
    });
    assert.equal(auth.pools.length, 1, 'bad credentials must not cause a retry storm');
    const dns = fixture({DATABASE_URL:'postgres://test:dummy@db.example.test/app'}, () => {
        throw Object.assign(Error('private DNS hostname'), { code: 'ENOTFOUND' });
    });
    await assert.rejects(dns.api.resolveRuntimePool());
    assert.equal(dns.pools.length, 1);
    const saturation = fixture({DATABASE_URL:'postgres://test:dummy@db.example.test/app'}, () => {
        throw Error('Private pooler endpoint: max client connections reached');
    });
    await assert.rejects(saturation.api.resolveRuntimePool({}, {
        sleep: async () => {}, random: () => 0
    }), error => {
        assert.equal(error.attempts.length, 2);
        assert.equal(error.attempts[0].code, 'POOL_UNAVAILABLE');
        assert.ok(!error.message.includes('Private'));
        return true;
    });
    let elapsed = 0;
    const bounded = fixture({DATABASE_URL:'postgres://test:dummy@db.example.test/app'}, (_index, pool) => {
        elapsed += pool.config.connectionTimeoutMillis;
        throw Object.assign(Error('private timeout details'), {code:'TIMEOUT'});
    });
    await assert.rejects(bounded.api.resolveRuntimePool({}, {
        now: () => elapsed, sleep: async ms => { elapsed += ms; }, random: () => 0
    }));
    assert.equal(elapsed, 9000, 'retry cannot extend the total startup handshake budget');
    assert.equal(bounded.pools.length, 2);
    assert.equal(bounded.pools[1].config.connectionTimeoutMillis, 4350);
    console.log('Async DB bootstrap: retained verified pool, TLS parity, fallback, cleanup, sanitized transient retries, permanent-error refusal and fixed total deadline passed.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
