import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HubError } from '../src/errors.ts';
import { createScheduler, type Lease, type SlotRequest } from '../src/scheduler.ts';

function createTestScheduler(overrides: Partial<Parameters<typeof createScheduler>[0]> = {}) {
    return createScheduler({ hosts: ['http://a'], slotsPerHost: 1, maxQueueLength: 10, waitTimeoutMs: 1_000, ...overrides });
}

function request(service: string, priority: SlotRequest['priority'] = 'interactive', maxConcurrent = 1, signal?: AbortSignal, model = 'chat'): SlotRequest {
    return { service, model, priority, maxConcurrent, signal };
}

describe('scheduler', () => {
    it('grants a free slot immediately', async () => {
        const scheduler = createTestScheduler();
        const lease = await scheduler.acquire(request('bot'));
        assert.equal(lease.host, 'http://a');
        assert.deepEqual(scheduler.getState().byService, { bot: { active: 1, queued: 0 } });
    });

    it('serves interactive requests before background ones', async () => {
        const scheduler = createTestScheduler();
        const first = await scheduler.acquire(request('rag', 'interactive', 5));
        const order: string[] = [];
        const background = scheduler.acquire(request('rag', 'background', 5)).then((lease) => { order.push('background'); return lease; });
        const interactive = scheduler.acquire(request('bot', 'interactive')).then((lease) => { order.push('interactive'); return lease; });

        first.release();
        (await interactive).release();
        await background;
        assert.deepEqual(order, ['interactive', 'background']);
    });

    it('keeps one service within its concurrency limit while another waits', async () => {
        const scheduler = createTestScheduler({ slotsPerHost: 3 });
        await scheduler.acquire(request('rag', 'background', 1));
        const blocked = scheduler.acquire(request('rag', 'background', 1));
        const other = await scheduler.acquire(request('bot', 'background', 1));

        assert.equal(other.host, 'http://a');
        assert.deepEqual(scheduler.getState().byService.rag, { active: 1, queued: 1 });
        blocked.catch(() => {});
    });

    it('gives a freed slot to the service with fewer active requests', async () => {
        const scheduler = createTestScheduler({ slotsPerHost: 2 });
        const ragFirst = await scheduler.acquire(request('rag', 'background', 5));
        await scheduler.acquire(request('rag', 'background', 5));
        const order: string[] = [];
        const ragNext = scheduler.acquire(request('rag', 'background', 5)).then(() => order.push('rag'));
        const bot = scheduler.acquire(request('bot', 'background', 5)).then(() => order.push('bot'));

        ragFirst.release();
        await bot;
        assert.deepEqual(order, ['bot']);
        ragNext.catch(() => {});
    });

    it('rejects with 503 when the queue is full', async () => {
        const scheduler = createTestScheduler({ maxQueueLength: 1 });
        await scheduler.acquire(request('bot'));
        const queued = scheduler.acquire(request('bot'));

        await assert.rejects(scheduler.acquire(request('rag')), (error: HubError) => error.status === 503 && error.retryAfterSeconds === 5);
        assert.equal(scheduler.getState().queued, 1);
        queued.catch(() => {});
    });

    it('rejects with 503 when no slot frees up in time', async () => {
        const scheduler = createTestScheduler({ waitTimeoutMs: 20 });
        await scheduler.acquire(request('bot'));

        await assert.rejects(scheduler.acquire(request('rag')), (error: HubError) => error.status === 503);
        assert.equal(scheduler.getState().queued, 0);
    });

    it('drops a waiting request when its caller aborts', async () => {
        const scheduler = createTestScheduler();
        const lease = await scheduler.acquire(request('bot'));
        const controller = new AbortController();
        const waiting = scheduler.acquire(request('rag', 'interactive', 1, controller.signal));

        controller.abort();
        await assert.rejects(waiting, { name: 'AbortError' });
        assert.equal(scheduler.getState().queued, 0);
        lease.release();
        assert.equal(scheduler.getState().active, 0);
    });

    it('ignores a second release of the same lease', async () => {
        const scheduler = createTestScheduler({ slotsPerHost: 2 });
        const lease = await scheduler.acquire(request('bot', 'interactive', 2));
        await scheduler.acquire(request('bot', 'interactive', 2));

        lease.release();
        lease.release();
        assert.equal(scheduler.getState().active, 1);
    });

    it('prefers a healthy host over one that just failed', async () => {
        const scheduler = createTestScheduler({ hosts: ['http://a', 'http://b'] });
        const failing: Lease = await scheduler.acquire(request('bot'));
        assert.equal(failing.host, 'http://a');
        failing.release({ isHostFailure: true });

        const next = await scheduler.acquire(request('bot'));
        assert.equal(next.host, 'http://b');
    });

    it('keeps separate slots per model, so embeddings never wait for a chat', async () => {
        const scheduler = createTestScheduler();
        await scheduler.acquire(request('bot', 'interactive', 5, undefined, 'gemma4:latest'));
        const embedding = await scheduler.acquire(request('rag', 'background', 5, undefined, 'bge-m3:latest'));
        const secondChat = scheduler.acquire(request('rag', 'interactive', 5, undefined, 'gemma4:latest'));

        assert.equal(embedding.host, 'http://a');
        assert.deepEqual(scheduler.getState().byModel, {
            'gemma4:latest': { active: 1, queued: 1 },
            'bge-m3:latest': { active: 1, queued: 0 },
        });
        embedding.release();
        assert.equal(scheduler.getState().byModel['gemma4:latest'].queued, 1);
        void secondChat.catch(() => {});
    });
});
