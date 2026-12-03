'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { userInfo } = require('node:os');
const { Pool } = require('pg');
const { assertDisposablePostgres, DATABASE_NAME } = require('./require-disposable-postgres');

function load(file, overrides = {}, source) {
    const filename = require.resolve(file), native = createRequire(filename), module = { exports: {} };
    vm.runInNewContext(source || fs.readFileSync(filename, 'utf8'), {
        module, exports: module.exports, require: key => overrides[key] || native(key),
        process, console, Buffer, Date, URL, AbortController, setTimeout, clearTimeout, setInterval, clearInterval
    }, { filename });
    return module.exports;
}

async function fixture() {
    const target = assertDisposablePostgres({ scope: 'inpipe flood fixture' });
    const db = new Pool({ host: target.host, port: target.port,
        user: userInfo().username, database: DATABASE_NAME, max: 12, connectionTimeoutMillis: 3000 });
    const schema = `flood_fixture_${process.pid}_${Date.now()}`;
    const tenant = `tenant_98${process.pid}${Date.now() % 100000}`;
    const rewrite = sql => sql.replaceAll('core.', `${schema}.`);
    const pool = {
        query: (sql, params) => db.query(rewrite(sql), params),
        async connect() {
            const c = await db.connect();
            return { query: (sql, params) => c.query(rewrite(sql), params), release: () => c.release() };
        }
    };
    await db.query(`CREATE SCHEMA ${schema}; CREATE SCHEMA ${tenant};
        CREATE TABLE ${schema}.message_queue(id SERIAL PRIMARY KEY,priority TEXT NOT NULL DEFAULT 'text',
            payload JSONB NOT NULL,status TEXT DEFAULT 'pending',retry_count INT DEFAULT 0,
            last_error TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW());
        CREATE TABLE ${schema}.processed_sids(sid TEXT PRIMARY KEY,processed_at TIMESTAMPTZ);
        CREATE TABLE ${schema}.book_registry(id INT,tenant_schema TEXT,tenant_email TEXT,fractal_id TEXT,
            book_name TEXT,join_code TEXT,outpipe_ledger JSONB,outpipes_user JSONB,status TEXT,
            phone_number TEXT,creator_phone TEXT,updated_at TIMESTAMPTZ DEFAULT NOW());
        CREATE TABLE ${schema}.book_engaged_phones(book_registry_id INT,phone TEXT,is_creator BOOL,
            first_engaged_at TIMESTAMPTZ,last_engaged_at TIMESTAMPTZ,UNIQUE(book_registry_id,phone));
        CREATE TABLE ${schema}.message_ledger(message_fractal_id TEXT PRIMARY KEY,book_fractal_id TEXT,
            sender_hash TEXT,content_hash TEXT,has_attachment BOOL,env TEXT,detected_lang TEXT,ipfs_cid TEXT,attachment_cid TEXT);
        CREATE TABLE ${tenant}.books(id INT,name TEXT,fractal_id TEXT,output_credentials JSONB,outpipes_user JSONB,
            output_01_url TEXT,output_0n_url TEXT);
        CREATE TABLE ${tenant}.anatta_messages(id SERIAL,book_fractal_id TEXT,message_fractal_id TEXT UNIQUE,
            sender_name TEXT,body TEXT,has_attachment BOOL,media_url TEXT,media_type TEXT,
            phi_breathe_stamp BIGINT,recorded_at TIMESTAMPTZ,sent_at TIMESTAMPTZ,attachment_cid TEXT);`);
    await pool.query(fs.readFileSync('migrations/core/015_ordered_inpipe.sql', 'utf8'));
    await pool.query(fs.readFileSync('migrations/core/016_burst_admission_indexes.sql', 'utf8'));
    await pool.query(fs.readFileSync('migrations/core/017_tenant_entry_numbers.sql', 'utf8'));
    await pool.query(fs.readFileSync('migrations/core/018_book_entry_numbers.sql', 'utf8'));
    const objects = new Map();
    let remoteId=1000;
    const client = {
        threadId:'999999999999999999',
        async upload(row,media) {
            return require('../../lib/ordered-inpipe').orderedDelivery(`staging:${this.threadId}`,async()=>{
                objects.set(row.delivery_state.staged.key,Buffer.from(media.buffer));
                return {data:{id:String(++remoteId),attachments:[{id:String(++remoteId)}]}};
            },{requireReceipt:true,requireAttachment:true});
        },
        async read(staged) {
            if(!objects.has(staged.key)) throw Object.assign(Error('fixture file missing'),{code:'INPIPE_MEDIA_EXPIRED'});
            return Buffer.from(objects.get(staged.key));
        },
        async remove(staged) { objects.delete(staged.key); }
    };
    const logger = { info() {}, warn() {}, error() {}, debug() {} };
    const packet = load('../../lib/packet-queue', { '../utils/ipfs-pinner': { pinJson: async () => null } });
    const { OrderedInpipe } = require('../../lib/ordered-inpipe');
    const { MediaStaging } = require('../../lib/media-staging');
    const queue = new OrderedInpipe(pool), staging = new MediaStaging(queue, client);
    const deps = { pool, logger, mediaStaging: staging, constants: { HERMES_TOKEN: 'fixture-only-not-a-credential' } };
    let serial = 0;
    return {
        db, pool, tenant, schema, queue, staging, client, objects, packet, deps, load,
        async book(id, outputs = []) {
            const fractal = `fixture-b${id}`;
            await db.query(`INSERT INTO ${schema}.book_registry VALUES($1,$2,'fixture',$3,'fixture',$3,'{}','[]','active',NULL,NULL,NOW())`,
                [id, tenant, fractal]);
            await db.query(`INSERT INTO ${tenant}.books VALUES($1,'fixture',$2,$3,$4,NULL,NULL)`,
                [id, fractal, { output_01: { type: 'thread', thread_id: String(100000000000000000n + BigInt(id)) } }, JSON.stringify(outputs)]);
            return fractal;
        },
        item(book, sender, text, media = false) {
            const sid = `fixture-${++serial}`;
            return { channel: 'twilio', messageSid: sid,
                msg: { channel: 'twilio', phone: sender, senderName: sender, messageId: sid,
                    joinCode: book, body: text, bodyLower: text.toLowerCase(), hasMedia: media },
                rawPayload: { mediaUrl: media ? 'fixture:video' : null, mediaContentType: media ? 'video/mp4' : null } };
        },
        async drain(channel, { workers = 4, max = 5000 } = {}) {
            let completed = 0;
            for (let turn = 0; turn < max; turn++) {
                const rows = (await Promise.all(Array.from({ length: workers }, () =>
                    new OrderedInpipe(pool).claim()))).filter(Boolean);
                if (!rows.length) return completed;
                await Promise.all(rows.map(async row => {
                    try {
                        if (await packet.processQueuePhase(queue, row, channel, deps)) {
                            await queue.finish(row); completed++;
                        }
                    } catch (error) { await packet.handlePacketFailure(queue,row,error,deps); }
                }));
            }
            throw new Error('Fixture exceeded bounded drain iterations');
        },
        async clear() {
            await db.query(`TRUNCATE ${schema}.message_queue,${schema}.processed_sids,${tenant}.anatta_messages,${schema}.message_ledger RESTART IDENTITY`);
            objects.clear();
        },
        async close() {
            await db.query(`DROP SCHEMA ${schema} CASCADE; DROP SCHEMA ${tenant} CASCADE`);
            await db.end();
        }
    };
}
module.exports = { fixture, load };
