import crypto from 'node:crypto';

import type { ServiceConfig } from './config.ts';

const KEY_PREFIX = 'hub_';

export function getKeyHash(key: string): string {
    return crypto.createHash('sha256').update(key).digest('hex');
}

export function createKey(): string {
    return `${KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

/** Хаб хранит только sha256 ключей: утёкший конфиг не даёт доступа. */
export function createAuthenticator(services: ServiceConfig[]): (authorization: string | undefined) => ServiceConfig | undefined {
    const servicesByHash = new Map(services.map((service) => [service.keyHash, service]));
    return (authorization) => {
        const key = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
        return key === undefined ? undefined : servicesByHash.get(getKeyHash(key));
    };
}
