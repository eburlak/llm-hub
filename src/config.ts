import fs from 'node:fs';
import path from 'node:path';

/** interactive - человек ждёт ответа прямо сейчас; background - пакетная работа, она подождёт. */
export type Priority = 'interactive' | 'background';

export const PRIORITIES: readonly Priority[] = ['interactive', 'background'];

export interface ServiceConfig {
    name: string;
    keyHash: string;
    /** Имена моделей или псевдонимы; `*` открывает все модели хоста. */
    models: string[];
    maxConcurrent: number;
    maxPriority: Priority;
    defaultPriority: Priority;
}

export interface ModelsConfig {
    aliases: Record<string, string>;
    /** Модели, которые держатся в памяти постоянно. */
    pinned: string[];
    /**
     * Контекст модели в токенах. Хаб ставит его в каждый запрос к модели: другой num_ctx заставил бы
     * Ollama перезагрузить модель. Без записи действует OLLAMA_CONTEXT_LENGTH.
     */
    context: Record<string, number>;
}

/** Как хранить KV-кеш: q8_0 вдвое меньше f16 при той же скорости, q4_0 ещё меньше, но заметнее влияет на ответы. */
export const KV_CACHE_TYPES = ['f16', 'q8_0', 'q4_0'] as const;
export type KvCacheType = typeof KV_CACHE_TYPES[number];

export type TunnelKind = 'tailscale' | 'none';

export interface LogConfig {
    /** Папка с логом запросов по дням; без неё лог идёт только в stdout. */
    directory?: string;
    retentionDays: number;
    /** Сервисы, чьи тела запросов и ответов пишутся в лог; `*` - все. */
    bodyServices: string[];
}

export interface HubConfig {
    listen: { host: string; port: number };
    /** Рабочие файлы хаба (состояние туннеля); переезжают вместе с папкой хаба. */
    stateDirectory: string;
    tunnel: { kind: TunnelKind; hostname: string; authKey?: string };
    /** Ollama на этой машине: хаб запускает её сам, если она ещё не запущена. */
    localOllama: { isManaged: boolean; maxLoadedModels: number; contextLength?: number; kvCacheType: KvCacheType };
    /** Загрузить закреплённые модели на старте, чтобы первый запрос не ждал загрузки. */
    isWarmingUp: boolean;
    /** Докачивать на старте модели из конфига, которых нет на хосте. */
    isPullingMissingModels: boolean;
    ollamaHosts: string[];
    /** Должно совпадать с OLLAMA_NUM_PARALLEL: лишние запросы встанут в очередь Ollama, где приоритетов нет. */
    slotsPerHost: number;
    queue: { maxLength: number; waitTimeoutMs: number };
    requestTimeoutMs: number;
    controlTimeoutMs: number;
    maxBodyBytes: number;
    keepAlive: string;
    log: LogConfig;
    models: ModelsConfig;
    services: ServiceConfig[];
}

type Environment = Record<string, string | undefined>;

function readInteger(environment: Environment, name: string, fallback: number, minimum: number): number {
    const raw = environment[name];
    if (raw === undefined || raw.trim() === '') {
        return fallback;
    }
    const value = Number(raw);
    if (!Number.isInteger(value) || value < minimum) {
        throw new Error(`${name} must be an integer >= ${minimum}, got "${raw}"`);
    }
    return value;
}

function readBoolean(environment: Environment, name: string, fallback: boolean): boolean {
    const raw = environment[name]?.trim();
    if (raw === undefined || raw === '') {
        return fallback;
    }
    if (raw !== 'true' && raw !== 'false') {
        throw new Error(`${name} must be true or false, got "${raw}"`);
    }
    return raw === 'true';
}

function readTunnelKind(environment: Environment): TunnelKind {
    const raw = environment.HUB_TUNNEL?.trim() || 'tailscale';
    if (raw !== 'tailscale' && raw !== 'none') {
        throw new Error(`HUB_TUNNEL must be tailscale or none, got "${raw}"`);
    }
    return raw;
}

function splitList(raw: string): string[] {
    return raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
}

function readLogConfig(environment: Environment): LogConfig {
    const directory = environment.HUB_LOG_DIR?.trim() || 'logs';
    return {
        directory: directory === 'none' ? undefined : path.resolve(directory),
        retentionDays: readInteger(environment, 'HUB_LOG_RETENTION_DAYS', 14, 1),
        bodyServices: splitList(environment.HUB_LOG_BODIES ?? ''),
    };
}

function getIsPriority(value: unknown): value is Priority {
    return PRIORITIES.includes(value as Priority);
}

function getIsRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringList(value: unknown, field: string): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
        throw new Error(`${field} must be a list of non-empty strings`);
    }
    return value.map((item) => item.trim());
}

function readStringMap(value: unknown, field: string): Record<string, string> {
    if (value === undefined) {
        return {};
    }
    if (!getIsRecord(value) || Object.values(value).some((item) => typeof item !== 'string' || item.trim() === '')) {
        throw new Error(`${field} must map names to non-empty strings`);
    }
    return value as Record<string, string>;
}

function readKvCacheType(environment: Environment): KvCacheType {
    const value = environment.OLLAMA_KV_CACHE_TYPE?.trim() || 'q8_0';
    if (!(KV_CACHE_TYPES as readonly string[]).includes(value)) {
        throw new Error(`OLLAMA_KV_CACHE_TYPE must be one of ${KV_CACHE_TYPES.join(', ')}, got "${value}"`);
    }
    return value as KvCacheType;
}

function readContextSizes(value: unknown): Record<string, number> {
    if (value === undefined) {
        return {};
    }
    if (!getIsRecord(value) || Object.values(value).some((item) => !Number.isInteger(item) || (item as number) < 1)) {
        throw new Error('models.context must map model names to positive integers');
    }
    return value as Record<string, number>;
}

function parseService(value: unknown, index: number): ServiceConfig {
    const field = `services[${index}]`;
    if (!getIsRecord(value)) {
        throw new Error(`${field} must be an object`);
    }
    const { name, keyHash, models, maxConcurrent = 1, maxPriority = 'interactive', defaultPriority = 'background' } = value;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
        throw new Error(`${field}.name must be lowercase letters, digits and dashes`);
    }
    if (typeof keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(keyHash)) {
        throw new Error(`${field}.keyHash must be a sha256 hex digest, create one with npm run key`);
    }
    if (!Number.isInteger(maxConcurrent) || (maxConcurrent as number) < 1) {
        throw new Error(`${field}.maxConcurrent must be a positive integer`);
    }
    if (!getIsPriority(maxPriority) || !getIsPriority(defaultPriority)) {
        throw new Error(`${field} priorities must be one of ${PRIORITIES.join(', ')}`);
    }
    if (maxPriority === 'background' && defaultPriority === 'interactive') {
        throw new Error(`${field}.defaultPriority cannot be above maxPriority`);
    }
    return {
        name,
        keyHash,
        models: readStringList(models, `${field}.models`),
        maxConcurrent: maxConcurrent as number,
        maxPriority,
        defaultPriority,
    };
}

/** Разбирает файл конфигурации хаба: модели и сервисы-клиенты. */
export function parseHubFile(value: unknown): Pick<HubConfig, 'models' | 'services'> {
    if (!getIsRecord(value)) {
        throw new Error('hub config must be a JSON object');
    }
    const models = value.models ?? {};
    if (!getIsRecord(models)) {
        throw new Error('models must be an object');
    }
    if (!Array.isArray(value.services) || value.services.length === 0) {
        throw new Error('services must list at least one service');
    }
    const services = value.services.map(parseService);
    const names = new Set(services.map((service) => service.name));
    const hashes = new Set(services.map((service) => service.keyHash));
    if (names.size !== services.length || hashes.size !== services.length) {
        throw new Error('service names and key hashes must be unique');
    }
    return {
        models: {
            aliases: readStringMap(models.aliases, 'models.aliases'),
            pinned: models.pinned === undefined ? [] : readStringList(models.pinned, 'models.pinned'),
            context: readContextSizes(models.context),
        },
        services,
    };
}

export function loadConfig(environment: Environment = process.env): HubConfig {
    const configPath = path.resolve(environment.HUB_CONFIG ?? 'hub.config.json');
    const contextLength = readInteger(environment, 'OLLAMA_CONTEXT_LENGTH', 0, 0);
    let file: unknown;
    try {
        file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error: any) {
        if (error.code === 'ENOENT') {
            throw new Error(`${configPath} does not exist yet: create a key for the first service with npm run key -- <service-name>`);
        }
        throw new Error(`cannot read ${configPath}: ${error.message}`);
    }
    const ollamaHosts = splitList(environment.OLLAMA_HOSTS ?? 'http://127.0.0.1:11434')
        .map((host) => host.replace(/\/+$/, ''));
    if (ollamaHosts.length === 0) {
        throw new Error('OLLAMA_HOSTS must list at least one host');
    }
    const { models, services } = parseHubFile(file);
    const log = readLogConfig(environment);
    const unknownBodyServices = log.bodyServices.filter((name) => name !== '*' && !services.some((service) => service.name === name));
    if (unknownBodyServices.length > 0) {
        throw new Error(`HUB_LOG_BODIES names unknown services: ${unknownBodyServices.join(', ')}`);
    }

    return {
        listen: {
            host: environment.HUB_HOST?.trim() || '127.0.0.1',
            port: readInteger(environment, 'HUB_PORT', 11500, 1),
        },
        stateDirectory: path.resolve(environment.HUB_STATE_DIR?.trim() || '.hub'),
        tunnel: {
            kind: readTunnelKind(environment),
            hostname: environment.HUB_TUNNEL_HOSTNAME?.trim() || 'llm-hub',
            authKey: environment.TS_AUTHKEY?.trim() || undefined,
        },
        localOllama: {
            isManaged: readBoolean(environment, 'HUB_MANAGE_OLLAMA', true),
            maxLoadedModels: readInteger(environment, 'OLLAMA_MAX_LOADED_MODELS', 2, 1),
            contextLength: contextLength === 0 ? undefined : contextLength,
            kvCacheType: readKvCacheType(environment),
        },
        isWarmingUp: readBoolean(environment, 'HUB_WARM_UP', true),
        isPullingMissingModels: readBoolean(environment, 'HUB_PULL_MISSING', true),
        ollamaHosts,
        slotsPerHost: readInteger(environment, 'HUB_SLOTS_PER_HOST', 1, 1),
        queue: {
            maxLength: readInteger(environment, 'HUB_MAX_QUEUE', 64, 0),
            waitTimeoutMs: readInteger(environment, 'HUB_QUEUE_TIMEOUT_MS', 120_000, 1),
        },
        requestTimeoutMs: readInteger(environment, 'HUB_REQUEST_TIMEOUT_MS', 600_000, 1),
        controlTimeoutMs: readInteger(environment, 'HUB_CONTROL_TIMEOUT_MS', 5_000, 1),
        maxBodyBytes: readInteger(environment, 'HUB_MAX_BODY_BYTES', 32 * 1024 * 1024, 1),
        keepAlive: environment.HUB_KEEP_ALIVE?.trim() || '5m',
        log,
        models,
        services,
    };
}
