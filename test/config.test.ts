import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig, parseHubFile } from '../src/config.ts';

const HASH = 'b'.repeat(64);

function writeConfig(content: unknown): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-config-'));
    const file = path.join(directory, 'hub.config.json');
    fs.writeFileSync(file, JSON.stringify(content));
    return file;
}

describe('parseHubFile', () => {
    it('fills service defaults', () => {
        const { services, models } = parseHubFile({ services: [{ name: 'bot', keyHash: HASH, models: ['chat'] }] });
        assert.deepEqual(services[0], { name: 'bot', keyHash: HASH, models: ['chat'], maxConcurrent: 1, maxPriority: 'interactive', defaultPriority: 'background' });
        assert.deepEqual(models, { aliases: {}, pinned: [], context: {} });
    });

    it('rejects a plain key instead of its hash', () => {
        assert.throws(() => parseHubFile({ services: [{ name: 'bot', keyHash: 'hub_secret', models: ['*'] }] }), /keyHash/);
    });

    it('rejects duplicate services', () => {
        const entry = { name: 'bot', keyHash: HASH, models: ['*'] };
        assert.throws(() => parseHubFile({ services: [entry, { ...entry, keyHash: 'c'.repeat(64) }] }), /unique/);
    });

    it('rejects a default priority above the ceiling', () => {
        assert.throws(
            () => parseHubFile({ services: [{ name: 'bot', keyHash: HASH, models: ['*'], maxPriority: 'background', defaultPriority: 'interactive' }] }),
            /defaultPriority/,
        );
    });
});

describe('loadConfig', () => {
    it('reads defaults and trims host slashes', () => {
        const config = loadConfig({ HUB_CONFIG: writeConfig({ services: [{ name: 'bot', keyHash: HASH, models: ['*'] }] }), OLLAMA_HOSTS: 'http://a:11434/, http://b:11434' });
        assert.deepEqual(config.listen, { host: '127.0.0.1', port: 11500 });
        assert.deepEqual(config.ollamaHosts, ['http://a:11434', 'http://b:11434']);
        assert.equal(config.slotsPerHost, 1);
        assert.equal(config.keepAlive, '5m');
    });

    it('starts the tunnel, manages local Ollama and pulls models by default', () => {
        const config = loadConfig({ HUB_CONFIG: writeConfig({ services: [{ name: 'bot', keyHash: HASH, models: ['*'] }] }) });
        assert.deepEqual(config.tunnel, { kind: 'tailscale', hostname: 'llm-hub', authKey: undefined });
        assert.deepEqual(config.localOllama, { isManaged: true, maxLoadedModels: 2, contextLength: undefined, kvCacheType: 'q8_0' });
        assert.equal(config.isPullingMissingModels, true);
        assert.equal(config.isWarmingUp, true);
        assert.equal(path.basename(config.stateDirectory), '.hub');
    });

    it('rejects an unknown KV cache type', () => {
        const file = writeConfig({ services: [{ name: 'bot', keyHash: HASH, models: ['*'] }] });
        assert.throws(() => loadConfig({ HUB_CONFIG: file, OLLAMA_KV_CACHE_TYPE: 'q2' }), /OLLAMA_KV_CACHE_TYPE/);
    });

    it('rejects an unknown tunnel and a malformed flag', () => {
        const file = writeConfig({ services: [{ name: 'bot', keyHash: HASH, models: ['*'] }] });
        assert.throws(() => loadConfig({ HUB_CONFIG: file, HUB_TUNNEL: 'ngrok' }), /HUB_TUNNEL/);
        assert.throws(() => loadConfig({ HUB_CONFIG: file, HUB_MANAGE_OLLAMA: 'yes' }), /HUB_MANAGE_OLLAMA/);
    });

    it('writes the request log to ./logs and keeps no bodies by default', () => {
        const config = loadConfig({ HUB_CONFIG: writeConfig({ services: [{ name: 'bot', keyHash: HASH, models: ['*'] }] }) });
        assert.equal(path.basename(config.log.directory!), 'logs');
        assert.equal(config.log.retentionDays, 14);
        assert.deepEqual(config.log.bodyServices, []);
        const disabled = loadConfig({ HUB_CONFIG: writeConfig({ services: [{ name: 'bot', keyHash: HASH, models: ['*'] }] }), HUB_LOG_DIR: 'none' });
        assert.equal(disabled.log.directory, undefined);
    });

    it('keeps bodies only for known services', () => {
        const file = writeConfig({ services: [{ name: 'bot', keyHash: HASH, models: ['*'] }] });
        assert.deepEqual(loadConfig({ HUB_CONFIG: file, HUB_LOG_BODIES: 'bot' }).log.bodyServices, ['bot']);
        assert.deepEqual(loadConfig({ HUB_CONFIG: file, HUB_LOG_BODIES: '*' }).log.bodyServices, ['*']);
        assert.throws(() => loadConfig({ HUB_CONFIG: file, HUB_LOG_BODIES: 'bot, rag' }), /HUB_LOG_BODIES names unknown services: rag/);
    });

    it('rejects an invalid number', () => {
        const file = writeConfig({ services: [{ name: 'bot', keyHash: HASH, models: ['*'] }] });
        assert.throws(() => loadConfig({ HUB_CONFIG: file, HUB_SLOTS_PER_HOST: '0' }), /HUB_SLOTS_PER_HOST/);
    });
});
