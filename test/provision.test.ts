import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ServiceConfig } from '../src/config.ts';
import { createModelPolicy } from '../src/models.ts';
import { getExpectedModels, getHostModels, pullMissingModels, warmUpModels } from '../src/provision.ts';

function service(models: string[]): ServiceConfig {
    return { name: 'bot', keyHash: 'a'.repeat(64), models, maxConcurrent: 1, maxPriority: 'interactive', defaultPriority: 'background' };
}

describe('getExpectedModels', () => {
    it('collects pinned models, alias targets and explicit service models once', () => {
        const models = { aliases: { chat: 'gemma4' }, pinned: ['gemma4', 'bge-m3'], context: {} };
        const expected = getExpectedModels({ models, services: [service(['chat', 'qwen3:8b']), service(['*'])] }, createModelPolicy(models, { keepAlive: '5m' }));
        assert.deepEqual(expected, ['bge-m3:latest', 'gemma4:latest', 'qwen3:8b']);
    });
});

describe('pullMissingModels', () => {
    const installed = new Set(['gemma4:latest']);
    const pulled: string[] = [];
    let host = '';
    const server = http.createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
            chunks.push(chunk);
        }
        if (request.url === '/api/tags') {
            response.end(JSON.stringify({ models: [...installed].map((name) => ({ name })) }));
            return;
        }
        const { model } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (model === 'broken:latest') {
            response.writeHead(500);
            response.end(JSON.stringify({ error: 'pull model manifest: file does not exist' }));
            return;
        }
        pulled.push(model);
        installed.add(model);
        response.end(JSON.stringify({ status: 'success' }));
    });

    before(async () => {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(() => server.close());

    it('pulls only the missing models and keeps going after a failure', async () => {
        const logs: Array<Record<string, unknown>> = [];
        await pullMissingModels({ hosts: [host], expected: ['broken:latest', 'gemma4:latest', 'bge-m3:latest'], controlTimeoutMs: 1_000, log: (entry) => logs.push(entry) });

        assert.deepEqual(pulled, ['bge-m3:latest']);
        assert.ok(logs.some((entry) => entry.level === 'warn' && String(entry.message).includes('broken:latest')));
        assert.deepEqual(await getHostModels(host, ['bge-m3:latest', 'broken:latest'], 1_000), { host, isReachable: true, missing: ['broken:latest'] });
    });

    it('skips a host that never answers', async () => {
        const logs: Array<Record<string, unknown>> = [];
        await pullMissingModels({ hosts: ['http://127.0.0.1:1'], expected: ['bge-m3:latest'], controlTimeoutMs: 200, log: (entry) => logs.push(entry), waitAttempts: 2, waitDelayMs: 10 });

        assert.equal(logs.length, 1);
        assert.equal(logs[0].level, 'warn');
    });
});

describe('warmUpModels', () => {
    const received: Array<{ path: string; body: any }> = [];
    let host = '';
    const server = http.createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
            chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (request.url === '/api/show') {
            response.end(JSON.stringify({ capabilities: body.model.startsWith('bge-m3') ? ['embedding'] : ['completion'] }));
            return;
        }
        received.push({ path: request.url ?? '', body });
        response.end(JSON.stringify({ done: true }));
    });

    before(async () => {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(() => server.close());

    it('loads pinned models with the context requests will use, by the right endpoint', async () => {
        const policy = createModelPolicy({ aliases: {}, pinned: ['gemma4', 'bge-m3'], context: { gemma4: 16_384 } }, { keepAlive: '5m', contextLength: 8_192 });
        await warmUpModels({ hosts: [host], policy, log: () => {} });

        assert.deepEqual(received, [
            { path: '/api/generate', body: { model: 'gemma4:latest', keep_alive: -1, options: { num_ctx: 16_384 } } },
            { path: '/api/embed', body: { model: 'bge-m3:latest', keep_alive: -1, options: { num_ctx: 8_192 }, input: [] } },
        ]);
    });
});
