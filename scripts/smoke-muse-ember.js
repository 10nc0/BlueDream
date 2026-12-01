'use strict';

// Opt-in, synthetic-only provider contract check. Run with
// --approve-spend-usd=0.01 after central budgets/prices are configured.
// No application records or media are read; shared admission/budgeting applies.
const savedLogLevel = process.env.LOG_LEVEL;
process.env.LOG_LEVEL = 'silent';
const { Pool } = require('pg');
const { resolveDatabase } = require('../lib/db-resolver');
const { LLM_MODEL, LLM_API_URL } = require('../config/llm');
const { groqWithRetry } = require('../utils/groq-client');
const { callWithTools, runToolCall, toToolDef } = require('../utils/llm-tool-runner');
const { runAuditPass } = require('../utils/two-pass-verification');
const capacity = require('../utils/ai-capacity');
if (savedLogLevel === undefined) delete process.env.LOG_LEVEL;
else process.env.LOG_LEVEL = savedLogLevel;

const MAX_APPROVED_SPEND_USD = 0.01;
const REQUEST_MAX_CALLS = 4;
const PROVIDER_TIMEOUT_MS = 20000;
const MAX_TOKENS = { text: 64, tool: 96, followup: 48 };
const report = {
    model: LLM_MODEL,
    providerReportedModels: [],
    timingMs: {},
    costUsd: { total: null },
    contracts: { textCompletion: false, toolCallRoundTrip: false, jsonAuditDecision: false }
};
let runContext;

function parseApproval() {
    const args = process.argv.slice(2);
    if (args.length !== 1 || !args[0].startsWith('--approve-spend-usd='))
        throw Object.assign(new Error('Explicit spend approval is required.'), { code: 'APPROVAL_REQUIRED' });
    const approved = Number(args[0].slice('--approve-spend-usd='.length));
    if (!Number.isFinite(approved) || approved <= 0 || approved > MAX_APPROVED_SPEND_USD)
        throw Object.assign(new Error('Spend approval exceeds the small smoke-test limit.'), { code: 'APPROVAL_OUT_OF_RANGE' });
    return approved;
}

function assertApprovedPolicy(cfg) {
    const price = cfg.models?.[LLM_MODEL];
    if (!(cfg.global?.usd > 0) || !(cfg.global?.tokens > 0) ||
        !(cfg.tenant?.usd > 0) || !(cfg.tenant?.tokens > 0) ||
        !(price?.inputUsdPerMillion > 0) || !(price?.outputUsdPerMillion > 0)) {
        throw Object.assign(new Error('Shared global/tenant budgets and current model prices must be configured.'), {
            code: 'SHARED_BUDGET_NOT_CONFIGURED'
        });
    }
    return price;
}

function maxPrice(pricing) {
    return {
        allow_fallbacks: false,
        max_price: {
            prompt: pricing.inputUsdPerMillion,
            completion: pricing.outputUsdPerMillion
        }
    };
}

function fail(code) {
    const error = new Error('Muse Ember smoke test did not meet its provider contract.');
    error.code = code;
    throw error;
}

function recordModel(model) {
    if (typeof model === 'string' && model && !report.providerReportedModels.includes(model))
        report.providerReportedModels.push(model);
}

function summarizeError(error) {
    if (error?.code === 'AI_CAPACITY') return 'SHARED_ADMISSION_OR_BUDGET_BLOCKED';
    if (error?.code === 'LLM_TOOL_ARGUMENTS_INVALID') return 'MALFORMED_TOOL_ARGUMENTS';
    if (error?.code === 'JSON_PARSE_ERROR') return 'INVALID_AUDIT_JSON';
    if (error?.code === 'APPROVAL_REQUIRED' || error?.code === 'APPROVAL_OUT_OF_RANGE' ||
        error?.code === 'SHARED_BUDGET_NOT_CONFIGURED') return error.code;
    return 'PROVIDER_OR_CONTRACT_FAILURE';
}

async function run(approvedUsd, pricing, db) {
    capacity.install(null, db);
    const provider = maxPrice(pricing);
    const context = {
        req: { aiApplication: 'synthetic-muse-ember-smoke', body: {} },
        id: capacity.hash(`muse-ember-smoke:${Date.now()}`),
        calls: 0,
        tokens: 0,
        outputs: 0,
        deadline: Date.now() + 90000,
        requestMaxUsd: approvedUsd,
        requestMaxCalls: REQUEST_MAX_CALLS
    };
    runContext = context;

    await capacity.withContext(context, async () => {
        await capacity.admission('text');

        const textBody = {
            model: LLM_MODEL,
            messages: [{ role: 'user', content: 'Reply with exactly: synthetic-smoke-ok' }],
            max_tokens: MAX_TOKENS.text,
            temperature: 0,
            provider
        };
        let started = Date.now();
        const textResponse = await groqWithRetry({
            url: LLM_API_URL,
            data: textBody,
            config: { timeout: PROVIDER_TIMEOUT_MS, headers: { 'Content-Type': 'application/json' } }
        }, 0, 'text');
        report.timingMs.textCompletion = Date.now() - started;
        recordModel(textResponse.data?.model || LLM_MODEL);
        const textContent = textResponse.data?.choices?.[0]?.message?.content;
        report.contracts.textCompletion = typeof textContent === 'string' && textContent.trim().length > 0;
        if (!report.contracts.textCompletion) fail('TEXT_COMPLETION_INVALID');

        const addTool = {
            name: 'add-numbers',
            description: 'Add two synthetic test integers.',
            parameters: {
                a: { type: 'number', required: true },
                b: { type: 'number', required: true }
            },
            execute: ({ a, b }) => Number.isInteger(a) && Number.isInteger(b)
                ? a + b : Promise.reject(new Error('Expected integer arguments.'))
        };
        const toolMessages = [{
            role: 'user',
            content: 'Use add_numbers exactly once with a=19 and b=23. Do not calculate the result yourself.'
        }];
        started = Date.now();
        const toolReply = await callWithTools({
            groqCall: groqWithRetry,
            url: LLM_API_URL,
            model: LLM_MODEL,
            messages: toolMessages,
            tools: [toToolDef(addTool)],
            toolChoice: 'required',
            temperature: 0,
            maxTokens: MAX_TOKENS.tool,
            timeout: PROVIDER_TIMEOUT_MS,
            provider,
            maxRetries: 0
        });
        recordModel(toolReply.model);
        report.timingMs.toolCall = Date.now() - started;
        if (toolReply.toolCalls.length !== 1) fail('TOOL_CALL_CONTRACT_INVALID');

        const call = toolReply.toolCalls[0];
        const executed = await runToolCall(call, name => name === addTool.name ? addTool : null);
        if (executed.error) fail('TOOL_EXECUTION_FAILURE');
        if (executed.args.a !== 19 || executed.args.b !== 23 || executed.result !== 42)
            fail('LLM_TOOL_ARGUMENTS_INVALID');

        const followupMessages = [
            ...toolMessages,
            { role: 'assistant', content: toolReply.content || null, tool_calls: toolReply.toolCalls },
            { role: 'tool', tool_call_id: call.id, name: call.function.name, content: '42' }
        ];
        const followupBody = {
            model: LLM_MODEL,
            messages: followupMessages,
            max_tokens: MAX_TOKENS.followup,
            temperature: 0,
            provider
        };
        const followup = await groqWithRetry({
            url: LLM_API_URL,
            data: followupBody,
            config: { timeout: PROVIDER_TIMEOUT_MS, headers: { 'Content-Type': 'application/json' } }
        }, 0, 'text');
        recordModel(followup.data?.model || LLM_MODEL);
        report.timingMs.toolRoundTrip = Date.now() - started;
        const followupContent = followup.data?.choices?.[0]?.message?.content;
        report.contracts.toolCallRoundTrip = typeof followupContent === 'string' &&
            followupContent.trim().length > 0;
        if (!report.contracts.toolCallRoundTrip) fail('TOOL_ROUND_TRIP_INVALID');

        let auditMetadata = null;
        started = Date.now();
        const audit = await runAuditPass(
            process.env.OPENROUTER_API_KEY,
            'The synthetic calculation result is 42.',
            'What is 19 plus 23?',
            'Synthetic arithmetic only; no customer records or media.',
            {
                useDialectical: false,
                provider,
                noFallback: true,
                onProviderResponse: metadata => {
                    auditMetadata = metadata;
                    recordModel(metadata.model);
                }
            },
            PROVIDER_TIMEOUT_MS
        );
        report.timingMs.jsonAuditDecision = Date.now() - started;
        report.contracts.jsonAuditDecision = !audit.error &&
            audit.providerContractValid === true &&
            ['APPROVED', 'FIXABLE', 'REJECTED', 'BYPASS'].includes(audit.verdict) &&
            Number.isFinite(audit.confidence) && Array.isArray(audit.checksPass) &&
            Array.isArray(audit.issues) && Array.isArray(audit.suggestedFixes);
        if (audit.error === 'JSON_PARSE_ERROR') fail('JSON_PARSE_ERROR');
        if (!audit.providerContractValid) fail('AUDIT_JSON_CONTRACT_INVALID');
        if (!report.contracts.jsonAuditDecision) fail('AUDIT_DECISION_CONTRACT_INVALID');
    });

    report.costUsd.total = context.requestCostUsd || 0;
    if (report.costUsd.total > approvedUsd) fail('APPROVED_SPEND_CEILING_EXCEEDED');
}

async function main() {
    let db;
    let failure;
    let approvedUsd = null;
    try {
        approvedUsd = parseApproval();
        if (!process.env.OPENROUTER_API_KEY)
            throw Object.assign(new Error('OpenRouter connection is unavailable.'), { code: 'PROVIDER_NOT_CONFIGURED' });
        const pricing = assertApprovedPolicy(capacity.configuration());
        const resolved = resolveDatabase({ skipHandshake: true });
        db = new Pool(resolved.source === 'DATABASE_URL'
            ? { connectionString: resolved.connectionString, ssl: resolved.ssl, max: 2,
                connectionTimeoutMillis: 5000, statement_timeout: 10000 }
            : { ...resolved.pgConfig, ssl: resolved.ssl, max: 2,
                connectionTimeoutMillis: 5000, statement_timeout: 10000 });
        report.approvedSpendCeilingUsd = approvedUsd;
        await run(approvedUsd, pricing, db);
    } catch (error) {
        failure = summarizeError(error);
    } finally {
        if (db) await db.end().catch(() => { failure ||= 'SHARED_BUDGET_UNAVAILABLE'; });
        if (Number.isFinite(runContext?.requestCostUsd))
            report.costUsd.total = runContext.requestCostUsd;
        if (failure) report.failure = failure;
        console.log(JSON.stringify(report));
    }
    if (failure) process.exitCode = 1;
}

main();
