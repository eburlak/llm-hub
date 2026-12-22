import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findExecutable, runCommand, startManagedProcess, type ManagedProcess } from './childProcess.ts';

// macOS режет путь unix-сокета на 104 байтах, Linux - на 108.
const MAX_SOCKET_PATH_LENGTH = 100;
const DAEMON_START_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 500;

export interface TunnelSettings {
    stateDirectory: string;
    hostname: string;
    port: number;
    authKey?: string;
}

export function getSocketPath(stateDirectory: string): string {
    const preferred = path.join(stateDirectory, 'tailscaled.sock');
    if (preferred.length <= MAX_SOCKET_PATH_LENGTH) {
        return preferred;
    }
    const suffix = crypto.createHash('sha256').update(stateDirectory).digest('hex').slice(0, 12);
    return path.join(os.tmpdir(), `llm-hub-${suffix}.sock`);
}

export function getDaemonArguments(stateDirectory: string, socketPath: string): string[] {
    // Без root нет TUN-устройства, а userspace-режиму оно и не нужно: входящие соединения
    // принимает tailscale serve. Порт 0 - чтобы не спорить за UDP 41641 с Tailscale.app на этом же Mac.
    return ['--tun=userspace-networking', `--statedir=${stateDirectory}`, `--socket=${socketPath}`, '--port=0'];
}

export function getUpArguments(socketPath: string, { hostname, authKey }: Pick<TunnelSettings, 'hostname' | 'authKey'>): string[] {
    return [`--socket=${socketPath}`, 'up', '--reset', `--hostname=${hostname}`, ...(authKey ? [`--auth-key=${authKey}`] : [])];
}

export function getServeArguments(socketPath: string, port: number): string[] {
    return [`--socket=${socketPath}`, 'serve', '--bg', `--tcp=${port}`, `tcp://127.0.0.1:${port}`];
}

async function waitForDaemon(tailscale: string, socketPath: string): Promise<boolean> {
    const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (fs.existsSync(socketPath) && (await runCommand(tailscale, [`--socket=${socketPath}`, 'status', '--json'])).output.includes('BackendState')) {
            return true;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    return false;
}

/**
 * Открывает хаб в частную сеть Tailscale без root: свой tailscaled в userspace-режиме, состояние
 * в папке хаба (переезжает вместе с ней), порт хаба публикуется через tailscale serve. Сам хаб
 * при этом слушает только 127.0.0.1. Первый запуск печатает ссылку для входа; на сервере без
 * браузера вместо неё - TS_AUTHKEY.
 */
export async function startTailscaleTunnel(settings: TunnelSettings): Promise<ManagedProcess | undefined> {
    const tailscale = findExecutable('tailscale');
    const tailscaled = findExecutable('tailscaled');
    if (tailscale === undefined || tailscaled === undefined) {
        console.warn('[hub] tunnel is off: install Tailscale (macOS: brew install tailscale, Linux: https://tailscale.com/download), or set HUB_TUNNEL=none');
        return undefined;
    }

    fs.mkdirSync(settings.stateDirectory, { recursive: true, mode: 0o700 });
    const socketPath = getSocketPath(settings.stateDirectory);
    fs.rmSync(socketPath, { force: true });
    const daemon = startManagedProcess({ name: 'tailscaled', command: tailscaled, args: getDaemonArguments(settings.stateDirectory, socketPath), isQuiet: true });

    try {
        if (!(await waitForDaemon(tailscale, socketPath))) {
            throw new Error(`tailscaled did not start within ${DAEMON_START_TIMEOUT_MS} ms`);
        }
        console.log('[hub] connecting to Tailscale; on the first start open the link below to sign in');
        const up = await runCommand(tailscale, getUpArguments(socketPath, settings), { isInteractive: true });
        if (up.code !== 0) {
            throw new Error(`tailscale up failed: ${up.output.trim()}`);
        }
        const serve = await runCommand(tailscale, getServeArguments(socketPath, settings.port));
        if (serve.code !== 0) {
            throw new Error(`tailscale serve failed: ${serve.output.trim()}`);
        }
        const status = JSON.parse((await runCommand(tailscale, [`--socket=${socketPath}`, 'status', '--json'])).output);
        const dnsName = String(status.Self?.DNSName ?? '').replace(/\.$/, '');
        console.log(`[hub] reachable in the tailnet at http://${settings.hostname}:${settings.port}${dnsName ? ` (http://${dnsName}:${settings.port})` : ''}`);
        return daemon;
    } catch (error: any) {
        console.warn(`[hub] tunnel is off: ${error.message}`);
        await daemon.stop();
        return undefined;
    }
}
