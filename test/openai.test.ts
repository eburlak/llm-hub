import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createUsageEventFilter, getOpenAiErrorBody, toOpenAiModels } from '../src/openai.ts';
import { createUsageScanner } from '../src/usage.ts';

const CONTENT_EVENT = 'data: {"choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n';
const USAGE_EVENT = 'data: {"choices":[],"usage":{"prompt_tokens":26,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens":2,"total_tokens":28}}\n\n';
const DONE_EVENT = 'data: [DONE]\n\n';

describe('OpenAI format', () => {
    it('drops only the usage event, even when it is split between chunks', () => {
        const filter = createUsageEventFilter();
        const stream = CONTENT_EVENT + USAGE_EVENT + DONE_EVENT;
        const middle = CONTENT_EVENT.length + 20;
        const output = filter.push(stream.slice(0, middle)) + filter.push(stream.slice(middle)) + filter.flush();
        assert.equal(output, CONTENT_EVENT + DONE_EVENT);
    });

    it('passes a tail without a final separator through', () => {
        const filter = createUsageEventFilter();
        assert.equal(filter.push('data: [DONE]') + filter.flush(), 'data: [DONE]');
    });

    it('reads OpenAI token counters without confusing them with details', () => {
        const scanner = createUsageScanner();
        scanner.push(USAGE_EVENT);
        assert.deepEqual(scanner.getUsage(), { promptTokens: 26, outputTokens: 2 });
    });

    it('builds error bodies the OpenAI SDK understands', () => {
        assert.deepEqual(getOpenAiErrorBody(401, 'missing or unknown hub key'), { error: { message: 'missing or unknown hub key', type: 'authentication_error', code: null } });
        assert.equal(getOpenAiErrorBody(503, 'queue is full').error.type, 'server_error');
    });

    it('lists models as OpenAI model objects', () => {
        assert.deepEqual(toOpenAiModels([{ name: 'chat', modified_at: '2026-12-01T00:00:00Z' }]), {
            object: 'list',
            data: [{ id: 'chat', object: 'model', created: 1796083200, owned_by: 'library' }],
        });
    });
});
