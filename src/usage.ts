const TAIL_LENGTH = 64;

export interface TokenUsage {
    promptTokens: number;
    outputTokens: number;
}

const PROMPT_COUNTERS = new Set(['prompt_eval_count', 'prompt_tokens']);

/**
 * Достаёт счётчики токенов из ответа Ollama, не собирая его целиком: ответ эмбеддингов
 * бывает в мегабайты, а поток чата приходит кусками. Счётчики есть в последнем объекте
 * потока и в единственном объекте обычного ответа, поэтому побеждает последнее значение.
 * Хвост прошлого куска нужен для числа, разрезанного границей кусков. Родной API Ollama
 * называет их prompt_eval_count и eval_count, формат OpenAI - prompt_tokens и completion_tokens.
 */
export function createUsageScanner() {
    const usage: TokenUsage = { promptTokens: 0, outputTokens: 0 };
    let tail = '';

    return {
        push(text: string): void {
            const window = tail + text;
            for (const match of window.matchAll(/"(prompt_eval_count|eval_count|prompt_tokens|completion_tokens)":\s*(\d+)(?=\D)/g)) {
                const count = Number(match[2]);
                if (PROMPT_COUNTERS.has(match[1])) {
                    usage.promptTokens = count;
                } else {
                    usage.outputTokens = count;
                }
            }
            tail = window.slice(-TAIL_LENGTH);
        },

        getUsage(): TokenUsage {
            return { ...usage };
        },
    };
}
