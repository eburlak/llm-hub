import type { ModelsConfig, ServiceConfig } from './config.ts';
import { HubError } from './errors.ts';

export type ApiProtocol = 'ollama' | 'openai';

/** Запрос к модели: куда его отправить в Ollama, в каком он формате и считает ли эмбеддинги. */
export interface ModelRoute {
    upstreamPath: string;
    protocol: ApiProtocol;
    isEmbedding: boolean;
}

const ALL_MODELS = '*';
const PINNED_KEEP_ALIVE = -1;

/**
 * Параметры загрузки модели в Ollama. Запрос с любым из них, отличным от текущего, заставляет Ollama
 * выгрузить модель и загрузить её заново: секунды простоя и всплеск памяти. Ими распоряжается хаб,
 * из запросов клиентов они убираются; num_ctx хаб ставит сам.
 */
const LOAD_OPTIONS = ['num_ctx', 'num_batch', 'num_gpu', 'main_gpu', 'num_thread', 'use_mmap', 'use_mlock', 'low_vram', 'f16_kv', 'numa', 'vocab_only'];

/** Ollama считает `bge-m3` и `bge-m3:latest` одной моделью; хаб сравнивает имена в этом же виде. */
export function getCanonicalModelName(name: string): string {
    const lastSegment = name.split('/').at(-1) ?? name;
    return lastSegment.includes(':') ? name : `${name}:latest`;
}

export interface ModelPolicy {
    /** Имя модели после раскрытия псевдонима, в каноническом виде. */
    getTarget(name: string): string;
    getIsAlias(name: string): boolean;
    getIsAllowed(service: ServiceConfig, target: string): boolean;
    /** Псевдонимы, которые сервис увидит в /api/tags рядом с настоящими моделями. */
    getVisibleAliases(service: ServiceConfig): Array<{ alias: string; target: string }>;
    getKeepAlive(target: string): string | number;
    /** Контекст, с которым модель загружена; undefined - решает Ollama (OLLAMA_CONTEXT_LENGTH). */
    getContextSize(target: string): number | undefined;
    getPinned(): string[];
}

export function createModelPolicy(models: ModelsConfig, defaults: { keepAlive: string; contextLength?: number }): ModelPolicy {
    const aliases = new Map(Object.entries(models.aliases).map(([alias, target]) => [alias, getCanonicalModelName(target)]));
    const pinned = new Set(models.pinned.map(getCanonicalModelName));
    const contextSizes = new Map(Object.entries(models.context).map(([name, size]) => [getCanonicalModelName(name), size]));

    function getTarget(name: string): string {
        return aliases.get(name) ?? getCanonicalModelName(name);
    }

    function getIsOpenToAll(service: ServiceConfig): boolean {
        return service.models.includes(ALL_MODELS);
    }

    return {
        getTarget,

        getIsAlias(name) {
            return aliases.has(name);
        },

        getIsAllowed(service, target) {
            return getIsOpenToAll(service) || service.models.some((entry) => getTarget(entry) === target);
        },

        getVisibleAliases(service) {
            return [...aliases]
                .filter(([alias, target]) => getIsOpenToAll(service) || service.models.includes(alias) || service.models.some((entry) => getTarget(entry) === target))
                .map(([alias, target]) => ({ alias, target }));
        },

        getKeepAlive(target) {
            return pinned.has(target) ? PINNED_KEEP_ALIVE : defaults.keepAlive;
        },

        getContextSize(target) {
            return contextSizes.get(target) ?? defaults.contextLength;
        },

        getPinned() {
            return [...pinned];
        },
    };
}

function getIsRecord(value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** options запроса без параметров загрузки и с контекстом хаба; undefined, если ничего не осталось. */
export function getModelOptions(options: unknown, contextSize: number | undefined): Record<string, any> | undefined {
    const kept = Object.fromEntries(Object.entries(getIsRecord(options) ? options : {}).filter(([name]) => !LOAD_OPTIONS.includes(name)));
    const result = contextSize === undefined ? kept : { ...kept, num_ctx: contextSize };
    return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Приводит тело запроса к модели к правилам хаба: раскрывает псевдоним, проверяет доступ,
 * ставит свой keep_alive (клиент не может ни выгрузить чужую модель, ни занять память навсегда)
 * и параметры загрузки модели (getModelOptions). OpenAI-совместимый API Ollama понимает
 * keep_alive, но options не принимает: там контекст всегда OLLAMA_CONTEXT_LENGTH.
 *
 * Поток в формате OpenAI несёт счётчик токенов, только если клиент попросил include_usage.
 * Хаб просит его всегда, а isUsageHidden говорит, что этот кусок клиенту не нужен.
 *
 * truncatedContext - сколько контекста просил клиент, если больше, чем у модели: такой промпт
 * Ollama обрежет, и владельцу хаба стоит знать, что контекста не хватает.
 */
export function prepareModelRequest({ route, body, service, policy }: {
    route: ModelRoute;
    body: unknown;
    service: ServiceConfig;
    policy: ModelPolicy;
}): { body: Record<string, any>; model: string; isUsageHidden: boolean; truncatedContext?: number } {
    if (!getIsRecord(body)) {
        throw new HubError(400, 'request body must be a JSON object');
    }
    if (typeof body.model !== 'string' || body.model.trim() === '') {
        throw new HubError(400, 'model is required');
    }
    if (route.isEmbedding && policy.getIsAlias(body.model)) {
        throw new HubError(400, `embedding requests need an exact model name, not the alias "${body.model}": an alias can switch models and break stored vectors`);
    }
    const model = policy.getTarget(body.model);
    if (!policy.getIsAllowed(service, model)) {
        throw new HubError(403, `model ${model} is not allowed for ${service.name}`);
    }

    const { options, ...rest } = body;
    const prepared: Record<string, any> = { ...rest, model, keep_alive: policy.getKeepAlive(model) };
    const contextSize = policy.getContextSize(model);
    const requestedContext = getIsRecord(options) ? options.num_ctx : undefined;
    const isContextTruncated = route.protocol === 'ollama' && contextSize !== undefined && typeof requestedContext === 'number' && requestedContext > contextSize;
    const modelOptions = route.protocol === 'ollama' ? getModelOptions(options, contextSize) : options;
    if (modelOptions !== undefined) {
        prepared.options = modelOptions;
    }

    const isOpenAiStream = route.protocol === 'openai' && !route.isEmbedding && prepared.stream === true;
    const isUsageRequested = prepared.stream_options?.include_usage === true;
    if (isOpenAiStream && !isUsageRequested) {
        prepared.stream_options = { ...prepared.stream_options, include_usage: true };
    }
    return {
        body: prepared,
        model,
        isUsageHidden: isOpenAiStream && !isUsageRequested,
        ...(isContextTruncated ? { truncatedContext: requestedContext } : {}),
    };
}
