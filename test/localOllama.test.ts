import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findExecutable } from '../src/childProcess.ts';
import { getOllamaEnvironment } from '../src/localOllama.ts';

describe('local Ollama', () => {
    it('configures Ollama with the hub slots and a compact KV cache', () => {
        assert.deepEqual(getOllamaEnvironment('http://127.0.0.1:11434', { slots: 2, maxLoadedModels: 2, contextLength: 16_384, kvCacheType: 'q8_0' }), {
            OLLAMA_HOST: '127.0.0.1:11434',
            OLLAMA_NUM_PARALLEL: '2',
            OLLAMA_MAX_LOADED_MODELS: '2',
            OLLAMA_FLASH_ATTENTION: '1',
            OLLAMA_KV_CACHE_TYPE: 'q8_0',
            OLLAMA_CONTEXT_LENGTH: '16384',
        });
    });

    it('leaves the context length to Ollama when it is not set', () => {
        assert.equal('OLLAMA_CONTEXT_LENGTH' in getOllamaEnvironment('http://localhost:11434', { slots: 1, maxLoadedModels: 1, kvCacheType: 'f16' }), false);
    });

    it('finds executables on the search path only', () => {
        assert.ok(findExecutable('node', process.env.PATH));
        assert.equal(findExecutable('node', ''), undefined);
    });
});
