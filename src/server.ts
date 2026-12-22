import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

import { createAuthenticator } from './auth.ts';
import { buildOpenApiDocument, getDocsPage, getSwaggerPage } from './docs.ts';
import type { HubConfig, Priority, ServiceConfig } from './config.ts';
import { HubError, getIsAbortError, getIsTimeoutError } from './errors.ts';
import type { BodyLogger, Logger } from './log.ts';
import { createUsageLedger } from './metrics.ts';
import { createModelPolicy, getCanonicalModelName, prepareModelRequest, type ApiProtocol, type ModelPolicy, type ModelRoute } from './models.ts';
import { createUsageEventFilter, getOpenAiErrorBody, toOpenAiModels } from './openai.ts';
import { getExpectedModels, getHostModels } from './provision.ts';
import { createScheduler, type Lease } from './scheduler.ts';
import { createUsageScanner } from './usage.ts';

const MODEL_ROUTES: Record<string, ModelRoute> = {
    'POST /api/chat': { upstreamPath: '/api/chat', protocol: 'ollama', isEmbedding: false },
    'POST /api/generate': { upstreamPath: '/api/generate', protocol: 'ollama', isEmbedding: false },
    'POST /api/embed': { upstreamPath: '/api/embed', protocol: 'ollama', isEmbedding: true },
    'POST /v1/chat/completions': { upstreamPath: '/v1/chat/completions', protocol: 'openai', isEmbedding: false },
    'POST /v1/completions': { upstreamPath: '/v1/completions', protocol: 'openai', isEmbedding: false },
    'POST /v1/embeddings': { upstreamPath: '/v1/embeddings', protocol: 'openai', isEmbedding: true },
};

const OPENAI_MODEL_PATH = /^\/v1\/models\/(.+)$/;

const HOST_FAILURE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

function getIsHostFailure(error: any): boolean {
    return HOST_FAILURE_CODES.has(error?.cause?.code ?? error?.code) || error?.message === 'fetch failed';
}

function sendJson(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    if (response.headersSent) {
        response.destroy();
        return;
    }
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    response.end(JSON.stringify(body));
}

function getProtocol(pathname: string): ApiProtocol {
    return pathname.startsWith('/v1/') ? 'openai' : 'ollama';
}

/** Ошибка в формате того API, к которому шёл клиент: его SDK должен её разобрать. */
function sendError(response: http.ServerResponse, error: unknown, protocol: ApiProtocol): void {
    const status = error instanceof HubError ? error.status : 500;
    const message = error instanceof HubError ? error.message : 'internal hub error';
    const headers: Record<string, string> = error instanceof HubError && error.retryAfterSeconds !== undefined ? { 'retry-after': String(error.retryAfterSeconds) } : {};
    sendJson(response, status, protocol === 'openai' ? getOpenAiErrorBody(status, message) : { error: message }, headers);
}

async function readJsonBody(request: http.IncomingMessage, maxBodyBytes: number): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBodyBytes) {
            throw new HubError(413, `request body is larger than ${maxBodyBytes} bytes`);
        }
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HubError(400, 'request body must be valid JSON');
    }
}

/** Клиент просит приоритет заголовком, но не выше потолка своего ключа. */
function getPriority(header: string | string[] | undefined, service: ServiceConfig): Priority {
    const requested = header === 'interactive' || header === 'background' ? header : service.defaultPriority;
    return service.maxPriority === 'background' ? 'background' : requested;
}

/** Пишет кусок в ответ с учётом обратного давления: медленный клиент не раздувает память хаба. */
async function writeChunk(response: http.ServerResponse, chunk: Uint8Array): Promise<void> {
    if (!response.write(chunk)) {
        await Promise.race([once(response, 'drain'), once(response, 'close')]);
    }
}

export function createHubServer(config: HubConfig, { log, logBodies }: { log: Logger; logBodies?: BodyLogger }) {
    const authenticate = createAuthenticator(config.services);
    const policy: ModelPolicy = createModelPolicy(config.models, { keepAlive: config.keepAlive, contextLength: config.localOllama.contextLength });
    const scheduler = createScheduler({
        hosts: config.ollamaHosts,
        slotsPerHost: config.slotsPerHost,
        maxQueueLength: config.queue.maxLength,
        waitTimeoutMs: config.queue.waitTimeoutMs,
    });
    const ledger = createUsageLedger();
    const bodyServices = new Set(config.log.bodyServices);
    const expectedModels = getExpectedModels(config, policy);

    /** Готов, когда хотя бы один хост Ollama отвечает и на нём есть все модели из конфига. */
    async function sendReadiness(response: http.ServerResponse): Promise<void> {
        const hosts = await Promise.all(config.ollamaHosts.map((host) => getHostModels(host, expectedModels, config.controlTimeoutMs)));
        const isReady = hosts.some((host) => host.isReachable && host.missing.length === 0);
        sendJson(response, isReady ? 200 : 503, { ready: isReady, hosts });
    }

    /** Служебные запросы (список моделей, версия) не занимают слот: первый ответивший хост. */
    async function fetchControl(path: string, init: RequestInit = {}): Promise<Response> {
        let lastError: unknown;
        for (const host of config.ollamaHosts) {
            try {
                return await fetch(`${host}${path}`, { ...init, signal: AbortSignal.timeout(config.controlTimeoutMs) });
            } catch (error) {
                lastError = error;
            }
        }
        throw new HubError(502, `no Ollama host answered: ${(lastError as Error)?.message ?? 'unknown error'}`);
    }

    async function relayControl(response: http.ServerResponse, upstream: Response): Promise<void> {
        response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
        response.end(Buffer.from(await upstream.arrayBuffer()));
    }

    /** Модели хоста, разрешённые сервису, и его псевдонимы с данными настоящих моделей. */
    async function getVisibleModels(service: ServiceConfig): Promise<Array<Record<string, any>>> {
        const upstream = await fetchControl('/api/tags');
        if (!upstream.ok) {
            throw new HubError(502, `Ollama responded ${upstream.status} to /api/tags`);
        }
        const { models = [] } = await upstream.json() as { models?: Array<Record<string, any>> };
        const visible = models.filter((model) => policy.getIsAllowed(service, getCanonicalModelName(model.name)));
        const aliases = policy.getVisibleAliases(service).flatMap(({ alias, target }) => {
            const original = models.find((model) => getCanonicalModelName(model.name) === target);
            return original === undefined ? [] : [{ ...original, name: alias, model: alias }];
        });
        return [...visible, ...aliases];
    }

    async function sendOpenAiModel(response: http.ServerResponse, service: ServiceConfig, name: string): Promise<void> {
        const model = toOpenAiModels(await getVisibleModels(service)).data.find((candidate) => candidate.id === name || candidate.id === getCanonicalModelName(name));
        if (model === undefined) {
            throw new HubError(404, `model ${name} is not available for ${service.name}`);
        }
        sendJson(response, 200, model);
    }

    async function showModel(request: http.IncomingMessage, response: http.ServerResponse, service: ServiceConfig): Promise<void> {
        const body = await readJsonBody(request, config.maxBodyBytes) as Record<string, unknown>;
        const name = typeof body?.model === 'string' ? body.model : typeof body?.name === 'string' ? body.name : '';
        const model = policy.getTarget(name);
        if (name === '' || !policy.getIsAllowed(service, model)) {
            throw new HubError(name === '' ? 400 : 403, name === '' ? 'model is required' : `model ${model} is not allowed for ${service.name}`);
        }
        await relayControl(response, await fetchControl('/api/show', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, model }),
        }));
    }

    async function relayModelCall(request: http.IncomingMessage, response: http.ServerResponse, service: ServiceConfig, route: ModelRoute): Promise<void> {
        const prepared = prepareModelRequest({ route, body: await readJsonBody(request, config.maxBodyBytes), service, policy });
        const priority = getPriority(request.headers['x-priority'], service);
        const clientGone = new AbortController();
        response.on('close', () => {
            if (!response.writableFinished) {
                clientGone.abort();
            }
        });

        let lease: Lease;
        try {
            lease = await scheduler.acquire({ service: service.name, model: prepared.model, maxConcurrent: service.maxConcurrent, priority, signal: clientGone.signal });
        } catch (error) {
            if (error instanceof HubError) {
                ledger.recordRejected(service.name);
            }
            throw error;
        }

        const requestId = randomUUID();
        const isLoggingBodies = logBodies !== undefined && !route.isEmbedding && (bodyServices.has('*') || bodyServices.has(service.name));
        const responseParts: string[] = [];
        const startedAt = Date.now();
        const scanner = createUsageScanner();
        const decoder = new TextDecoder();
        const usageFilter = prepared.isUsageHidden ? createUsageEventFilter() : undefined;
        let status = 0;
        let isHostFailure = false;
        let isFailed = true;
        try {
            const upstream = await fetch(`${lease.host}${route.upstreamPath}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(prepared.body),
                signal: AbortSignal.any([clientGone.signal, AbortSignal.timeout(config.requestTimeoutMs)]),
            });
            status = upstream.status;
            isHostFailure = upstream.status === 503;
            response.writeHead(upstream.status, {
                'content-type': upstream.headers.get('content-type') ?? 'application/json',
                'x-hub-queued-ms': String(lease.queuedMs),
                'x-hub-request-id': requestId,
            });
            if (upstream.body !== null) {
                for await (const chunk of upstream.body) {
                    const text = decoder.decode(chunk, { stream: true });
                    scanner.push(text);
                    if (isLoggingBodies) {
                        responseParts.push(text);
                    }
                    if (usageFilter === undefined) {
                        await writeChunk(response, chunk);
                    } else {
                        await writeChunk(response, Buffer.from(usageFilter.push(text)));
                    }
                }
            }
            response.end(usageFilter?.flush() ?? '');
            isFailed = !upstream.ok;
        } catch (error: any) {
            if (clientGone.signal.aborted) {
                return;
            }
            isHostFailure = getIsHostFailure(error);
            if (getIsTimeoutError(error)) {
                throw new HubError(504, `Ollama did not finish within ${config.requestTimeoutMs} ms`);
            }
            if (getIsAbortError(error) || isHostFailure) {
                throw new HubError(502, `Ollama at ${lease.host} is unreachable`);
            }
            throw error;
        } finally {
            lease.release({ isHostFailure });
            const durationMs = Date.now() - startedAt;
            const usage = scanner.getUsage();
            const finalStatus = clientGone.signal.aborted ? 'cancelled' : status;
            ledger.recordCompleted(service.name, { queuedMs: lease.queuedMs, durationMs, usage, isFailed });
            log({
                requestId,
                service: service.name,
                endpoint: route.upstreamPath,
                model: prepared.model,
                priority,
                host: lease.host,
                status: finalStatus,
                queuedMs: lease.queuedMs,
                durationMs,
                ...usage,
                ...(prepared.truncatedContext === undefined ? {} : { contextRequested: prepared.truncatedContext }),
            });
            if (isLoggingBodies) {
                logBodies({
                    requestId,
                    service: service.name,
                    endpoint: route.upstreamPath,
                    model: prepared.model,
                    status: finalStatus,
                    request: prepared.body,
                    response: responseParts.join('') + decoder.decode(),
                });
            }
        }
    }

    const openApiDocument = buildOpenApiDocument({ aliases: Object.keys(config.models.aliases), models: expectedModels });

    function sendHtml(response: http.ServerResponse, page: string): void {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page);
    }

    const publicHandlers: Record<string, (response: http.ServerResponse) => Promise<void> | void> = {
        'GET /healthz': (response) => {
            const { active, queued, capacity } = scheduler.getState();
            sendJson(response, 200, { status: 'ok', active, queued, capacity });
        },
        'GET /readyz': sendReadiness,
        'GET /openapi.json': (response) => {
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            response.end(openApiDocument);
        },
        'GET /docs': (response) => sendHtml(response, getDocsPage()),
        'GET /swagger': (response) => sendHtml(response, getSwaggerPage()),
    };

    const controlHandlers: Record<string, (request: http.IncomingMessage, response: http.ServerResponse, service: ServiceConfig) => Promise<void>> = {
        'GET /api/version': async (_request, response) => relayControl(response, await fetchControl('/api/version')),
        'GET /api/tags': async (_request, response, service) => sendJson(response, 200, { models: await getVisibleModels(service) }),
        'POST /api/show': showModel,
        'GET /v1/models': async (_request, response, service) => sendJson(response, 200, toOpenAiModels(await getVisibleModels(service))),
        'GET /metrics': async (_request, response) => sendJson(response, 200, { scheduler: scheduler.getState(), usage: ledger.getSnapshot() }),
    };

    async function route(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
        const { pathname } = new URL(request.url ?? '/', 'http://hub');
        const target = `${request.method} ${pathname}`;

        const publicHandler = publicHandlers[target];
        if (publicHandler !== undefined) {
            await publicHandler(response);
            return;
        }

        const service = authenticate(request.headers.authorization);
        if (service === undefined) {
            throw new HubError(401, 'missing or unknown hub key');
        }

        const modelRoute = MODEL_ROUTES[target];
        if (modelRoute !== undefined) {
            await relayModelCall(request, response, service, modelRoute);
            return;
        }
        const controlHandler = controlHandlers[target];
        if (controlHandler !== undefined) {
            await controlHandler(request, response, service);
            return;
        }
        const openAiModelName = request.method === 'GET' ? pathname.match(OPENAI_MODEL_PATH)?.[1] : undefined;
        if (openAiModelName !== undefined) {
            await sendOpenAiModel(response, service, decodeURIComponent(openAiModelName));
            return;
        }
        throw new HubError(404, `${target} is not available through the hub`);
    }

    /** Все маршруты хаба в виде "МЕТОД /путь", как их пишет OpenAPI: по ним тест сверяет openapi.json. */
    function getRoutes(): string[] {
        return [...Object.keys(publicHandlers), ...Object.keys(controlHandlers), ...Object.keys(MODEL_ROUTES), 'GET /v1/models/{id}'];
    }

    const server = http.createServer((request, response) => {
        route(request, response).catch((error) => {
            if (!(error instanceof HubError)) {
                log({ level: 'error', message: error?.message ?? String(error), url: request.url });
            }
            sendError(response, error, getProtocol(new URL(request.url ?? '/', 'http://hub').pathname));
        });
    });

    return { server, scheduler, ledger, config, policy, expectedModels, getRoutes };
}
