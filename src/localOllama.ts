import { findExecutable, startManagedProcess, type ManagedProcess } from './childProcess.ts';
import type { KvCacheType } from './config.ts';

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const START_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 500;

export interface LocalOllamaSettings {
    slots: number;
    maxLoadedModels: number;
    contextLength?: number;
    kvCacheType: KvCacheType;
}

async function getIsReachable(host: string): Promise<boolean> {
    try {
        return (await fetch(`${host}/api/version`, { signal: AbortSignal.timeout(2_000) })).ok;
    } catch {
        return false;
    }
}

/**
 * Переменные, которыми хаб настраивает свою Ollama: те же числа, что в его очереди. Сжатый KV-кеш
 * работает только с flash attention, поэтому она включается явно.
 */
export function getOllamaEnvironment(host: string, settings: LocalOllamaSettings): Record<string, string> {
    const { hostname, port } = new URL(host);
    return {
        OLLAMA_HOST: `${hostname}:${port || '11434'}`,
        OLLAMA_NUM_PARALLEL: String(settings.slots),
        OLLAMA_MAX_LOADED_MODELS: String(settings.maxLoadedModels),
        OLLAMA_FLASH_ATTENTION: '1',
        OLLAMA_KV_CACHE_TYPE: settings.kvCacheType,
        ...(settings.contextLength === undefined ? {} : { OLLAMA_CONTEXT_LENGTH: String(settings.contextLength) }),
    };
}

/**
 * Поднимает Ollama на этой машине, если её здесь ещё нет. Уже запущенную (например, Ollama.app)
 * хаб не трогает: её настройки задаёт тот, кто её запустил. Удалённые хосты не его забота.
 */
export async function ensureLocalOllama(host: string, settings: LocalOllamaSettings): Promise<ManagedProcess | undefined> {
    if (await getIsReachable(host)) {
        console.warn(`[hub] using the Ollama already running at ${host}: the hub cannot set its OLLAMA_NUM_PARALLEL (${settings.slots}), OLLAMA_KV_CACHE_TYPE (${settings.kvCacheType}) and OLLAMA_CONTEXT_LENGTH. Quit it (and its autostart) so the hub starts a tuned one`);
        return undefined;
    }
    if (!LOOPBACK_HOSTNAMES.has(new URL(host).hostname)) {
        console.warn(`[hub] ${host} is not reachable; the hub starts Ollama only on this machine`);
        return undefined;
    }
    const binary = findExecutable('ollama');
    if (binary === undefined) {
        console.warn('[hub] ollama is not installed: https://ollama.com/download');
        return undefined;
    }

    const ollama = startManagedProcess({
        name: 'ollama',
        command: binary,
        args: ['serve'],
        env: { ...process.env, ...getOllamaEnvironment(host, settings) },
        isQuiet: true,
    });
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (await getIsReachable(host)) {
            console.log(`[hub] started Ollama at ${host}`);
            return ollama;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    console.warn(`[hub] Ollama did not answer at ${host} within ${START_TIMEOUT_MS} ms, still trying in the background`);
    return ollama;
}
