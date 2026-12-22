import type { TokenUsage } from './usage.ts';

export interface ServiceUsage {
    requests: number;
    rejected: number;
    failed: number;
    promptTokens: number;
    outputTokens: number;
    queuedMs: { total: number; max: number };
    durationMs: { total: number; max: number };
}

function createServiceUsage(): ServiceUsage {
    return {
        requests: 0,
        rejected: 0,
        failed: 0,
        promptTokens: 0,
        outputTokens: 0,
        queuedMs: { total: 0, max: 0 },
        durationMs: { total: 0, max: 0 },
    };
}

/** Счётчики с момента запуска по каждому сервису: кто сколько ждал, держал слот и потратил токенов. */
export function createUsageLedger() {
    const startedAt = new Date().toISOString();
    const byService = new Map<string, ServiceUsage>();

    function getEntry(service: string): ServiceUsage {
        let entry = byService.get(service);
        if (entry === undefined) {
            entry = createServiceUsage();
            byService.set(service, entry);
        }
        return entry;
    }

    return {
        recordRejected(service: string): void {
            getEntry(service).rejected += 1;
        },

        recordCompleted(service: string, { queuedMs, durationMs, usage, isFailed }: {
            queuedMs: number;
            durationMs: number;
            usage: TokenUsage;
            isFailed: boolean;
        }): void {
            const entry = getEntry(service);
            entry.requests += 1;
            entry.failed += isFailed ? 1 : 0;
            entry.promptTokens += usage.promptTokens;
            entry.outputTokens += usage.outputTokens;
            entry.queuedMs.total += queuedMs;
            entry.queuedMs.max = Math.max(entry.queuedMs.max, queuedMs);
            entry.durationMs.total += durationMs;
            entry.durationMs.max = Math.max(entry.durationMs.max, durationMs);
        },

        getSnapshot() {
            return { startedAt, services: Object.fromEntries(byService) };
        },
    };
}

export type UsageLedger = ReturnType<typeof createUsageLedger>;
