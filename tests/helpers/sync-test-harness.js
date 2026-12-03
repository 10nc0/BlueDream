'use strict';

const nodeAssert = require('node:assert/strict');

function createSyncTestHarness() {
    let passed = 0;
    let failed = 0;

    function test(label, fn) {
        try {
            fn();
            console.log(`  ✅  ${label}`);
            passed++;
        } catch (error) {
            console.log(`  ❌  ${label}\n      ${error?.message || error}`);
            failed++;
        }
    }

    function assertSetEqual(actual, expected, message) {
        const actualSet = new Set(actual);
        const expectedSet = new Set(expected);
        if (actualSet.size !== expectedSet.size || [...expectedSet].some(value => !actualSet.has(value))) {
            throw new Error(
                `${message || 'set mismatch'}\n` +
                `  expected: [${[...expectedSet].sort()}]\n` +
                `  got:      [${[...actualSet].sort()}]`
            );
        }
    }

    function finish() {
        console.log(`\n✨ Total: ${passed} passed, ${failed} failed\n`);
        process.exitCode = failed > 0 ? 1 : 0;
        return { passed, failed };
    }

    return {
        test,
        assert: (condition, message) => nodeAssert.ok(condition, message),
        assertEqual: (actual, expected, message) => nodeAssert.strictEqual(actual, expected, message),
        assertNotEqual: (actual, expected, message) => nodeAssert.notStrictEqual(actual, expected, message),
        assertSetEqual,
        finish
    };
}

module.exports = { createSyncTestHarness };
