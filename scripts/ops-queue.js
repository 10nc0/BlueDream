#!/usr/bin/env node
'use strict';

const operations = require('../lib/queue-operations');

const HELP = `Usage: npm run ops:queue -- <command> [id] [options]
Commands: list, inspect, requeue, skip, staging-confirm, staging-release, legacy-report
Reads: --state pending|active|done|failed|held|skipped|gap|unconfirmed
       --tenant tenant_N --book tenant_N:book --sender exact-sender
       --older-than 30m (s/m/h/d) --limit 50
Changes: --actor operator-name --reason "evidence and reason" [--apply]
         --confirm-replay-risk   Explicitly permit possible duplicate delivery
         --confirm-media-loss    Release unknown limbo quota without deleting media
Storage confirmation: --message-id ID --attachment-id ID
Changes are DRY-RUN unless --apply is present. One packet per action.
staging-confirm --apply reads back through Thoth before recording a receipt.
legacy-report is read-only: Thoth reads back each unconfirmed send (found/absent/unknown).
No command sends packets, deletes queue rows, or deletes book attachments.
Requeue authorizes the running production worker to send after commit.
`;

function parse(argv) {
    if (!argv.length || argv.includes('--help')) return { help: true };
    const action = argv[0];
    if (!['list', 'inspect', 'requeue', 'skip', 'staging-confirm', 'staging-release', 'legacy-report'].includes(action))
        throw Object.assign(Error('Invalid command'), { code: 'OPS_INVALID_COMMAND' });
    const booleans = new Set(['apply', 'confirm-replay-risk', 'confirm-media-loss']);
    const strings = new Set(['state', 'tenant', 'book', 'sender', 'older-than', 'limit',
        'actor', 'reason', 'message-id', 'attachment-id']);
    const raw = {}, positional = [];
    for (let i = 1; i < argv.length; i++) {
        if (!argv[i].startsWith('--')) { positional.push(argv[i]); continue; }
        const [key, ...inline] = argv[i].slice(2).split('=');
        if (Object.hasOwn(raw, key) || (!booleans.has(key) && !strings.has(key)))
            throw Object.assign(Error('Unknown or repeated option'), { code: 'OPS_INVALID_OPTION' });
        if (booleans.has(key)) {
            if (inline.length) throw Object.assign(Error('Boolean flag takes no value'), { code: 'OPS_INVALID_OPTION' });
            raw[key] = true;
        } else {
            raw[key] = inline.length ? inline.join('=') : argv[++i];
            if (!raw[key] || raw[key].startsWith('--'))
                throw Object.assign(Error('Option needs a value'), { code: 'OPS_INVALID_OPTION' });
        }
    }
    const allowed = action === 'list' ? ['state', 'tenant', 'book', 'sender', 'older-than', 'limit'] :
        action === 'legacy-report' ? ['limit'] :
        action === 'inspect' ? [] : ['actor', 'reason', 'apply',
            ...(action === 'requeue' ? ['confirm-replay-risk'] : []),
            ...(action === 'staging-release' ? ['confirm-media-loss'] : []),
            ...(action === 'staging-confirm' ? ['message-id', 'attachment-id'] : [])];
    if (Object.keys(raw).some(key => !allowed.includes(key)) ||
        positional.length !== (['list', 'legacy-report'].includes(action) ? 0 : 1))
        throw Object.assign(Error('Options do not match command'), { code: 'OPS_INVALID_OPTION' });
    if (!['list', 'legacy-report'].includes(action) && (!/^[1-9]\d*$/.test(positional[0]) || !Number.isSafeInteger(Number(positional[0]))))
        throw Object.assign(Error('Invalid packet ID'), { code: 'OPS_INVALID_ID' });
    if (!['list', 'inspect', 'legacy-report'].includes(action) && [raw.actor, raw.reason].some(value =>
        !value?.trim() || value.length > 300 || /[\x00-\x1f\x7f]/.test(value)))
        throw Object.assign(Error('Actor and reason required'), { code: 'OPS_ACTOR_AND_REASON_REQUIRED' });
    let olderThanMs = 0;
    if (raw['older-than']) {
        const match = /^(\d+)(s|m|h|d)$/.exec(raw['older-than']);
        if (!match) throw Object.assign(Error('Invalid age'), { code: 'OPS_INVALID_FILTER' });
        olderThanMs = Number(match[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]];
    }
    return {
        action, id: positional[0], state: raw.state, tenant: raw.tenant,
        book: raw.book, sender: raw.sender, olderThanMs,
        limit: raw.limit === undefined ? 50 : Number(raw.limit),
        actor: raw.actor, reason: raw.reason, apply: raw.apply === true,
        confirmReplayRisk: raw['confirm-replay-risk'] === true,
        confirmMediaLoss: raw['confirm-media-loss'] === true,
        messageId: raw['message-id'], attachmentId: raw['attachment-id']
    };
}

async function run(options, queue, dependencies) {
    if (options.action === 'list') return operations.list(queue, options);
    if (options.action === 'inspect') return operations.inspect(queue, options.id);
    if (options.action === 'legacy-report') return operations.legacyReport(queue, options, dependencies);
    return operations.act(queue, options, dependencies);
}

async function main() {
    const options = parse(process.argv.slice(2));
    if (options.help) { console.log(HELP); return; }
    // Uses the same provider-agnostic DB/TLS resolver as the app. No migrations,
    // queue processing, sweep or bot connection for list/inspect/dry-run.
    const { createPool } = require('../lib/db-resolver');
    const { OrderedInpipe } = require('../lib/ordered-inpipe');
    const pool = createPool({ max: 1, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
    let thoth;
    try {
        const queue = new OrderedInpipe(pool);
        let staging, reader;
        if (options.action === 'legacy-report') {
            const ThothBot = require('../bots/thoth-bot');
            thoth = new ThothBot();
            await thoth.initialize();
            reader = thoth;
        }
        if (options.apply && options.action === 'staging-confirm') {
            await operations.act(queue, { ...options, apply: false });
            const ThothBot = require('../bots/thoth-bot');
            thoth = new ThothBot();
            await thoth.initialize();
            staging = require('../lib/packet-queue').createMediaStaging(queue, {
                constants: { LIMBO_THREAD_ID: process.env.LIMBO_THREAD_ID },
                bots: { thoth }, logger: require('../lib/logger')
            });
        }
        console.log(JSON.stringify(await run(options, queue, { staging, reader,
            resolveChannel: require('../lib/discord-webhooks').resolveWebhookChannel }), null, 2));
    } finally {
        try { await thoth?.shutdown(); }
        finally { await pool.end(); }
    }
}

if (require.main === module) main().catch(error => {
    // Never dump DB errors, connection strings, message payloads or signed URLs.
    const code = /^OPS_[A-Z_]+$/.test(error.code || '') ? error.code : 'OPS_FAILED';
    console.error(`${code}: queue operation failed; no automatic retry. Use --help for usage.`);
    process.exitCode = 1;
});
module.exports = { parse, run };
