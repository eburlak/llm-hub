import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ServiceConfig } from '../src/config.ts';
import { HubError } from '../src/errors.ts';
import { createModelPolicy, getCanonicalModelName, prepareModelRequest, type ModelRoute } from '../src/models.ts';

const CHAT: ModelRoute = { upstreamPath: '/api/chat', protocol: 'ollama', isEmbedding: false };
const EMBED: ModelRoute = { upstreamPath: '/api/embed', protocol: 'ollama', isEmbedding: true };
const OPENAI_CHAT: ModelRoute = { upstreamPath: '/v1/chat/completions', protocol: 'openai', isEmbedding: false };
const OPENAI_EMBED: ModelRoute = { upstreamPath: '/v1/embeddings', protocol: 'openai', isEmbedding: true };

const policy = createModelPolicy({
    aliases: { chat: 'gemma4' },
    pinned: ['gemma4', 'bge-m3'],
    context: { 'gemma4:latest': 16_384 },
}, { keepAlive: '5m', contextLength: 8_192 });

function service(models: string[]): ServiceConfig {
    return { name: 'bot', keyHash: 'a'.repeat(64), models, maxConcurrent: 1, maxPriority: 'interactive', defaultPriority: 'background' };
}

describe('getCanonicalModelName', () => {
    it('adds the latest tag only when no tag is given', () => {
        assert.equal(getCanonicalModelName('bge-m3'), 'bge-m3:latest');
        assert.equal(getCanonicalModelName('gemma3:4b'), 'gemma3:4b');
        assert.equal(getCanonicalModelName('hf.co/org/model:Q4_K_M'), 'hf.co/org/model:Q4_K_M');
        assert.equal(getCanonicalModelName('registry:5000/org/model'), 'registry:5000/org/model:latest');
    });
});

describe('model policy', () => {
    it('allows a model listed by alias or by its own name', () => {
        assert.equal(policy.getIsAllowed(service(['chat']), 'gemma4:latest'), true);
        assert.equal(policy.getIsAllowed(service(['gemma4']), 'gemma4:latest'), true);
        assert.equal(policy.getIsAllowed(service(['bge-m3']), 'gemma4:latest'), false);
        assert.equal(policy.getIsAllowed(service(['*']), 'qwen3:8b'), true);
    });

    it('shows an alias only to services allowed to use its target', () => {
        assert.deepEqual(policy.getVisibleAliases(service(['gemma4'])), [{ alias: 'chat', target: 'gemma4:latest' }]);
        assert.deepEqual(policy.getVisibleAliases(service(['bge-m3'])), []);
    });
});

describe('prepareModelRequest', () => {
    it('resolves the alias, pins the model and sets its context', () => {
        const { body, model, truncatedContext } = prepareModelRequest({
            route: CHAT,
            body: { model: 'chat', keep_alive: 0, options: { num_ctx: 32_768, temperature: 0, num_thread: 4, num_gpu: 0, use_mmap: false }, messages: [] },
            service: service(['chat']),
            policy,
        });
        assert.equal(model, 'gemma4:latest');
        assert.equal(body.keep_alive, -1);
        assert.deepEqual(body.options, { num_ctx: 16_384, temperature: 0 });
        assert.equal(truncatedContext, 32_768);
    });

    it('gives every request to a model the same context, so Ollama never reloads it', () => {
        const smaller = prepareModelRequest({ route: CHAT, body: { model: 'qwen3:8b', options: { num_ctx: 2_048 } }, service: service(['*']), policy });
        const none = prepareModelRequest({ route: EMBED, body: { model: 'bge-m3', input: 'x' }, service: service(['*']), policy });
        assert.deepEqual(smaller.body.options, { num_ctx: 8_192 });
        assert.equal(smaller.truncatedContext, undefined);
        assert.deepEqual(none.body.options, { num_ctx: 8_192 });
    });

    it('leaves the context to Ollama when the hub has none, dropping the client value', () => {
        const unset = createModelPolicy({ aliases: {}, pinned: [], context: {} }, { keepAlive: '5m' });
        const { body } = prepareModelRequest({ route: CHAT, body: { model: 'qwen3:8b', options: { num_ctx: 2_048, num_batch: 64 } }, service: service(['*']), policy: unset });
        assert.equal('options' in body, false);
    });

    it('passes OpenAI requests without touching options', () => {
        const { body } = prepareModelRequest({ route: OPENAI_CHAT, body: { model: 'chat', messages: [] }, service: service(['*']), policy });
        assert.equal('options' in body, false);
    });

    it('applies the default keep_alive to models that are not pinned', () => {
        const { body } = prepareModelRequest({ route: CHAT, body: { model: 'qwen3:8b', keep_alive: '24h' }, service: service(['*']), policy });
        assert.equal(body.keep_alive, '5m');
    });

    it('refuses an alias for embeddings', () => {
        assert.throws(
            () => prepareModelRequest({ route: EMBED, body: { model: 'chat', input: 'x' }, service: service(['*']), policy }),
            (error: HubError) => error.status === 400,
        );
    });

    it('refuses a model the service may not use', () => {
        assert.throws(
            () => prepareModelRequest({ route: CHAT, body: { model: 'qwen3:8b' }, service: service(['chat']), policy }),
            (error: HubError) => error.status === 403,
        );
    });

    it('refuses a body without a model', () => {
        assert.throws(() => prepareModelRequest({ route: CHAT, body: [], service: service(['*']), policy }), (error: HubError) => error.status === 400);
        assert.throws(() => prepareModelRequest({ route: CHAT, body: { model: '' }, service: service(['*']), policy }), (error: HubError) => error.status === 400);
    });

    it('applies the same rules to OpenAI requests and refuses aliases for OpenAI embeddings', () => {
        const { body, model } = prepareModelRequest({ route: OPENAI_CHAT, body: { model: 'chat', keep_alive: 0, messages: [] }, service: service(['chat']), policy });
        assert.equal(model, 'gemma4:latest');
        assert.equal(body.keep_alive, -1);
        assert.throws(
            () => prepareModelRequest({ route: OPENAI_EMBED, body: { model: 'chat', input: 'x' }, service: service(['*']), policy }),
            (error: HubError) => error.status === 400,
        );
    });

    it('asks Ollama for token usage on an OpenAI stream and hides it from a client that did not ask', () => {
        const hidden = prepareModelRequest({ route: OPENAI_CHAT, body: { model: 'chat', stream: true, messages: [] }, service: service(['*']), policy });
        assert.deepEqual(hidden.body.stream_options, { include_usage: true });
        assert.equal(hidden.isUsageHidden, true);

        const requested = prepareModelRequest({ route: OPENAI_CHAT, body: { model: 'chat', stream: true, stream_options: { include_usage: true }, messages: [] }, service: service(['*']), policy });
        assert.equal(requested.isUsageHidden, false);

        const whole = prepareModelRequest({ route: OPENAI_CHAT, body: { model: 'chat', messages: [] }, service: service(['*']), policy });
        assert.equal(whole.body.stream_options, undefined);
        assert.equal(whole.isUsageHidden, false);
    });
});
