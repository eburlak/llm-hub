import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createUsageScanner } from '../src/usage.ts';

describe('usage scanner', () => {
    it('reads counters from the last chunk of a stream', () => {
        const scanner = createUsageScanner();
        scanner.push('{"message":{"content":"Hi"},"done":false}\n');
        scanner.push('{"done":true,"prompt_eval_count":42,"eval_count":7}\n');
        assert.deepEqual(scanner.getUsage(), { promptTokens: 42, outputTokens: 7 });
    });

    it('reads a number split between chunks', () => {
        const scanner = createUsageScanner();
        scanner.push('{"done":true,"prompt_eval_count":1');
        scanner.push('23,"eval_count":4');
        scanner.push('5}');
        assert.deepEqual(scanner.getUsage(), { promptTokens: 123, outputTokens: 45 });
    });

    it('reports zero when the response has no counters', () => {
        const scanner = createUsageScanner();
        scanner.push('{"error":"model not found"}');
        assert.deepEqual(scanner.getUsage(), { promptTokens: 0, outputTokens: 0 });
    });
});
