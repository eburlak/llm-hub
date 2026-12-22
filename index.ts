import path from 'node:path';

import type { ManagedProcess } from './src/childProcess.ts';
import { loadConfig } from './src/config.ts';
import { ensureLocalOllama } from './src/localOllama.ts';
import { createLog } from './src/log.ts';
import { getHostModels, pullMissingModels, warmUpModels } from './src/provision.ts';
import { createHubServer } from './src/server.ts';
import { startTailscaleTunnel } from './src/tunnel.ts';

const SHUTDOWN_GRACE_MS = 10_000;

const config = loadConfig();
const requestLog = createLog(config.log);
const { server, policy, expectedModels } = createHubServer(config, { log: requestLog.write, logBodies: requestLog.writeBodies });
const children: ManagedProcess[] = [];

function logEntry(entry: Record<string, unknown>): void {
    const line = `[hub] ${entry.message}${entry.error ? `: ${entry.error}` : ''}`;
    if (entry.level === 'warn') {
        console.warn(line);
    } else {
        console.log(line);
    }
}

async function reportMissingModels(): Promise<void> {
    for (const host of config.ollamaHosts) {
        const state = await getHostModels(host, expectedModels, config.controlTimeoutMs);
        if (state.isReachable && state.missing.length > 0) {
            console.warn(`[hub] ${host} is missing ${state.missing.join(', ')}: run ollama pull or set HUB_PULL_MISSING=true`);
        }
    }
}

function reportLogLocation(): void {
    if (config.log.directory === undefined) {
        return;
    }
    console.log(`[hub] request log: ${config.log.directory}, kept ${config.log.retentionDays} days`);
    if (config.log.bodyServices.length > 0) {
        console.warn(`[hub] request and response bodies of ${config.log.bodyServices.join(', ')} are written to ${config.log.directory}/bodies: prompts stay on disk`);
    }
}

function reportContextOverrides(): void {
    for (const [model, size] of Object.entries(config.models.context)) {
        if (size !== config.localOllama.contextLength) {
            console.warn(`[hub] ${model} runs with context ${size}, but /v1 requests always get OLLAMA_CONTEXT_LENGTH (${config.localOllama.contextLength ?? 'Ollama default'}): mixing /v1 and /api for it reloads the model`);
        }
    }
}

async function start(): Promise<void> {
    reportContextOverrides();
    reportLogLocation();
    if (config.localOllama.isManaged) {
        for (const host of config.ollamaHosts) {
            const ollama = await ensureLocalOllama(host, { slots: config.slotsPerHost, ...config.localOllama });
            if (ollama !== undefined) {
                children.push(ollama);
            }
        }
    }

    await new Promise<void>((resolve) => server.listen(config.listen.port, config.listen.host, resolve));
    console.log(`[hub] listening on http://${config.listen.host}:${config.listen.port}, Ollama: ${config.ollamaHosts.join(', ')}, services: ${config.services.map((service) => service.name).join(', ')}`);

    if (config.tunnel.kind === 'tailscale') {
        const tunnel = await startTailscaleTunnel({
            stateDirectory: path.join(config.stateDirectory, 'tailscale'),
            hostname: config.tunnel.hostname,
            port: config.listen.port,
            authKey: config.tunnel.authKey,
        });
        if (tunnel !== undefined) {
            children.push(tunnel);
        }
    }

    if (config.isPullingMissingModels) {
        await pullMissingModels({ hosts: config.ollamaHosts, expected: expectedModels, controlTimeoutMs: config.controlTimeoutMs, log: logEntry });
    } else {
        await reportMissingModels();
    }
    if (config.isWarmingUp) {
        await warmUpModels({ hosts: config.ollamaHosts, policy, log: logEntry });
    }
}

async function shutdown(signal: string): Promise<void> {
    console.log(`[hub] ${signal}: finishing requests in flight`);
    setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all(children.map((child) => child.stop()));
    await requestLog.close();
    process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

start().catch((error) => {
    console.error(`[hub] cannot start: ${error.message}`);
    process.exit(1);
});
