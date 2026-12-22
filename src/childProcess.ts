import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const STOP_GRACE_MS = 5_000;

export interface ManagedProcess {
    stop(): Promise<void>;
}

export function findExecutable(name: string, searchPath = process.env.PATH ?? ''): string | undefined {
    for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
        const candidate = path.join(directory, name);
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch {}
    }
    return undefined;
}

function pipeLines(stream: NodeJS.ReadableStream | null, prefix: string): void {
    let buffer = '';
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk: string) => {
        const lines = (buffer + chunk).split('\n');
        buffer = lines.pop() ?? '';
        lines.filter((line) => line.trim() !== '').forEach((line) => console.log(`${prefix} ${line}`));
    });
}

/** Дочерний процесс, который перезапускается после падения, пока хаб жив. Вывод идёт в лог хаба с префиксом. */
export function startManagedProcess({ name, command, args, env = process.env, restartDelayMs = 3_000, isQuiet = false }: {
    name: string;
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
    restartDelayMs?: number;
    isQuiet?: boolean;
}): ManagedProcess {
    let child: ChildProcess | undefined;
    let isStopping = false;
    let restartTimer: NodeJS.Timeout | undefined;

    function launch(): void {
        child = spawn(command, args, { env, stdio: isQuiet ? 'ignore' : ['ignore', 'pipe', 'pipe'] });
        if (!isQuiet) {
            pipeLines(child.stdout, `[${name}]`);
            pipeLines(child.stderr, `[${name}]`);
        }
        child.on('error', (error) => console.warn(`[hub] ${name} failed to start: ${error.message}`));
        child.on('exit', (code, signal) => {
            if (isStopping) {
                return;
            }
            console.warn(`[hub] ${name} exited (${signal ?? code}), restarting in ${restartDelayMs} ms`);
            restartTimer = setTimeout(launch, restartDelayMs);
        });
    }

    launch();

    return {
        async stop() {
            isStopping = true;
            clearTimeout(restartTimer);
            if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
                return;
            }
            const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()));
            child.kill('SIGTERM');
            const forceKill = setTimeout(() => child?.kill('SIGKILL'), STOP_GRACE_MS);
            await exited;
            clearTimeout(forceKill);
        },
    };
}

/** Короткая команда CLI: ждёт завершения, отдаёт вывод. `isInteractive` показывает вывод сразу - так пользователь видит ссылку входа. */
export function runCommand(command: string, args: string[], { isInteractive = false }: { isInteractive?: boolean } = {}): Promise<{ code: number; output: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        const collect = (chunk: Buffer) => {
            output += chunk.toString('utf8');
            if (isInteractive) {
                process.stdout.write(chunk);
            }
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        child.on('error', reject);
        child.on('close', (code) => resolve({ code: code ?? 1, output }));
    });
}
