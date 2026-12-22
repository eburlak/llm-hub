import type { HubConfig } from './config.ts';
import { getCanonicalModelName, getModelOptions, type ModelPolicy } from './models.ts';

const ALL_MODELS = '*';
const PULL_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const LOAD_TIMEOUT_MS = 5 * 60 * 1000;

export interface HostModels {
    host: string;
    isReachable: boolean;
    missing: string[];
    error?: string;
}

type Logger = (entry: Record<string, unknown>) => void;

/** Модели, без которых хаб не обслужит своих клиентов: закреплённые, цели псевдонимов и явно разрешённые ключам. */
export function getExpectedModels(config: Pick<HubConfig, 'models' | 'services'>, policy: ModelPolicy): string[] {
    const names = [
        ...config.models.pinned,
        ...Object.values(config.models.aliases),
        ...config.services.flatMap((service) => service.models.filter((entry) => entry !== ALL_MODELS)),
    ];
    return [...new Set(names.map((name) => policy.getTarget(name)))].sort();
}

export async function getHostModels(host: string, expected: string[], timeoutMs: number): Promise<HostModels> {
    try {
        const response = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) {
            return { host, isReachable: false, missing: expected, error: `Ollama responded ${response.status}` };
        }
        const { models = [] } = await response.json() as { models?: Array<{ name: string }> };
        const installed = new Set(models.map((model) => getCanonicalModelName(model.name)));
        return { host, isReachable: true, missing: expected.filter((name) => !installed.has(name)) };
    } catch (error: any) {
        return { host, isReachable: false, missing: expected, error: error.message };
    }
}

async function waitForHost(host: string, expected: string[], timeoutMs: number, attempts: number, delayMs: number): Promise<HostModels> {
    let state = await getHostModels(host, expected, timeoutMs);
    for (let attempt = 1; attempt < attempts && !state.isReachable; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        state = await getHostModels(host, expected, timeoutMs);
    }
    return state;
}

/**
 * Докачивает на каждый хост модели из конфига, чтобы хаб на новой машине поднимался сам.
 * Хосты и модели идут по очереди: параллельная загрузка десятков гигабайт только делит канал.
 */
export async function pullMissingModels({ hosts, expected, controlTimeoutMs, log, waitAttempts = 12, waitDelayMs = 5_000 }: {
    hosts: string[];
    expected: string[];
    controlTimeoutMs: number;
    log: Logger;
    waitAttempts?: number;
    waitDelayMs?: number;
}): Promise<void> {
    for (const host of hosts) {
        const state = await waitForHost(host, expected, controlTimeoutMs, waitAttempts, waitDelayMs);
        if (!state.isReachable) {
            log({ level: 'warn', message: `${host} is not reachable, models were not checked`, error: state.error });
            continue;
        }
        for (const model of state.missing) {
            log({ message: `pulling ${model} on ${host}` });
            try {
                const response = await fetch(`${host}/api/pull`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ model, stream: false }),
                    signal: AbortSignal.timeout(PULL_TIMEOUT_MS),
                });
                const result = await response.json().catch(() => ({})) as { status?: string; error?: string };
                if (!response.ok || result.status !== 'success') {
                    throw new Error(result.error ?? `Ollama responded ${response.status}`);
                }
                log({ message: `pulled ${model} on ${host}` });
            } catch (error: any) {
                log({ level: 'warn', message: `cannot pull ${model} on ${host}`, error: error.message });
            }
        }
    }
}

async function getIsEmbeddingModel(host: string, model: string): Promise<boolean> {
    const response = await fetch(`${host}/api/show`, { method: 'POST', body: JSON.stringify({ model }), signal: AbortSignal.timeout(LOAD_TIMEOUT_MS) });
    if (!response.ok) {
        throw new Error(`Ollama responded ${response.status}`);
    }
    const { capabilities = [] } = await response.json() as { capabilities?: string[] };
    return capabilities.includes('embedding');
}

/**
 * Загружает закреплённые модели заранее, иначе первый запрос ждёт загрузку (у моделей на 10 ГБ это
 * секунды). Грузит с тем же контекстом, что хаб ставит в запросы, иначе первый же запрос перезагрузит
 * модель. Пустой запрос только загружает модель, ничего не генерируя.
 */
export async function warmUpModels({ hosts, policy, log }: { hosts: string[]; policy: ModelPolicy; log: Logger }): Promise<void> {
    for (const host of hosts) {
        for (const model of policy.getPinned()) {
            const startedAt = Date.now();
            try {
                const isEmbedding = await getIsEmbeddingModel(host, model);
                const body = {
                    model,
                    keep_alive: policy.getKeepAlive(model),
                    options: getModelOptions(undefined, policy.getContextSize(model)),
                    ...(isEmbedding ? { input: [] } : {}),
                };
                const response = await fetch(`${host}${isEmbedding ? '/api/embed' : '/api/generate'}`, {
                    method: 'POST',
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
                });
                if (!response.ok) {
                    throw new Error(`Ollama responded ${response.status}: ${(await response.text()).slice(0, 200)}`);
                }
                await response.arrayBuffer();
                log({ level: 'info', message: `loaded ${model} on ${host} in ${Date.now() - startedAt} ms` });
            } catch (error: any) {
                log({ level: 'warn', message: `cannot preload ${model} on ${host}`, error: error.message });
            }
        }
    }
}
