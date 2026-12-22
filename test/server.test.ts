import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { getKeyHash } from '../src/auth.ts';
import type { HubConfig } from '../src/config.ts';
import type { BodyRecord } from '../src/log.ts';
import { createHubServer } from '../src/server.ts';

const BOT_KEY = 'hub_bot_test_key';
const RAG_KEY = 'hub_rag_test_key';

interface ReceivedRequest {
    path: string;
    body: any;
}

/** Ollama в миниатюре: запоминает запросы, чат отвечает потоком, `slow` держит ответ до команды. */
function createFakeOllama() {
    const received: ReceivedRequest[] = [];
    const pendingReleases: Array<() => void> = [];
    let closedEarly = 0;

    const server = http.createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
            chunks.push(chunk);
        }
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
        received.push({ path: request.url ?? '', body });

        if (request.url === '/api/tags') {
            response.end(JSON.stringify({ models: [
                { name: 'gemma4:latest', model: 'gemma4:latest', digest: 'g4' },
                { name: 'bge-m3:latest', model: 'bge-m3:latest', digest: 'b3' },
                { name: 'qwen3:8b', model: 'qwen3:8b', digest: 'q3' },
            ] }));
            return;
        }
        if (request.url === '/api/show') {
            response.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
            return;
        }
        if (request.url === '/api/embed') {
            response.end(JSON.stringify({ embeddings: [[0.1, 0.2]], prompt_eval_count: 3 }));
            return;
        }
        if (request.url === '/v1/embeddings') {
            response.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', embedding: [0.1], index: 0 }], usage: { prompt_tokens: 4, total_tokens: 4 } }));
            return;
        }
        if (request.url === '/v1/chat/completions') {
            const usage = { prompt_tokens: 9, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 2, total_tokens: 11 };
            if (!body.stream) {
                response.end(JSON.stringify({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Hi' } }], usage }));
                return;
            }
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.write('data: {"choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n');
            if (body.stream_options?.include_usage) {
                response.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
            }
            response.end('data: [DONE]\n\n');
            return;
        }
        if (body?.messages?.[0]?.content === 'slow') {
            response.writeHead(200, { 'content-type': 'application/x-ndjson' });
            response.write('{"message":{"content":"wait"},"done":false}\n');
            response.on('close', () => {
                if (!response.writableFinished) {
                    closedEarly += 1;
                }
            });
            await new Promise<void>((resolve) => pendingReleases.push(resolve));
            response.end('{"done":true,"prompt_eval_count":1,"eval_count":1}\n');
            return;
        }
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.write('{"message":{"content":"Hel"},"done":false}\n');
        response.end('{"message":{"content":"lo"},"done":true,"prompt_eval_count":12,"eval_count":2}\n');
    });

    return {
        server,
        received,
        releaseAll: () => pendingReleases.splice(0).forEach((release) => release()),
        getClosedEarly: () => closedEarly,
    };
}

function listen(server: http.Server): Promise<string> {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

async function waitFor(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(condition(), 'condition was not met in time');
}

describe('hub server', () => {
    const ollama = createFakeOllama();
    let hubUrl = '';
    let hub: ReturnType<typeof createHubServer>;
    const logs: Array<Record<string, unknown>> = [];
    const bodies: BodyRecord[] = [];

    before(async () => {
        const ollamaUrl = await listen(ollama.server);
        const config: HubConfig = {
            listen: { host: '127.0.0.1', port: 0 },
            stateDirectory: '/tmp/llm-hub-test',
            tunnel: { kind: 'none', hostname: 'llm-hub' },
            localOllama: { isManaged: false, maxLoadedModels: 2, kvCacheType: 'q8_0' },
            isPullingMissingModels: false,
            isWarmingUp: false,
            ollamaHosts: [ollamaUrl],
            slotsPerHost: 1,
            queue: { maxLength: 1, waitTimeoutMs: 5_000 },
            requestTimeoutMs: 5_000,
            controlTimeoutMs: 1_000,
            maxBodyBytes: 1_024,
            keepAlive: '5m',
            log: { retentionDays: 1, bodyServices: ['bot'] },
            models: { aliases: { chat: 'gemma4' }, pinned: ['gemma4'], context: { gemma4: 8_192 } },
            services: [
                { name: 'bot', keyHash: getKeyHash(BOT_KEY), models: ['chat'], maxConcurrent: 1, maxPriority: 'interactive', defaultPriority: 'background' },
                { name: 'rag', keyHash: getKeyHash(RAG_KEY), models: ['gemma4', 'bge-m3'], maxConcurrent: 2, maxPriority: 'interactive', defaultPriority: 'interactive' },
            ],
        };
        hub = createHubServer(config, { log: (entry) => logs.push(entry), logBodies: (record) => bodies.push(record) });
        hubUrl = await listen(hub.server);
    });

    after(() => {
        ollama.releaseAll();
        hub.server.closeAllConnections();
        hub.server.close();
        ollama.server.closeAllConnections();
        ollama.server.close();
    });

    beforeEach(() => {
        ollama.received.length = 0;
        logs.length = 0;
        bodies.length = 0;
    });

    function call(path: string, { key = BOT_KEY, body, headers = {}, signal }: { key?: string | null; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
        return fetch(`${hubUrl}${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), 'content-type': 'application/json', ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal,
        });
    }

    it('answers health checks without a key', async () => {
        const response = await call('/healthz', { key: null });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { status: 'ok', active: 0, queued: 0, capacity: 1 });
    });

    it('is ready when a host has every configured model', async () => {
        const response = await call('/readyz', { key: null });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ready: true, hosts: [{ host: hub.config.ollamaHosts[0], isReachable: true, missing: [] }] });
    });

    it('rejects a missing or unknown key', async () => {
        assert.equal((await call('/api/tags', { key: null })).status, 401);
        assert.equal((await call('/api/tags', { key: 'hub_wrong' })).status, 401);
        assert.equal(ollama.received.length, 0);
    });

    it('lists only the models a service may use, with its aliases', async () => {
        const bot: any = await (await call('/api/tags')).json();
        assert.deepEqual(bot.models.map((model: any) => model.name), ['gemma4:latest', 'chat']);
        assert.equal(bot.models[1].digest, 'g4');

        const rag: any = await (await call('/api/tags', { key: RAG_KEY })).json();
        assert.deepEqual(rag.models.map((model: any) => model.name), ['gemma4:latest', 'bge-m3:latest', 'chat']);
    });

    it('streams a chat through, rewriting model, keep_alive and context', async () => {
        const response = await call('/api/chat', { body: { model: 'chat', keep_alive: 0, options: { num_ctx: 32_768 }, messages: [{ role: 'user', content: 'hi' }] } });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'application/x-ndjson');
        const lines = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
        assert.equal(lines.map((line) => line.message.content).join(''), 'Hello');

        const forwarded = ollama.received.find((entry) => entry.path === '/api/chat')!.body;
        assert.equal(forwarded.model, 'gemma4:latest');
        assert.equal(forwarded.keep_alive, -1);
        assert.equal(forwarded.options.num_ctx, 8_192);
        assert.deepEqual(logs[0], { ...logs[0], service: 'bot', priority: 'background', status: 200, promptTokens: 12, outputTokens: 2, contextRequested: 32_768 });
    });

    it('tags each model call with a request id and keeps bodies of listed services', async () => {
        const response = await call('/api/chat', { body: { model: 'chat', messages: [{ role: 'user', content: 'hi' }] } });
        const responseText = await response.text();
        const requestId = response.headers.get('x-hub-request-id');
        assert.match(requestId ?? '', /^[0-9a-f-]{36}$/);
        assert.equal(logs[0].requestId, requestId);
        assert.deepEqual(bodies, [{
            requestId,
            service: 'bot',
            endpoint: '/api/chat',
            model: 'gemma4:latest',
            status: 200,
            request: ollama.received.find((entry) => entry.path === '/api/chat')!.body,
            response: responseText,
        }]);

        await (await call('/api/chat', { key: RAG_KEY, body: { model: 'gemma4', messages: [] } })).text();
        assert.equal(bodies.length, 1);
    });

    it('honours a requested priority within the key ceiling', async () => {
        await (await call('/api/chat', { headers: { 'x-priority': 'interactive' }, body: { model: 'chat', messages: [] } })).text();
        assert.equal(logs[0].priority, 'interactive');
    });

    it('refuses models outside the service list and aliases for embeddings', async () => {
        const forbidden = await call('/api/chat', { body: { model: 'qwen3:8b', messages: [] } });
        assert.equal(forbidden.status, 403);
        assert.match(((await forbidden.json()) as any).error, /not allowed/);

        assert.equal((await call('/api/embed', { key: RAG_KEY, body: { model: 'chat', input: 'x' } })).status, 400);
        assert.equal((await call('/api/embed', { key: RAG_KEY, body: { model: 'bge-m3', input: 'x' } })).status, 200);
        assert.deepEqual(ollama.received.map((entry) => entry.path), ['/api/embed']);
    });

    it('checks access for /api/show and forwards the resolved name', async () => {
        assert.equal((await call('/api/show', { body: { model: 'bge-m3' } })).status, 403);
        const allowed = await call('/api/show', { body: { model: 'chat' } });
        assert.deepEqual(await allowed.json(), { capabilities: ['completion', 'tools'] });
        assert.equal(ollama.received[0].body.model, 'gemma4:latest');
    });

    it('blocks endpoints that change the host', async () => {
        assert.equal((await call('/api/pull', { body: { model: 'llama3' } })).status, 404);
        assert.equal((await call('/api/delete', { body: { model: 'gemma4' } })).status, 404);
        assert.equal(ollama.received.length, 0);
    });

    it('rejects oversized and malformed bodies', async () => {
        assert.equal((await call('/api/chat', { body: { model: 'chat', messages: [{ role: 'user', content: 'x'.repeat(2_000) }] } })).status, 413);
        const malformed = await fetch(`${hubUrl}/api/chat`, { method: 'POST', headers: { authorization: `Bearer ${BOT_KEY}` }, body: '{' });
        assert.equal(malformed.status, 400);
    });

    it('answers 503 with Retry-After when the slot and the queue are taken', async () => {
        const holding = await call('/api/chat', { key: RAG_KEY, body: { model: 'gemma4', messages: [{ role: 'user', content: 'slow' }] } });
        const queued = call('/api/chat', { key: RAG_KEY, body: { model: 'gemma4', messages: [] } });
        await waitFor(() => hub.scheduler.getState().queued === 1);

        const rejected = await call('/api/chat', { body: { model: 'chat', messages: [] } });
        assert.equal(rejected.status, 503);
        assert.equal(rejected.headers.get('retry-after'), '5');

        ollama.releaseAll();
        await holding.text();
        assert.equal((await queued).status, 200);
        await (await queued).text();
    });

    it('frees the slot and aborts Ollama when the client disconnects', async () => {
        const controller = new AbortController();
        const response = await call('/api/chat', { body: { model: 'chat', messages: [{ role: 'user', content: 'slow' }] }, signal: controller.signal });
        assert.equal(response.status, 200);
        const closedBefore = ollama.getClosedEarly();

        controller.abort();
        await waitFor(() => hub.scheduler.getState().active === 0);
        await waitFor(() => ollama.getClosedEarly() === closedBefore + 1);
        assert.equal(logs.at(-1)?.status, 'cancelled');
        ollama.releaseAll();
    });

    it('reports usage per service', async () => {
        await (await call('/api/embed', { key: RAG_KEY, body: { model: 'bge-m3', input: 'x' } })).text();
        const { usage, scheduler }: any = await (await call('/metrics')).json();
        assert.equal(scheduler.capacity, 1);
        assert.ok(usage.services.rag.requests >= 1);
        assert.ok(usage.services.rag.promptTokens >= 3);
    });

    describe('OpenAI-compatible API', () => {
        it('lists allowed models and aliases as OpenAI models', async () => {
            const list: any = await (await call('/v1/models')).json();
            assert.equal(list.object, 'list');
            assert.deepEqual(list.data.map((model: any) => model.id), ['gemma4:latest', 'chat']);

            const alias: any = await (await call('/v1/models/chat')).json();
            assert.equal(alias.id, 'chat');
            const hidden = await call('/v1/models/qwen3:8b');
            assert.equal(hidden.status, 404);
            assert.equal(((await hidden.json()) as any).error.type, 'not_found_error');
        });

        it('answers auth errors in the OpenAI format', async () => {
            const response = await call('/v1/chat/completions', { key: null, body: { model: 'chat', messages: [] } });
            assert.equal(response.status, 401);
            assert.deepEqual(await response.json(), { error: { message: 'missing or unknown hub key', type: 'authentication_error', code: null } });
        });

        it('relays a chat completion with the alias resolved and the model pinned', async () => {
            const response = await call('/v1/chat/completions', { headers: { 'x-priority': 'interactive' }, body: { model: 'chat', messages: [{ role: 'user', content: 'hi' }] } });
            const completion: any = await response.json();
            assert.equal(completion.choices[0].message.content, 'Hi');

            const forwarded = ollama.received.find((entry) => entry.path === '/v1/chat/completions')!.body;
            assert.equal(forwarded.model, 'gemma4:latest');
            assert.equal(forwarded.keep_alive, -1);
            assert.deepEqual(logs[0], { ...logs[0], endpoint: '/v1/chat/completions', priority: 'interactive', promptTokens: 9, outputTokens: 2 });
        });

        it('counts tokens of a stream but hides the usage event the client did not ask for', async () => {
            const text = await (await call('/v1/chat/completions', { body: { model: 'chat', stream: true, messages: [] } })).text();
            assert.equal(text, 'data: {"choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n');
            assert.equal(ollama.received[0].body.stream_options.include_usage, true);
            assert.equal(logs[0].outputTokens, 2);
        });

        it('keeps the usage event for a client that asked for it', async () => {
            const text = await (await call('/v1/chat/completions', { body: { model: 'chat', stream: true, stream_options: { include_usage: true }, messages: [] } })).text();
            assert.match(text, /"completion_tokens":2/);
        });

        it('relays embeddings by exact name only', async () => {
            const alias = await call('/v1/embeddings', { key: RAG_KEY, body: { model: 'chat', input: 'x' } });
            assert.equal(alias.status, 400);
            assert.equal(((await alias.json()) as any).error.type, 'invalid_request_error');

            const exact: any = await (await call('/v1/embeddings', { key: RAG_KEY, body: { model: 'bge-m3', input: 'x' } })).json();
            assert.deepEqual(exact.data[0].embedding, [0.1]);
            assert.equal(logs.at(-1)?.promptTokens, 4);
        });

        it('refuses OpenAI endpoints the hub does not relay', async () => {
            const response = await call('/v1/images/generations', { body: { prompt: 'x' } });
            assert.equal(response.status, 404);
            assert.equal(((await response.json()) as any).error.type, 'not_found_error');
        });
    });

    describe('documentation', () => {
        const PAGES = ['GET /docs', 'GET /swagger', 'GET /openapi.json'];

        function getDocumentedRoutes(document: any): string[] {
            return Object.entries(document.paths).flatMap(([path, operations]: [string, any]) =>
                Object.keys(operations).map((method) => `${method.toUpperCase()} ${path}`));
        }

        function getBrokenReferences(document: any): string[] {
            const broken: string[] = [];
            const visit = (node: any) => {
                if (node === null || typeof node !== 'object') {
                    return;
                }
                if (typeof node.$ref === 'string') {
                    const target = node.$ref.replace(/^#\//, '').split('/').reduce((current: any, key: string) => current?.[key], document);
                    if (target === undefined) {
                        broken.push(node.$ref);
                    }
                }
                Object.values(node).forEach(visit);
            };
            visit(document);
            return broken;
        }

        it('documents exactly the routes the hub serves', async () => {
            const document: any = await (await call('/openapi.json', { key: null })).json();
            const served = hub.getRoutes().filter((route) => !PAGES.includes(route)).sort();
            assert.deepEqual(getDocumentedRoutes(document).sort(), served);
        });

        it('has no dangling references and lists the models of this hub', async () => {
            const document: any = await (await call('/openapi.json', { key: null })).json();
            assert.equal(document.openapi, '3.1.0');
            assert.deepEqual(getBrokenReferences(document), []);
            assert.deepEqual(document.components.schemas.ModelName.examples, ['chat', 'bge-m3:latest', 'gemma4:latest']);
        });

        it('serves both documentation pages without a key, with pinned scripts', async () => {
            for (const path of ['/docs', '/swagger']) {
                const response = await call(path, { key: null });
                assert.equal(response.status, 200);
                assert.match(response.headers.get('content-type') ?? '', /text\/html/);
                const page = await response.text();
                assert.match(page, /integrity="sha384-/);
                assert.match(page, /\/openapi\.json/);
            }
        });
    });
});
