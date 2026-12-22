import { PRIORITIES, type Priority } from './config.ts';
import { HubError } from './errors.ts';

const UNAVAILABLE_FOR_MS = 10_000;
const OVERFLOW_RETRY_AFTER_SECONDS = 5;

export interface Lease {
    host: string;
    queuedMs: number;
    /** Освобождает слот; повторный вызов ничего не делает. */
    release(outcome?: { isHostFailure?: boolean }): void;
}

export interface SlotRequest {
    service: string;
    model: string;
    maxConcurrent: number;
    priority: Priority;
    signal?: AbortSignal;
}

export interface SchedulerState {
    active: number;
    queued: number;
    /** Слотов на одну модель по всем хостам. */
    capacity: number;
    byService: Record<string, { active: number; queued: number }>;
    byModel: Record<string, { active: number; queued: number }>;
}

export interface Scheduler {
    acquire(request: SlotRequest): Promise<Lease>;
    getState(): SchedulerState;
}

interface Member {
    host: string;
    activeByModel: Map<string, number>;
    unavailableUntil: number;
}

function getMemberActive(member: Member): number {
    let total = 0;
    member.activeByModel.forEach((active) => {
        total += active;
    });
    return total;
}

interface Waiter extends SlotRequest {
    enqueuedAt: number;
    resolve: (lease: Lease) => void;
    reject: (error: unknown) => void;
    dispose: () => void;
}

/**
 * Слоты считаются на модель, как OLLAMA_NUM_PARALLEL в самой Ollama: эмбеддинги и чат идут разными
 * моделями и друг друга не ждут.
 *
 * Одна очередь на все сервисы. Свободный слот получает интерактивный запрос раньше фонового;
 * внутри одного класса - сервис, у которого сейчас меньше всего активных запросов, а при равенстве
 * тот, кто ждёт дольше. Сервис не занимает больше слотов, чем maxConcurrent его ключа, так что
 * пакетная работа одного клиента не вытесняет остальных.
 */
export function createScheduler({ hosts, slotsPerHost, maxQueueLength, waitTimeoutMs, now = Date.now }: {
    hosts: string[];
    slotsPerHost: number;
    maxQueueLength: number;
    waitTimeoutMs: number;
    now?: () => number;
}): Scheduler {
    const members: Member[] = hosts.map((host) => ({ host, activeByModel: new Map(), unavailableUntil: 0 }));
    const activeByService = new Map<string, number>();
    let waiting: Waiter[] = [];

    function getServiceActive(service: string): number {
        return activeByService.get(service) ?? 0;
    }

    function getFreeMember(model: string): Member | undefined {
        const currentTime = now();
        const byPreference = (left: Member, right: Member) => {
            const leftIsAvailable = left.unavailableUntil <= currentTime;
            const rightIsAvailable = right.unavailableUntil <= currentTime;
            if (leftIsAvailable !== rightIsAvailable) {
                return leftIsAvailable ? -1 : 1;
            }
            return getMemberActive(left) - getMemberActive(right);
        };
        return members.filter((member) => (member.activeByModel.get(model) ?? 0) < slotsPerHost).sort(byPreference)[0];
    }

    function getNextWaiter(): Waiter | undefined {
        for (const priority of PRIORITIES) {
            const eligible = waiting.filter((waiter) => waiter.priority === priority
                && getServiceActive(waiter.service) < waiter.maxConcurrent
                && getFreeMember(waiter.model) !== undefined);
            if (eligible.length > 0) {
                return eligible.reduce((best, candidate) => {
                    const activeDifference = getServiceActive(candidate.service) - getServiceActive(best.service);
                    return activeDifference < 0 || (activeDifference === 0 && candidate.enqueuedAt < best.enqueuedAt) ? candidate : best;
                });
            }
        }
        return undefined;
    }

    function removeWaiter(waiter: Waiter): void {
        waiting = waiting.filter((candidate) => candidate !== waiter);
        waiter.dispose();
    }

    function start(member: Member, waiter: Waiter): void {
        const changeModelActive = (delta: number) => member.activeByModel.set(waiter.model, (member.activeByModel.get(waiter.model) ?? 0) + delta);
        changeModelActive(1);
        activeByService.set(waiter.service, getServiceActive(waiter.service) + 1);
        let isReleased = false;
        waiter.resolve({
            host: member.host,
            queuedMs: now() - waiter.enqueuedAt,
            release({ isHostFailure = false } = {}) {
                if (isReleased) {
                    return;
                }
                isReleased = true;
                changeModelActive(-1);
                activeByService.set(waiter.service, getServiceActive(waiter.service) - 1);
                member.unavailableUntil = isHostFailure ? now() + UNAVAILABLE_FOR_MS : 0;
                dispatch();
            },
        });
    }

    function dispatch(): void {
        for (let waiter = getNextWaiter(); waiter !== undefined; waiter = getNextWaiter()) {
            removeWaiter(waiter);
            start(getFreeMember(waiter.model)!, waiter);
        }
    }

    return {
        acquire(request) {
            return new Promise((resolve, reject) => {
                const { signal } = request;
                if (signal?.aborted) {
                    reject(signal.reason);
                    return;
                }
                let timer: NodeJS.Timeout | undefined;
                const onAbort = () => {
                    removeWaiter(waiter);
                    reject(signal!.reason);
                };
                const waiter: Waiter = {
                    ...request,
                    enqueuedAt: now(),
                    resolve,
                    reject,
                    dispose: () => {
                        clearTimeout(timer);
                        signal?.removeEventListener('abort', onAbort);
                    },
                };
                waiting.push(waiter);
                dispatch();
                if (!waiting.includes(waiter)) {
                    return;
                }
                if (waiting.length > maxQueueLength) {
                    removeWaiter(waiter);
                    reject(new HubError(503, `queue is full (${maxQueueLength} waiting)`, OVERFLOW_RETRY_AFTER_SECONDS));
                    return;
                }
                timer = setTimeout(() => {
                    removeWaiter(waiter);
                    reject(new HubError(503, `no free slot within ${waitTimeoutMs} ms`, Math.ceil(waitTimeoutMs / 1000)));
                }, waitTimeoutMs);
                signal?.addEventListener('abort', onAbort, { once: true });
            });
        },

        getState() {
            const byService: SchedulerState['byService'] = {};
            const byModel: SchedulerState['byModel'] = {};
            const getEntry = (groups: SchedulerState['byService'], name: string) => (groups[name] ??= { active: 0, queued: 0 });
            activeByService.forEach((active, service) => {
                getEntry(byService, service).active = active;
            });
            members.forEach((member) => member.activeByModel.forEach((active, model) => {
                getEntry(byModel, model).active += active;
            }));
            waiting.forEach((waiter) => {
                getEntry(byService, waiter.service).queued += 1;
                getEntry(byModel, waiter.model).queued += 1;
            });
            return {
                active: members.reduce((sum, member) => sum + getMemberActive(member), 0),
                queued: waiting.length,
                capacity: members.length * slotsPerHost,
                byService,
                byModel,
            };
        },
    };
}
