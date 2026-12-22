import fs from 'node:fs';
import path from 'node:path';

import { createKey, getKeyHash } from '../src/auth.ts';
import { parseHubFile } from '../src/config.ts';

const serviceName = process.argv[2];
if (serviceName === undefined || !/^[a-z0-9][a-z0-9-]*$/.test(serviceName)) {
    console.error('usage: npm run key -- <service-name>   (lowercase letters, digits and dashes)');
    process.exit(1);
}

const configPath = path.resolve(process.env.HUB_CONFIG ?? 'hub.config.json');
const examplePath = path.resolve(import.meta.dirname, '../hub.config.example.json');
const isNewConfig = !fs.existsSync(configPath);
const example = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
const config = isNewConfig ? { models: example.models, services: [] } : JSON.parse(fs.readFileSync(configPath, 'utf8'));

const key = createKey();
const existing = config.services.find((service: { name: string }) => service.name === serviceName);
if (existing === undefined) {
    const template = example.services.find((service: { name: string }) => service.name === serviceName);
    config.services.push({ ...(template ?? { models: ['*'], maxConcurrent: 1 }), name: serviceName, keyHash: getKeyHash(key) });
} else {
    existing.keyHash = getKeyHash(key);
}

parseHubFile(config);
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 4)}\n`);

console.log(`${isNewConfig ? 'Created' : 'Updated'} ${configPath}: ${existing === undefined ? 'added' : 'replaced the key of'} ${serviceName}.`);
console.log(`\nKey for ${serviceName}. The hub keeps only its hash, so copy it now:\n\n${key}\n`);
if (existing !== undefined) {
    console.log('The previous key stops working after the hub restarts.');
}
