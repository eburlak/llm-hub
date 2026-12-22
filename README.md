<p align="center">
  <img src="docs/banner.svg" alt="llm-hub: a self-hosted gateway for Ollama with API keys, a priority queue, model memory management and usage accounting" width="100%">
</p>

<p align="center">
  <a href="https://github.com/eburlak/llm-hub/actions/workflows/ci.yml"><img src="https://github.com/eburlak/llm-hub/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-ISC-blue" alt="License: ISC"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.18-339933?logo=node.js&logoColor=white" alt="Node 22.18+">
  <img src="https://img.shields.io/badge/runtime%20dependencies-0-brightgreen" alt="Zero runtime dependencies">
  <img src="https://img.shields.io/badge/API-Ollama%20%2B%20OpenAI--compatible-black" alt="Ollama and OpenAI-compatible API">
</p>

<p align="center">English | <a href="README.ru.md">Русский</a></p>

# llm-hub

**A self-hosted gateway for [Ollama](https://ollama.com) shared by several apps on one GPU.** Per-service
API keys, a priority queue where live chat goes before batch jobs, model memory management and
per-service token accounting. Speaks both the native Ollama API and the OpenAI-compatible API on
one port, so any OpenAI SDK, LangChain, LibreChat, Open WebUI, Continue, ollama-js or
ollama-python client works by changing the base URL and the key. Zero runtime dependencies.

## Features

- **API keys per service.** The config keeps only sha256 hashes; each key has its own model list,
  concurrency limit and priority ceiling.
- **Priority queue.** `interactive` requests go before `background` ones, services get a fair
  share, one service cannot take every slot. Slots are counted per model, so embeddings do not
  wait for chat.
- **Two APIs on one port.** Native Ollama `/api/*` and OpenAI-compatible `/v1/*`, with errors in
  the format each SDK expects.
- **No model reloads.** The hub owns `num_ctx`, `keep_alive` and load parameters, so clients
  cannot make Ollama reload or unload a model for everyone. Pinned models stay in memory.
- **Model aliases.** Clients ask for `chat`; switching every service to another model is one line.
- **Less memory, same speed.** Runs its own Ollama with a `q8_0` KV cache and flash attention:
  -28% memory on llama3.2 with a 32k context.
- **Usage accounting.** Requests, queue time, duration and tokens per service, a JSON log line
  per request with a request id, optional request and response bodies for debugging.
- **Private network access.** Rootless Tailscale: other machines reach the hub at
  `http://llm-hub:11500`, nothing is exposed to the internet.
- **Self-contained.** `npm start` starts Ollama, pulls missing models, warms up pinned ones and
  stops everything together. Moving to another machine is copying one folder.
- **Interactive API docs** at `/docs` (Scalar) and `/swagger`, OpenAPI 3.1 at `/openapi.json`.

## Quick start

Requires Node.js 22.18+ and [Ollama](https://ollama.com/download).
[Tailscale](https://tailscale.com/download) is optional, for access from other machines.

```sh
git clone https://github.com/eburlak/llm-hub.git
cd llm-hub
npm run key -- service-1   # creates hub.config.json and prints the key once
npm start                  # starts Ollama if needed, pulls models, listens on 127.0.0.1:11500
```

Any OpenAI client:

```python
from openai import OpenAI

client = OpenAI(base_url='http://127.0.0.1:11500/v1', api_key='hub_...')
print(client.chat.completions.create(model='chat', messages=[{'role': 'user', 'content': 'Hello'}]).choices[0].message.content)
```

Or plain curl against the native API:

```sh
curl -s http://127.0.0.1:11500/api/chat -H "Authorization: Bearer hub_..." -H "X-Priority: interactive" \
  -d '{"model":"chat","stream":false,"messages":[{"role":"user","content":"Hello"}]}'
```

## When to use it

| | Ollama alone | Ollama behind nginx or Caddy | llm-hub |
|---|---|---|---|
| Access control | none | one shared password or token | a key per service, revocable separately |
| Live chat during batch indexing | waits behind the batch | waits behind the batch | gets the next free slot before queued batch requests |
| A client changes `num_ctx` or `keep_alive` | model reloads or unloads for everyone | model reloads or unloads for everyone | ignored, the hub sets them |
| Who used how much | unknown | request counts from access logs | requests, waiting, time and tokens per service |
| OpenAI-compatible API | yes | yes | yes, plus key-scoped `/v1/models` |

llm-hub is built for one or a few Ollama machines shared by your own services. If you need many
cloud providers, budgets, a web UI and a database, a full LLM proxy such as
[LiteLLM](https://github.com/BerriAI/litellm) fits better.

The examples below use the two service templates from `hub.config.example.json`: `service-1`
and `service-2`.

## Contents

1. [How it works](#how-it-works)
2. [Installation and first start](#installation-and-first-start)
3. [Connecting services](#connecting-services)
4. [Keys and services](#keys-and-services)
5. [Models: aliases, memory, context](#models-aliases-memory-context)
6. [Saving resources](#saving-resources)
7. [Queue and priorities](#queue-and-priorities)
8. [Tunnel](#tunnel)
9. [Ollama behind the hub](#ollama-behind-the-hub)
10. [Settings reference](#settings-reference)
11. [API](#api)
12. [Observability: readiness, metrics, logs](#observability-readiness-metrics-logs)
13. [Operations](#operations)
14. [Moving to another machine](#moving-to-another-machine)
15. [Troubleshooting](#troubleshooting)
16. [Security](#security)
17. [Limitations](#limitations)
18. [Development](#development)

## How it works

```mermaid
flowchart LR
    subgraph hub_machine [hub machine]
        s1[service 1] -->|"127.0.0.1:11500"| hub[llm-hub]
        tailscaled[tailscaled] -->|"tcp 127.0.0.1:11500"| hub
        hub -->|"127.0.0.1:11434"| ollama[Ollama]
    end
    subgraph tailnet [other machines in Tailscale]
        s2[service 2] -->|"http://llm-hub:11500"| tailscaled
    end
```

- The hub listens only on `127.0.0.1`.
- Other machines reach it through Tailscale: `tailscale serve` publishes the hub port to the private network.
- Ollama also listens only on `127.0.0.1` and cannot be reached from outside.

The path of one model request:

1. The hub checks the key from `Authorization: Bearer hub_...` and finds the service.
2. Reads the body (no more than `HUB_MAX_BODY_BYTES`).
3. Resolves the model alias and checks that the service may use the model.
4. Puts in its own `keep_alive` and the model context, removes model load parameters from `options`.
5. Queues the request for its model with the priority from `X-Priority`. The priority cannot exceed the key's ceiling.
6. Once it gets a slot, sends the request to Ollama and streams the response to the client as is, chunk by chunk.
7. Picks token counters out of the response on the way. Frees the slot, writes a log line and the accounting.

## Installation and first start

### Requirements

| What | Why | How to install |
|---|---|---|
| Node.js 22.18+ | the hub is TypeScript without a build step, Node runs it directly | `brew install node` |
| Ollama | the models | [ollama.com/download](https://ollama.com/download) |
| Tailscale | access from other machines; without it the hub works locally only | macOS: `brew install tailscale`, Linux: [tailscale.com/download](https://tailscale.com/download) |
| Tailscale account | the private network; free, sign in with Google, GitHub or email | on the first hub start |

The hub has no runtime dependencies. `npm install` is only needed for type checking during development.

From `brew install tailscale` the hub needs two programs, `tailscale` and `tailscaled`. The
Tailscale.app application is neither needed nor in the way: the hub starts its own `tailscaled`.

### First start

```sh
git clone https://github.com/eburlak/llm-hub.git
cd llm-hub
npm run key -- service-1
npm run key -- service-2
npm start
```

**`npm run key -- service-1`**:

- creates `hub.config.json` from `hub.config.example.json` (models and the `service-1` and `service-2` service templates);
- adds the service with the hash of a new key;
- prints the key:

```
Created /Users/.../llm-hub/hub.config.json: added service-1.

Key for service-1. The hub keeps only its hash, so copy it now:

hub_Xr2...q8
```

The key is printed once. The hub keeps only the hash, the key cannot be recovered from it. Lost
it - issue a new one with the same command.

**`npm start`** prints something like:

```
[hub] started Ollama at http://127.0.0.1:11434
[hub] listening on http://127.0.0.1:11500, Ollama: http://127.0.0.1:11434, services: service-1, service-2
[hub] connecting to Tailscale; on the first start open the link below to sign in

To authenticate, visit:

	https://login.tailscale.com/a/1a2b3c4d

[hub] reachable in the tailnet at http://llm-hub:11500 (http://llm-hub.tail1234.ts.net:11500)
[hub] pulling bge-m3:latest on http://127.0.0.1:11434
[hub] pulled bge-m3:latest on http://127.0.0.1:11434
```

Open the sign-in link in a browser and sign in to Tailscale. This is needed once: the state is
saved in `.hub/`, later starts connect on their own.

While the hub waits for the Tailscale sign-in, local clients already work: the server starts before the tunnel.

### Check

```sh
curl -s localhost:11500/healthz
# {"status":"ok","active":0,"queued":0,"capacity":1}

curl -s localhost:11500/readyz
# {"ready":true,"hosts":[{"host":"http://127.0.0.1:11434","isReachable":true,"missing":[]}]}

curl -s -H "Authorization: Bearer hub_..." localhost:11500/api/tags
# the models this key may use, plus its aliases

curl -s -H "Authorization: Bearer hub_..." -H "X-Priority: interactive" \
  -d '{"model":"chat","stream":false,"messages":[{"role":"user","content":"Say OK"}]}' \
  localhost:11500/api/chat
```

`/readyz` answers 503 while models are being pulled. The `missing` list shows which are not there yet.

## Connecting services

### Any service

Give each service its own key and the hub address, for example in its `.env`:

```
LLM_HUB_URL=http://127.0.0.1:11500     # from another machine - http://llm-hub:11500
LLM_HUB_KEY=hub_...                    # npm run key -- service-1
```

- Requests where a person waits for the answer go with `X-Priority: interactive`; batch jobs and
  indexing go with `background`.
- Clients that pick a model via `/api/tags` and `/api/show` get the real model's data for an alias,
  including capabilities such as tool support, so `chat` passes their checks.
- Embeddings take an exact model name: aliases are rejected.
- `keep_alive` and `num_ctx` sent by the client have no effect: the hub sets them.
- A model the key may not use is absent from `/api/tags` and `/v1/models`, so to the client it
  looks like a model that is not pulled.
- Keep the client's own concurrency no higher than the key's `maxConcurrent`: extra requests are
  not an error, they just wait in the hub queue.

### OpenAI clients

The hub key is passed as a regular OpenAI API key, the address is `http://llm-hub:11500/v1`.

Python:

```python
from openai import OpenAI

client = OpenAI(base_url='http://llm-hub:11500/v1', api_key='hub_...', default_headers={'X-Priority': 'interactive'})
reply = client.chat.completions.create(model='chat', messages=[{'role': 'user', 'content': 'Hello'}])
print(reply.choices[0].message.content)
```

Node:

```js
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: 'http://llm-hub:11500/v1', apiKey: process.env.LLM_HUB_KEY });
const stream = await client.chat.completions.create({ model: 'chat', stream: true, messages: [{ role: 'user', content: 'Hello' }] });
for await (const chunk of stream) {
    process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}
```

Ready-made applications (LibreChat, Open WebUI, Continue and others) connect as an
"OpenAI-compatible" provider with the same address and key. They take the model list from
`/v1/models`: it has only the models the key may use, and its aliases.

### Ollama clients

The hub address instead of the Ollama address, plus the `Authorization` header.

ollama-js:

```js
import { Ollama } from 'ollama';

const ollama = new Ollama({
    host: 'http://llm-hub:11500',
    headers: { Authorization: `Bearer ${process.env.LLM_HUB_KEY}`, 'X-Priority': 'interactive' },
});
const response = await ollama.chat({ model: 'chat', messages: [{ role: 'user', content: 'Hello' }] });
```

ollama-python:

```python
from ollama import Client

client = Client(host='http://llm-hub:11500', headers={'Authorization': f'Bearer {key}', 'X-Priority': 'background'})
client.embed(model='bge-m3', input=['text'])
```

A new service needs a key: `npm run key -- <name>`, then adjust its `models` in
`hub.config.json` and restart the hub.

## Keys and services

A service is an entry in `services` of `hub.config.json`:

```json
{
    "name": "service-1",
    "keyHash": "0bbd5195...6f78",
    "models": ["chat"],
    "maxConcurrent": 1,
    "maxPriority": "interactive",
    "defaultPriority": "background"
}
```

| Field | Required | Default | Meaning |
|---|---|---|---|
| `name` | yes | - | name in logs and metrics: lowercase Latin letters, digits, hyphen |
| `keyHash` | yes | - | sha256 of the key in hex, 64 characters; written by `npm run key` |
| `models` | yes | - | allowed models: exact names or aliases; `"*"` - all models of the host |
| `maxConcurrent` | no | 1 | how many slots the service holds at once |
| `maxPriority` | no | `interactive` | priority ceiling; `background` - the service never gets ahead of other services' interactive requests |
| `defaultPriority` | no | `background` | priority of a request without `X-Priority`; not above `maxPriority` |

How `npm run key -- <name>` works:

- **New service.** If `hub.config.example.json` has a template with this name, its fields are used.
  If not - `models: ["*"]` and `maxConcurrent: 1`; narrow the model list by hand.
- **Existing service.** The key is replaced, other fields stay. This is how a leaked or lost key
  is rotated.
- **When the key takes effect.** The config is read at hub start. The new key starts working and
  the old one stops after a hub restart.
- **Validation.** The whole config is validated before writing. The script will not save a broken `hub.config.json`.

To revoke access, remove the service entry from `hub.config.json` and restart the hub.

The key is accepted only in the `Authorization: Bearer <key>` header, never in the URL.

## Models: aliases, memory, context

The `models` section of `hub.config.json`:

```json
"models": {
    "aliases": { "chat": "gemma4:latest" },
    "pinned": ["gemma4:latest", "bge-m3:latest"],
    "context": {}
}
```

### Names

The hub compares names the way Ollama does: `bge-m3` and `bge-m3:latest` are the same model. The
tag is added only when there is none: `gemma3:4b` stays as is.

### Aliases (`aliases`)

- **Why.** A client asks for `chat`, the hub sends `gemma4:latest` to Ollama. To move all
  services to another model, change one line and restart the hub.
- **Where they show up.** In `/api/tags` an alias looks like a separate model with the size,
  digest and capabilities of the real one. `/api/show` for an alias returns the real model's data.
- **Access.** A service with `models: ["chat"]` may call both `chat` and `gemma4:latest` - it is one model.
  And the other way round: a service with `models: ["gemma4"]` sees and may use the `chat` alias.
- **Not for embeddings.** Aliases are rejected in `/api/embed` with 400. Vectors of different
  models are incompatible: if an embedding alias were quietly switched to another model, RAG
  search would start comparing incomparable vectors. Embedding clients name the exact model.

### Memory (`pinned` and `HUB_KEEP_ALIVE`)

- The hub always replaces the client's `keep_alive` with its own.
- Models from `pinned` get `keep_alive: -1`: the hub loads them at start (`HUB_WARM_UP`) and they stay in memory.
- Other models get `HUB_KEEP_ALIVE` (`5m` by default) and are unloaded after 5 minutes idle.
- A client can neither unload someone else's model (`keep_alive: 0`) nor hold memory forever.

How many models to pin depends on the machine's memory. A Mac with 16-17 GB fits gemma4 (9.6 GB)
and bge-m3 (1.2 GB) together with the KV cache. A third generation model will not fit: Ollama
starts unloading one to load another, and every switch costs seconds of loading. That is why the
example has one shared generation model and one embedder.

`OLLAMA_MAX_LOADED_MODELS` (2 by default) limits how many models Ollama keeps at once. It must
be no less than the number of pinned models.

### Context (`OLLAMA_CONTEXT_LENGTH` and `context`)

- **Why the hub sets the context.** Ollama loads a model for a specific `num_ctx`. A request with
  another `num_ctx` makes it unload the model and load it again: seconds of downtime for gemma4,
  on every change. If one service sends 8192, another 32768 and a `/v1` client no `num_ctx` at all,
  the model reloads on almost every request.
- **What the hub does.** It puts the same context into every model request through `/api`,
  whatever the client sent. By default it is `OLLAMA_CONTEXT_LENGTH`, the same one Ollama gives
  `/v1` requests. If `OLLAMA_CONTEXT_LENGTH` is not set, the hub removes `num_ctx` from the request
  and Ollama picks the context, also the same for everyone.
- **How much.** No less than the largest client request: clients with long prompts may ask
  for 32768 tokens. If a client asks for more than the hub has, the prompt gets truncated. The hub marks
  such requests in the log with the `contextRequested` field - a sign the context should go up.
- **Memory.** The KV cache is reserved per slot, so a larger context means more memory even for
  short requests. How much more depends on the model: for gemma4 with a compressed cache, 32768
  instead of 8192 costs only 0.4 GB (4.9 → 5.3 GB with 2 slots); models without sliding window
  attention cost noticeably more.
- **A model's own context.** `"context": { "qwen3:8b": 16384 }` in `models`. But `/v1` requests
  to that model still get `OLLAMA_CONTEXT_LENGTH`: the OpenAI-compatible API of Ollama does not
  accept `num_ctx`. If a model is used through both `/v1` and `/api`, do not give it its own
  context. The hub warns about this at start.

### Which models the hub considers required

Required are:

- models from `pinned`;
- alias targets;
- models listed explicitly in services' `models`, except `"*"`.

The hub pulls them at start (`HUB_PULL_MISSING=true`) and checks them in `/readyz`.

## Saving resources

What the hub does so that models take less memory and do not sit idle. Measured on a Mac with M5
and 16 GB.

| What | How | Gain |
|---|---|---|
| Compressed KV cache | the Ollama started by the hub keeps the context cache in `q8_0` instead of `f16` | llama3.2 with a 32768 context: 5.9 → 4.2 GB (-28%); gemma4, 2 slots of 32768: 5.8 → 5.3 GB. Same speed (within noise) |
| One context per model | the hub puts the same `num_ctx` into every request | no model reloads on `num_ctx` changes: up to 0.8 s on llama3.2 and seconds on gemma4 per change before, 0 now |
| Load parameters belong to the hub | `num_thread`, `num_gpu`, `num_batch`, `use_mmap` and similar are removed from the client's `options` | a client cannot reload the model for everyone by sending `num_thread: 4` |
| Warm-up | pinned models are loaded at start with the context requests will get | the first request does not wait for loading (about 2.6 s for gemma4) |
| Slots per model | chat and embeddings use separate queues | embedding batches do not delay chat; embeddings take 70-80 ms while chat is busy |
| `keep_alive` belongs to the hub | non-pinned models are unloaded after `HUB_KEEP_ALIVE` idle | memory is not held by models nobody uses |

The hub itself is one Node process without dependencies; it does not buffer model responses but
passes them through chunk by chunk. Its own footprint is about 80 MB of memory idle and about
100 MB under load (300 requests in 3 seconds), 0 CPU idle. That is Node's baseline - a fraction
of a percent next to the models.

All of this works fully only if the hub started Ollama. If Ollama.app is already running, the hub
cannot set its cache compression and parallelism (see [Ollama behind the hub](#ollama-behind-the-hub)).

Settings for a Mac with 16 GB:

```
OLLAMA_CONTEXT_LENGTH=32768
OLLAMA_KV_CACHE_TYPE=q8_0
HUB_SLOTS_PER_HOST=2
OLLAMA_MAX_LOADED_MODELS=2
```

If a browser and an IDE are open on the same machine, `HUB_SLOTS_PER_HOST=1`.

## Queue and priorities

### Slots

Each model on each host has `HUB_SLOTS_PER_HOST` slots - concurrent requests to it. Ollama counts
the same way: `OLLAMA_NUM_PARALLEL` applies to each model separately. The number must match
`OLLAMA_NUM_PARALLEL` of that Ollama.

So different models do not wait for each other: while chat holds the gemma4 slots,
embeddings go through their own bge-m3 slots.

- If the hub has more slots than Ollama has parallel requests, the extra requests queue inside
  Ollama. There are no priorities there, and the hub loses its point.
- If fewer, Ollama sits idle.

Only `/api/chat`, `/api/generate` and `/api/embed` take a slot. The service requests `/api/tags`,
`/api/show` and `/api/version` bypass the queue.

### Who gets a freed slot

1. Interactive requests first, then background ones.
2. Within a class - the request of the service with fewer active requests right now. So one
   service with a batch of requests does not take everything while another waits.
3. On a tie - whoever has waited longer.
4. A service already holding `maxConcurrent` slots is skipped. The slot goes to the next in
   line, even a background one, so the GPU does not sit idle.

### Request priority

- Header `X-Priority: interactive` or `background`.
- No header or an unknown value - the key's `defaultPriority` applies.
- If the key has `maxPriority: background`, every request of this service is background.

Rule of thumb: `interactive` - a person looks at the screen and waits for the answer (chat, a UI
button). `background` - nobody waits (indexing, nightly jobs, batch processing).

### Overflow and waiting

- If more than `HUB_MAX_QUEUE` requests are waiting, a new request immediately gets 503 with `Retry-After: 5`.
- If a request waited for a slot longer than `HUB_QUEUE_TIMEOUT_MS`, it gets 503 with `Retry-After` of the same duration.
- If the client disconnects while waiting, the request is silently removed from the queue.

### Execution

- **Cancellation.** The client dropped the connection mid-response - the hub aborts the request
  to Ollama and generation stops. The slot is freed immediately.
- **Timeout.** If the response does not finish within `HUB_REQUEST_TIMEOUT_MS`, the request is
  aborted. Before the response starts the client gets 504; mid-stream the connection is closed.
- **Unreachable host.** If an Ollama host did not answer (connection refused or 503), it is
  picked last for 10 seconds. It is not excluded completely: with a single host the queue does not stall.

How long a request waited for a slot is in the `X-Hub-Queued-Ms` response header and in the log.

## Tunnel

### Why Tailscale

Services on other machines must reach the hub, but the hub must not be visible from the internet.

- Tailscale builds a private network between your machines over the regular internet, encrypted
  with WireGuard. It goes through NAT and a home router without configuration.
- Every machine in the network has a stable name. The hub is `llm-hub`.
- A public tunnel (Cloudflare, ngrok) would expose the hub to the whole internet. Only the key
  would protect it, and random traffic would still reach the hub.

### What `npm start` does

1. Looks for `tailscale` and `tailscaled` in `PATH`. If they are missing, prints a hint and works without a tunnel.
2. Starts its own `tailscaled` in userspace mode:
   - no root and no TUN device;
   - the state lives in `.hub/tailscale/`;
   - a random UDP port, so it does not conflict with Tailscale.app.
3. `tailscale up --reset --hostname=llm-hub`:
   - on the first start prints a sign-in link and waits for you to sign in;
   - later connects on its own.
4. `tailscale serve --bg --tcp=11500 tcp://127.0.0.1:11500` publishes the hub port to the private network.
5. Prints the address where the hub is reachable in the network.
6. When the hub stops, `tailscaled` stops with it.

If `tailscaled` crashes, the hub restarts it after 3 seconds. If the tunnel did not come up (no
package, sign-in error), the hub prints the reason and keeps working locally.

### Hub address in the network

- `http://llm-hub:11500` - the short MagicDNS name. MagicDNS is on by default in new Tailscale networks.
- `http://llm-hub.<your-tailnet>.ts.net:11500` - the full name, printed by the hub at start.
- `http://100.x.y.z:11500` - the node IP, shown in `tailscale status` and in the [admin console](https://login.tailscale.com/admin/machines).

If the name `llm-hub` is already taken in the network (for example, by an old installation),
Tailscale gives `llm-hub-1`. Remove the old machine in the admin console and restart the hub.

### Connect a client machine

On every machine whose services call the hub:

```sh
# macOS: the Tailscale app from the App Store or https://tailscale.com/download, sign in with the same account
# Linux
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

After signing in with the same account, check: `curl http://llm-hub:11500/healthz`.

Docker containers on that machine reach Tailscale through the host network. If a container
cannot resolve `llm-hub`, use the full name `llm-hub.<tailnet>.ts.net` or the IP `100.x.y.z`.

### Machine without a browser

On a server there is nowhere to open the sign-in link. Create an auth key in the
[admin console](https://login.tailscale.com/admin/settings/keys) and put it into the hub's `.env`:

```
TS_AUTHKEY=tskey-auth-...
```

The key is needed only for the first sign-in: after that the node lives on the state in `.hub/`.

### Without a tunnel

`HUB_TUNNEL=none` - the hub is reachable only from this machine.

## Ollama behind the hub

### Order at start

For each host in `OLLAMA_HOSTS` the hub does one of three things at start:

1. **Ollama already answers** (for example, the Ollama.app application is running). The hub uses
   it as is but cannot change its settings: parallelism, KV cache compression and context stay
   its own, and the savings from [Saving resources](#saving-resources) do not apply. The hub
   prints a warning. Better quit Ollama.app and remove it from login items, then the hub starts
   its own, configured one.
2. **The host is on this machine (`127.0.0.1`, `localhost`) and does not answer.** The hub starts
   `ollama serve` itself and stops it together with itself. Settings come from the hub's:

   | Ollama variable | Source |
   |---|---|
   | `OLLAMA_HOST` | the address from `OLLAMA_HOSTS` |
   | `OLLAMA_NUM_PARALLEL` | `HUB_SLOTS_PER_HOST` |
   | `OLLAMA_MAX_LOADED_MODELS` | the hub's `OLLAMA_MAX_LOADED_MODELS`, 2 by default |
   | `OLLAMA_CONTEXT_LENGTH` | the hub's `OLLAMA_CONTEXT_LENGTH`, if set |
   | `OLLAMA_KV_CACHE_TYPE` | the hub's `OLLAMA_KV_CACHE_TYPE`, `q8_0` by default |
   | `OLLAMA_FLASH_ATTENTION` | always `1`: compressed KV cache does not work without it |

   If Ollama crashes, the hub restarts it after 3 seconds.
3. **The host is remote and does not answer.** The hub prints a warning and leaves it alone: it
   does not start anything on another machine.

To keep Ollama settings always in line with the hub, quit Ollama.app and remove it from login
items. Then the hub starts Ollama itself. If you need Ollama.app, configure it by hand:

```sh
launchctl setenv OLLAMA_NUM_PARALLEL 1
# restart Ollama.app; repeat the command after a Mac reboot
```

`HUB_MANAGE_OLLAMA=false` - the hub never starts Ollama itself.

### Pulling models

`HUB_PULL_MISSING=true` (default):

- after start the hub compares the required models with the ones installed on each host and
  pulls the missing ones one by one;
- if a host is not up yet, the hub waits for it up to a minute;
- an error with one model (a typo in the name, no network) does not stop the others and goes to the log.

`HUB_PULL_MISSING=false` - only a warning in the log. Pull by hand: `ollama pull <model>`.

## Settings reference

The hub reads variables from the environment and from `.env` in the hub folder. All are optional,
see `.env.example`.

| Variable | Default | Meaning |
|---|---|---|
| `HUB_HOST` | `127.0.0.1` | address the hub listens on; other machines come through the tunnel, no need to change |
| `HUB_PORT` | `11500` | hub port; the same port is published to Tailscale |
| `HUB_CONFIG` | `hub.config.json` | path to the models and services config |
| `HUB_STATE_DIR` | `.hub` | working files: the Tailscale state |
| `HUB_TUNNEL` | `tailscale` | `tailscale` or `none` |
| `HUB_TUNNEL_HOSTNAME` | `llm-hub` | node name in Tailscale |
| `TS_AUTHKEY` | - | Tailscale auth key for a machine without a browser |
| `OLLAMA_HOSTS` | `http://127.0.0.1:11434` | Ollama hosts, comma separated |
| `HUB_MANAGE_OLLAMA` | `true` | start Ollama if it is not running on this machine |
| `OLLAMA_MAX_LOADED_MODELS` | `2` | how many models the hub-started Ollama keeps in memory |
| `OLLAMA_CONTEXT_LENGTH` | Ollama's default | context of all models; the hub puts it into `/api` requests, Ollama into `/v1` |
| `OLLAMA_KV_CACHE_TYPE` | `q8_0` | KV cache precision: `f16`, `q8_0` (half the memory) or `q4_0` |
| `HUB_PULL_MISSING` | `true` | pull required models at start |
| `HUB_WARM_UP` | `true` | load pinned models at start |
| `HUB_SLOTS_PER_HOST` | `1` | concurrent requests to one model per host; equals `OLLAMA_NUM_PARALLEL` |
| `HUB_MAX_QUEUE` | `64` | how many requests may wait for a slot; `0` - no queue |
| `HUB_QUEUE_TIMEOUT_MS` | `120000` | how long a request waits for a slot before 503 |
| `HUB_REQUEST_TIMEOUT_MS` | `600000` | how long one model request may last before it is aborted |
| `HUB_CONTROL_TIMEOUT_MS` | `5000` | timeout of service requests: `/api/tags`, `/api/show`, checks |
| `HUB_MAX_BODY_BYTES` | `33554432` (32 MB) | request body limit; embedding batches can be large |
| `HUB_KEEP_ALIVE` | `5m` | `keep_alive` for non-pinned models |
| `HUB_LOG_DIR` | `logs` | folder of the daily request log; `none` - stdout only |
| `HUB_LOG_RETENTION_DAYS` | `14` | how many days to keep the log and bodies |
| `HUB_LOG_BODIES` | - | services, comma separated (`*` - all), whose request and response bodies go to `logs/bodies` |

Numbers are validated at start. `HUB_SLOTS_PER_HOST=0` or `HUB_TUNNEL=ngrok` stop the hub with a
clear error instead of silently turning into a default.

`hub.config.json` is described in [Keys and services](#keys-and-services) and
[Models](#models-aliases-memory-context). Without the file the hub does not start and suggests
`npm run key`.

Settings are read once at start. After editing `.env` or `hub.config.json`, restart the hub.

## API

Interactive documentation opens in a browser without a key:

| Address | What is there |
|---|---|
| `/docs` | the main one: quick start, choosing between `/v1` and `/api`, examples with OpenAI SDK, ollama-js and curl, test requests with a key |
| `/swagger` | the same in Swagger UI, for those used to it |
| `/openapi.json` | OpenAPI 3.1 specification: for Postman, Insomnia and client generators |

For example, `http://127.0.0.1:11500/docs` on the hub machine or `http://llm-hub:11500/docs` from the Tailscale network.

The source of the specification is `openapi.json` in the root. The hub serves it with its own
aliases and models from the config added to the model name examples. A test compares the paths
in `openapi.json` with the server routes: a new route without a description in the specification
fails `npm test`. The pages load Scalar and Swagger UI from jsDelivr with versions pinned by SRI
hashes. Scalar's cloud features (Share, Generate SDK, Ask AI) and its telemetry are off: the page
talks only to the CDN and to the hub itself.

The hub returns errors in the format of the API the client called, so that its SDK can parse them:

- `/api/...` - `{ "error": "text" }`, as Ollama does;
- `/v1/...` - `{ "error": { "message": "text", "type": "authentication_error", "code": null } }`, as OpenAI does.
  `type`: 400 and 413 - `invalid_request_error`, 401 - `authentication_error`, 403 - `permission_error`,
  404 - `not_found_error`, everything else - `server_error`.

The OpenAI SDK retries on 503 by itself and respects `Retry-After`.

### Model requests

A key is required. Body and response are Ollama's: [native API](https://docs.ollama.com/api),
[OpenAI-compatible](https://docs.ollama.com/api/openai-compatibility).

| Request | Takes a slot | What the hub changes in the body |
|---|---|---|
| `POST /api/chat` | yes | alias → model, `keep_alive`, hub context in `options.num_ctx`, no load parameters |
| `POST /api/generate` | yes | the same |
| `POST /api/embed` | yes | the same; aliases rejected |
| `POST /v1/chat/completions` | yes | alias → model, `keep_alive`; when streaming - `stream_options.include_usage` |
| `POST /v1/completions` | yes | the same |
| `POST /v1/embeddings` | yes | alias → model, `keep_alive`; aliases rejected |

`/v1` specifics:

- **Context.** The OpenAI-compatible API of Ollama does not accept `num_ctx`: the context size for
  `/v1` is Ollama's own `OLLAMA_CONTEXT_LENGTH`. `context` from `hub.config.json` does not affect `/v1`.
- **`keep_alive`.** Ollama understands it in `/v1` too, so pinned models stay in memory with
  either API.
- **Tokens in a stream.** The OpenAI format sends them only with `stream_options.include_usage`.
  The hub always asks for them for accounting. If the client did not ask, the hub cuts this
  service chunk (`"choices": []`) out of the stream: some clients crash on it.
- **Thinking models.** gemma4, qwen3, deepseek-r1 spend part of `max_tokens` on reasoning.
  With a small `max_tokens` the answer may come back empty: that is the model, not the hub.

A stream (`"stream": true`) is passed to the client chunk by chunk as it is generated. A regular
response comes whole.

Request headers:

| Header | Meaning |
|---|---|
| `Authorization: Bearer hub_...` | service key, required |
| `X-Priority: interactive` or `background` | queue priority, optional |

Response headers: `X-Hub-Queued-Ms` - how many milliseconds the request waited for a slot,
`X-Hub-Request-Id` - the request id in the hub log.

### Service requests

| Request | Key | Returns |
|---|---|---|
| `GET /api/tags` | yes | the models the key may use, plus its aliases with the real models' data |
| `POST /api/show` | yes | model data; accepts `model` or `name`, resolves the alias, checks access |
| `GET /api/version` | yes | Ollama version |
| `GET /v1/models` | yes | the same as `/api/tags` in the OpenAI format: `{ object: "list", data: [{ id, object, created, owned_by }] }` |
| `GET /v1/models/{id}` | yes | one model, or 404 if it does not exist or the key may not use it |
| `GET /metrics` | yes | queue and per-service accounting, see below |
| `GET /healthz` | no | the hub is alive: `{ status, active, queued, capacity }` |
| `GET /readyz` | no | readiness: 200 or 503, `{ ready, hosts: [{ host, isReachable, missing, error? }] }` |

### Closed requests

`/api/pull`, `/api/push`, `/api/create`, `/api/copy`, `/api/delete`, `/api/ps` and any other paths
answer 404. Of the OpenAI-compatible paths the hub passes only the ones listed above.
`/v1/responses`, `/v1/images`, `/v1/audio` and the rest answer 404 too. Only the machine owner
can pull, delete or create a model: with `ollama` in a console or with `hub.config.json` and
pulling at start. `/api/ps` is closed because it shows other services' activity.

### Response codes

| Code | When | What the client should do |
|---|---|---|
| 400 | body is not JSON, no `model`, an alias in `/api/embed` | fix the request |
| 401 | no key or an unknown key | check the key; after `npm run key` the hub must be restarted |
| 403 | the key may not use the model | add the model to the service's `models` |
| 404 | the path is closed by the hub, or Ollama does not know the model | for a model: `/readyz`, pulling |
| 413 | body larger than `HUB_MAX_BODY_BYTES` | split the batch |
| 502 | Ollama is unreachable | retry: for the next 10 seconds the hub sends requests to other hosts, if any |
| 503 + `Retry-After` | the queue is full or no slot freed in time | retry after `Retry-After` seconds |
| 504 | Ollama did not finish within `HUB_REQUEST_TIMEOUT_MS` | shrink the request or raise the timeout |

Other Ollama codes (for example, 500 on a model error) go to the client as is.

## Observability: readiness, metrics, logs

### `/healthz` and `/readyz`

- `/healthz` answers 200 while the hub process is alive. Good for a "has it hung" check.
- `/readyz` polls the Ollama hosts every time. 200 - at least one host answers and has all the
  required models. Good after start, a move or pulling.

### `/metrics`

```sh
curl -s -H "Authorization: Bearer hub_..." localhost:11500/metrics
```

```json
{
    "scheduler": {
        "active": 1, "queued": 0, "capacity": 1,
        "byService": { "service-2": { "active": 1, "queued": 0 } },
        "byModel": { "bge-m3:latest": { "active": 1, "queued": 0 } }
    },
    "usage": {
        "startedAt": "2026-12-21T11:39:13.115Z",
        "services": {
            "service-2": {
                "requests": 42, "rejected": 0, "failed": 1,
                "promptTokens": 18230, "outputTokens": 5120,
                "queuedMs": { "total": 3100, "max": 900 },
                "durationMs": { "total": 98000, "max": 7400 }
            }
        }
    }
}
```

| Field | Meaning |
|---|---|
| `requests` | model requests that got a slot (including failed and cancelled ones) |
| `rejected` | queue rejections: 503 because of overflow or waiting |
| `failed` | Ollama error responses, aborts and client cancellations |
| `promptTokens`, `outputTokens` | input and output tokens from Ollama's counters |
| `queuedMs` | waiting for a slot: sum and maximum |
| `durationMs` | time from getting a slot to the end of the response: sum and maximum |

The counters live in memory since start (`startedAt`) and reset on restart.

### Logs

The hub writes to stdout:

- `[hub] ...` lines - start, tunnel, pulling, shutdown, warnings;
- one JSON line per model request.

The request JSON lines are also written to the day file `logs/<date>.jsonl` (the folder is
`HUB_LOG_DIR`), so the history survives a restart and a closed terminal. Files older than
`HUB_LOG_RETENTION_DAYS` days (14 by default) are deleted when the day changes.
`HUB_LOG_DIR=none` - stdout only.

```json
{"at":"2026-12-21T11:39:21.566Z","requestId":"5f0c2a9e-3b1d-4c6e-9a8f-1d2e3f4a5b6c","service":"service-1","endpoint":"chat","model":"gemma4:latest","priority":"interactive","host":"http://127.0.0.1:11434","status":200,"queuedMs":0,"durationMs":2704,"promptTokens":11,"outputTokens":2}
```

`status` - Ollama's response code, `cancelled` - the client left, `0` - Ollama did not answer.

`requestId` comes to the client in the `X-Hub-Request-Id` response header: use it to find the
request in the log.

`contextRequested` appears only if the client asked for a larger context than the model has on
the hub: Ollama truncated such a prompt. Frequent entries with it mean `OLLAMA_CONTEXT_LENGTH`
should go up.

Request and response texts are not logged by default. To investigate a strange model answer,
turn them on for the services you need: `HUB_LOG_BODIES=service-1` (comma separated, `*` - all).
Then every model request gets a file `logs/bodies/<date>/<time>-<service>-<requestId>.json`: the
body sent to Ollama (already with the hub's model, `keep_alive` and context) and Ollama's response
as is, for a stream - all chunks in a row. Embeddings are not written: the response is just
vectors. Prompts contain client data, so turn this on for the investigation and off afterwards.

The hub silences the output of `ollama serve` and `tailscaled` so it does not drown in it. When
in trouble, run them by hand.

## Operations

### Start and stop

- `npm start` - start in a terminal, Ctrl+C - stop.
- On SIGTERM or Ctrl+C the hub stops accepting new connections and waits for current requests up
  to 10 seconds. Then it stops its `tailscaled` and Ollama. An Ollama.app it did not start is left alone.

### Autostart on a Mac

`deploy/io.llm-hub.plist` is a launchd agent: the hub starts at login and comes back after a crash.

```sh
cp deploy/io.llm-hub.plist ~/Library/LaunchAgents/
# in the file replace /path/to/llm-hub with the folder path, check the node path: which node
launchctl load ~/Library/LaunchAgents/io.llm-hub.plist

launchctl unload ~/Library/LaunchAgents/io.llm-hub.plist     # stop and remove
tail -f hub.log                                              # log
```

The plist sets `PATH` with `/opt/homebrew/bin` and `/usr/local/bin`: launchd starts with an empty
environment, and without it the hub will not find `tailscale` and `ollama`.

The first Tailscale sign-in is easier with `npm start` in a terminal where the link is visible.
Then switch to launchd.

### Autostart on Linux

A systemd unit, `/etc/systemd/system/llm-hub.service`:

```ini
[Unit]
Description=llm-hub
After=network-online.target

[Service]
User=hub
WorkingDirectory=/srv/llm-hub
ExecStart=/usr/bin/node --env-file-if-exists=.env index.ts
Restart=always
KillSignal=SIGTERM
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now llm-hub
journalctl -u llm-hub -f
```

### Add a service

1. `npm run key -- <name>`, copy the key.
2. In `hub.config.json` narrow `models` and set `maxConcurrent` and priorities.
3. Restart the hub.
4. Give the key to the service.

### Change the model for everyone

1. `ollama pull <new>`, or change the alias and keep `HUB_PULL_MISSING` on.
2. Replace the name in `aliases` and `pinned`, adjust `context` if needed.
3. Restart the hub.

Remove the old model by hand: `ollama rm <old>`. The embedding model is not changed this way: for
a RAG it means reindexing.

### Update the hub

Replace the code files (`index.ts`, `src/`, `scripts/`, `package.json`) and restart.
Leave `hub.config.json`, `.env` and `.hub/` alone.

## Moving to another machine

The whole hub lives in its folder:

| What | Why |
|---|---|
| code | the hub itself |
| `hub.config.json` | models and key hashes; clients keep working with their keys |
| `.env` | settings |
| `.hub/` | the node identity in Tailscale; the node joins the network under the same name without a new sign-in |

Steps:

1. On the new machine install Node 22.18+, Ollama and Tailscale (see [Requirements](#requirements)).
2. Stop the hub on the old machine.
3. Copy the whole folder, for example `rsync -a llm-hub/ server:/srv/llm-hub/`.
4. On the new machine run `npm start`. The hub starts Ollama, joins Tailscale as `llm-hub` and pulls the models.
5. Check `curl localhost:11500/readyz`, and from a client machine `curl http://llm-hub:11500/healthz`.
6. If the hardware is different, adjust `.env`: `HUB_SLOTS_PER_HOST` (2-4 is reasonable on a 24 GB
   GPU), `OLLAMA_MAX_LOADED_MODELS`, `OLLAMA_CONTEXT_LENGTH`. In `hub.config.json` adjust
   `pinned` and `context`.

Clients change nothing if they used `http://llm-hub:11500`. Clients with `127.0.0.1:11500` on the
old machine move to `http://llm-hub:11500`.

Do not run two copies of the hub with the same `.hub/` at once: Tailscale treats them as one node
and connections will jump between machines. If the old machine should stay in the network as a
separate hub, delete its `.hub/` and set another `HUB_TUNNEL_HOSTNAME`.

**Embeddings.** A RAG may compare the embedding model digest with the one recorded in its
database at start. If the new machine pulled a different build of the model with the same tag,
such a RAG refuses to start. To avoid that, copy Ollama's models together with the hub
(`~/.ollama/models`, on Linux `/usr/share/ollama/.ollama/models`). If a different build is already
pulled, reindex.

## Troubleshooting

| What you see | Cause | What to do |
|---|---|---|
| `hub.config.json does not exist yet` | first start without keys | `npm run key -- <service>` |
| `cannot read hub.config.json` or an error about a field | broken JSON or field | the error names the field |
| `tunnel is off: install Tailscale` | no `tailscale` or `tailscaled` in `PATH` | `brew install tailscale`; under launchd check `PATH` in the plist |
| start hangs after `connecting to Tailscale` | waiting for sign-in | open the link from the log; on a server - `TS_AUTHKEY` |
| `tunnel is off: tailscale up failed` | the auth key expired or the node was removed in the admin console | a new `TS_AUTHKEY`, or delete `.hub/tailscale` and sign in again |
| `llm-hub` does not resolve from another machine | the machine is not in the same Tailscale network or MagicDNS is off | `tailscale status` on the client; the full name or the `100.x` IP |
| the name became `llm-hub-1` | an old entry is left in the network | remove it in the Tailscale admin console, restart the hub |
| `using the Ollama already running` | Ollama.app is running | quit it so the hub starts its own, or set `OLLAMA_NUM_PARALLEL` by hand |
| `is missing ... run ollama pull` | the model is not on the host, pulling is off | `ollama pull` or `HUB_PULL_MISSING=true` |
| `cannot pull ...` | a typo in the name or no network | fix the name in `hub.config.json` |
| `/readyz` 503 | Ollama does not answer or models are being pulled | `missing` and `error` in the response |
| the client gets 401 | wrong key, or the hub was not restarted after `npm run key` | restart the hub, check the key |
| the client gets 403 | the model is not in the service's `models` | add it and restart |
| the client gets 503 | the queue is full or no slot for a long time | look at `/metrics`: who holds the slots; raise `HUB_SLOTS_PER_HOST` if memory allows |
| the first answer is slow, the next are fast | the model is loading into memory (`load_duration` in Ollama's response) | pin the model in `pinned` |
| answers got slower with several services | the models do not fit together and unload each other | fewer distinct models, a shared alias |
| `EADDRINUSE` | port 11500 is taken, for example by a second hub | stop the other process or change `HUB_PORT` |

## Security

- **Keys.** Each service has its own, 256 bits of randomness. `hub.config.json` has only sha256:
  a leaked config gives no access. A service keeps its key in its own `.env`, not in code and not in git.
- **Network.** The hub and Ollama listen only on `127.0.0.1`. From other machines the hub is
  reachable only by members of your Tailscale network, the traffic is encrypted by WireGuard.
- **`.hub/`** is the node identity in Tailscale. Whoever gets this folder joins the network as
  `llm-hub`. The folder is created with mode `700` and must not get into git (it is in `.gitignore`).
- **Models.** Pulling, deleting and creating models through the hub is not possible.
- **Logs.** Request and response texts are not logged until `HUB_LOG_BODIES` turns them on.
  The `logs/` folder is in `.gitignore`.
- **Limits.** The hub does not limit request rate or tokens beyond `maxConcurrent` and the queue.
  A service with a key can load the hub within its slots.

## Limitations

- **State in memory.** The queue and accounting live in the memory of one process. Two hubs in
  front of one Ollama do not know about each other, so there must be one hub.
- **Several Ollama hosts.** Hosts in `OLLAMA_HOSTS` must be identical: models and digests.
  Service requests (`/api/tags`, `/api/show`) go to the first host that answers.
- **Retries.** The hub does not retry a request if a host fails mid-response. The client gets 502
  or a dropped connection and decides itself.
- **Accounting.** Resets on restart. There is no long history; that needs an external log collector.
- **OpenAI compatibility is limited to Ollama's.** The hub passes `/v1` to Ollama, so what Ollama
  supports is supported: chat, completions, embeddings, tools, `response_format`. No Responses API,
  images or audio.
- **Ollama only.** No cloud providers (DeepSeek, OpenAI) behind the hub yet. The `/v1` format is
  ready for them; what is missing is picking a provider by model name and provider keys in the hub's `.env`.

## Development

```sh
npm install        # typescript and node types
npm test           # node --test, no real Ollama needed
npm run typecheck  # tsc --noEmit
npm run dev        # restart on change
```

The server tests start a fake Ollama on a random port and send real HTTP requests through the
hub: keys, model filtering, `keep_alive` and `num_ctx` substitution, streaming, queue overflow,
client cancellation with the slot freed, accounting, `/v1` with OpenAI-format errors and the
token service chunk cut out.

### Structure

```
index.ts               start in order: Ollama, hub, tunnel, models; stop everything together
src/config.ts          environment variables and hub.config.json, value validation
src/auth.ts            keys: creation, sha256, finding the service by header
src/models.ts          model routes, names, aliases, access, keep_alive, context and load parameters
src/scheduler.ts       per-model host slots and the shared priority queue
src/server.ts          routes, stream proxying, cancellation, accounting, /readyz
src/usage.ts           token counters from the stream without buffering the response (both formats)
src/openai.ts          OpenAI format: errors, model list, token chunk filter
src/docs.ts            /docs (Scalar) and /swagger pages, openapi.json with the hub's models
src/metrics.ts         per-service accounting
src/log.ts             request log: stdout, day file, request and response bodies, old day cleanup
src/provision.ts       required models, pulling, warm-up, host readiness
src/localOllama.ts     starting its own Ollama if there is none on this machine
src/tunnel.ts          rootless tailscaled and tailscale serve
src/childProcess.ts    child processes restarted after a crash
scripts/createKey.ts   a service key and its hash written to hub.config.json
deploy/                autostart on a Mac (launchd)
hub.config.example.json  models and the service-1 and service-2 service templates
.env.example           all variables with explanations
openapi.json           OpenAPI 3.1 specification, /docs and /swagger are built from it
```

## License

[ISC](LICENSE)
