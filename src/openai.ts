const ERROR_TYPES: Record<number, string> = {
    400: 'invalid_request_error',
    401: 'authentication_error',
    403: 'permission_error',
    404: 'not_found_error',
    413: 'invalid_request_error',
};

const EVENT_SEPARATOR = '\n\n';

/** Ошибка в формате OpenAI: SDK берут текст из error.message. */
export function getOpenAiErrorBody(status: number, message: string) {
    return { error: { message, type: ERROR_TYPES[status] ?? 'server_error', code: null } };
}

/** Модели из /api/tags в виде ответа OpenAI GET /v1/models. */
export function toOpenAiModels(models: Array<Record<string, any>>) {
    return {
        object: 'list',
        data: models.map((model) => ({
            id: model.name,
            object: 'model',
            created: Math.floor((Date.parse(model.modified_at) || 0) / 1000),
            owned_by: 'library',
        })),
    };
}

function getIsUsageOnlyEvent(event: string): boolean {
    const payload = event.match(/^data:\s*(\{.*\})\s*$/s)?.[1];
    if (payload === undefined) {
        return false;
    }
    try {
        const chunk = JSON.parse(payload);
        return Array.isArray(chunk.choices) && chunk.choices.length === 0 && chunk.usage != null;
    } catch {
        return false;
    }
}

/**
 * Вырезает из SSE-потока OpenAI кусок только со счётчиком токенов (`choices: []`), который хаб
 * запросил для учёта, а клиент - нет. Клиенты, не ждущие такого куска, падают на пустом choices.
 */
export function createUsageEventFilter() {
    let buffer = '';

    return {
        push(text: string): string {
            buffer += text;
            const events = buffer.split(EVENT_SEPARATOR);
            buffer = events.pop() ?? '';
            return events.filter((event) => !getIsUsageOnlyEvent(event)).map((event) => `${event}${EVENT_SEPARATOR}`).join('');
        },

        flush(): string {
            const rest = buffer;
            buffer = '';
            return getIsUsageOnlyEvent(rest) ? '' : rest;
        },
    };
}
