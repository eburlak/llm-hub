/** Ошибка, которую хаб отдаёт клиенту как есть: статус и тело `{ error }`, как у самой Ollama. */
export class HubError extends Error {
    readonly status: number;
    readonly retryAfterSeconds?: number;

    constructor(status: number, message: string, retryAfterSeconds?: number) {
        super(message);
        this.name = 'HubError';
        this.status = status;
        this.retryAfterSeconds = retryAfterSeconds;
    }
}

export function getIsAbortError(error: any): boolean {
    return error?.name === 'AbortError';
}

export function getIsTimeoutError(error: any): boolean {
    return error?.name === 'TimeoutError';
}
