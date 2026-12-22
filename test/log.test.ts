import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLog } from '../src/log.ts';

function createDirectory(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'llm-hub-log-'));
}

async function waitFor(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(condition(), 'condition was not met in time');
}

describe('createLog', () => {
    it('writes each entry to stdout and to the file of the day', async () => {
        const printed: string[] = [];
        const directory = createDirectory();
        const log = createLog({ directory, retentionDays: 14 }, (line) => printed.push(line));

        log.write({ service: 'bot', status: 200 });
        log.write({ service: 'rag', status: 500 });
        await log.close();

        const today = new Date().toISOString().slice(0, 10);
        const lines = fs.readFileSync(path.join(directory, `${today}.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
        assert.deepEqual(lines.map(({ service, status }) => ({ service, status })), [{ service: 'bot', status: 200 }, { service: 'rag', status: 500 }]);
        assert.deepEqual(printed.map((line) => JSON.parse(line).service), ['bot', 'rag']);
    });

    it('stores bodies in a file per request', async () => {
        const directory = createDirectory();
        const log = createLog({ directory, retentionDays: 14 }, () => {});

        log.writeBodies({ requestId: 'abc', service: 'bot', endpoint: '/api/chat', model: 'gemma4:latest', status: 200, request: { messages: [] }, response: '{"done":true}' });

        const folder = path.join(directory, 'bodies', new Date().toISOString().slice(0, 10));
        await waitFor(() => fs.existsSync(folder) && fs.readdirSync(folder).length === 1);
        const [name] = fs.readdirSync(folder);
        assert.match(name, /^\d{6}-bot-abc\.json$/);
        await waitFor(() => fs.readFileSync(path.join(folder, name), 'utf8').endsWith('\n'));
        const record = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
        assert.deepEqual(record, { ...record, requestId: 'abc', request: { messages: [] }, response: '{"done":true}' });
    });

    it('removes days older than the retention', async () => {
        const directory = createDirectory();
        fs.mkdirSync(path.join(directory, 'bodies', '2000-01-01'), { recursive: true });
        fs.writeFileSync(path.join(directory, '2000-01-01.jsonl'), '');
        fs.writeFileSync(path.join(directory, 'notes.txt'), '');
        const log = createLog({ directory, retentionDays: 1 }, () => {});

        log.write({ message: 'start' });
        await log.close();

        const today = new Date().toISOString().slice(0, 10);
        assert.deepEqual(fs.readdirSync(directory).sort(), [`${today}.jsonl`, 'bodies', 'notes.txt']);
        assert.deepEqual(fs.readdirSync(path.join(directory, 'bodies')), []);
    });

    it('prints only to stdout without a directory', async () => {
        const printed: string[] = [];
        const log = createLog({ retentionDays: 14 }, (line) => printed.push(line));

        log.write({ message: 'start' });
        log.writeBodies({ requestId: 'abc', service: 'bot', endpoint: '/api/chat', model: 'gemma4:latest', status: 200, request: {}, response: '' });
        await log.close();

        assert.equal(printed.length, 1);
    });
});
