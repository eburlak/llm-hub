import fs from 'node:fs';
import path from 'node:path';

import type { LogConfig } from './config.ts';

export type Logger = (entry: Record<string, unknown>) => void;

export interface BodyRecord {
    requestId: string;
    service: string;
    endpoint: string;
    model: string;
    status: number | 'cancelled';
    request: unknown;
    response: string;
}

export type BodyLogger = (record: BodyRecord) => void;

const DAY_MS = 24 * 60 * 60 * 1000;
const DATED_NAME = /^(\d{4}-\d{2}-\d{2})(?:\.jsonl)?$/;
const BODIES_DIRECTORY = 'bodies';

function getDay(at: string): string {
    return at.slice(0, 10);
}

/**
 * Лог запросов: строка JSON в stdout и, если задана папка, в файл дня `<папка>/<дата>.jsonl`.
 * Тела запросов и ответов - отдельный файл на запрос в `<папка>/bodies/<дата>/`.
 * Файлы и папки старше retentionDays удаляются при смене дня.
 */
export function createLog(
    { directory, retentionDays }: Pick<LogConfig, 'directory' | 'retentionDays'>,
    print: (line: string) => void = (line) => process.stdout.write(line),
) {
    let day = '';
    let stream: fs.WriteStream | undefined;
    let isFailureReported = false;

    function reportFailure(error: Error): void {
        if (!isFailureReported) {
            isFailureReported = true;
            console.warn(`[hub] cannot write the log to ${directory}: ${error.message}`);
        }
    }

    function removeExpired(today: string): void {
        const oldestKept = new Date(Date.parse(today) - retentionDays * DAY_MS).toISOString().slice(0, 10);
        for (const folder of [directory!, path.join(directory!, BODIES_DIRECTORY)]) {
            const names = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
            for (const name of names) {
                const entryDay = name.match(DATED_NAME)?.[1];
                if (entryDay !== undefined && entryDay < oldestKept) {
                    fs.rmSync(path.join(folder, name), { recursive: true, force: true });
                }
            }
        }
    }

    function getStream(today: string): fs.WriteStream {
        if (stream === undefined || today !== day) {
            stream?.end();
            day = today;
            fs.mkdirSync(directory!, { recursive: true });
            removeExpired(today);
            stream = fs.createWriteStream(path.join(directory!, `${today}.jsonl`), { flags: 'a' });
            stream.on('error', reportFailure);
        }
        return stream;
    }

    const write: Logger = (entry) => {
        const at = new Date().toISOString();
        const line = `${JSON.stringify({ at, ...entry })}\n`;
        print(line);
        if (directory === undefined) {
            return;
        }
        try {
            getStream(getDay(at)).write(line);
        } catch (error) {
            reportFailure(error as Error);
        }
    };

    const writeBodies: BodyLogger = (record) => {
        if (directory === undefined) {
            return;
        }
        const at = new Date().toISOString();
        const folder = path.join(directory, BODIES_DIRECTORY, getDay(at));
        const file = path.join(folder, `${at.slice(11, 19).replaceAll(':', '')}-${record.service}-${record.requestId}.json`);
        fs.promises.mkdir(folder, { recursive: true })
            .then(() => fs.promises.writeFile(file, `${JSON.stringify({ at, ...record }, null, 2)}\n`))
            .catch(reportFailure);
    };

    function close(): Promise<void> {
        return new Promise((resolve) => (stream === undefined ? resolve() : stream.end(resolve)));
    }

    return { write, writeBodies, close };
}
