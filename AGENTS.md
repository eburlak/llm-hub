# llm-hub

A shared gateway in front of Ollama for every service that needs language models. The full
description for people is `README.md`, the interactive API documentation is `/docs` of a running
hub. This file covers what the hub is, why, how it works and what to know to change the code
without breaking the non-obvious parts.

## What and why

Several services (a bot, a RAG, anything with an OpenAI SDK) share one Ollama on one machine with
one GPU. Directly, this breaks:

| Problem without the hub | What the hub does |
|---|---|
| Whoever reaches the Ollama port can use it | a key per service, the config keeps only its sha256 |
| One first-come Ollama queue: RAG indexing gets ahead of a live chat | its own queue: `interactive` before `background`, a fair share between services |
| One service can take all the slots | a limit of concurrent requests per key (`maxConcurrent`) |
| Clients set `keep_alive`, `num_ctx`, `num_thread` themselves and unload or reload models for each other | only the hub sets these |
| Nobody knows who used how much | per-service accounting: requests, waiting, time, tokens |
| Every client has its own format | the native Ollama API (`/api`) and the OpenAI-compatible one (`/v1`) on one port |

The hub is self-contained and portable: `npm start` starts Ollama if it is not running, pulls the
required models, loads the pinned ones into memory and opens network access through Tailscale
without root. Moving to another machine means copying the folder and `.env`.

## Stack and running

- Node 22.18+, TypeScript without a build step: Node strips the types, `npm start` runs `index.ts`.
- No runtime dependencies. Dev dependencies: `typescript`, `@types/node`.
- Ollama and Tailscale are external Go programs; the hub only starts and manages them.

```sh
npm run typecheck   # tsc --noEmit, must be clean
npm test            # node --test, a fake Ollama on a random port, no real one needed
npm start           # node --env-file-if-exists=.env index.ts
```

Every change is checked with `npm run typecheck` and `npm test`. Behavior next to a real Ollama
is checked with a separate hub and a separate Ollama on free ports (11436 and up,
`HUB_TUNNEL=none`, `HUB_PULL_MISSING=false`), not on the owner's 11434 and 11500.

## How a model request works

1. `src/server.ts` checks the key (`src/auth.ts`) and finds the service.
2. Reads the body, no more than `HUB_MAX_BODY_BYTES`.
3. `prepareModelRequest` (`src/models.ts`):
   - resolves the alias (`chat` → `gemma4:latest`) and checks access;
   - sets its own `keep_alive`: `-1` for pinned models, otherwise `HUB_KEEP_ALIVE`;
   - for `/api` removes model load parameters from `options` and puts the hub context into `num_ctx`;
   - for a `/v1` stream turns on `stream_options.include_usage` to count tokens.
4. `src/scheduler.ts` hands out a slot: each model on each host has `HUB_SLOTS_PER_HOST` slots.
   Order: `interactive` before `background`, within a class the service with fewer active
   requests, on a tie whoever has waited longer. A service never takes more than `maxConcurrent` slots.
5. The request goes to Ollama, the response is streamed to the client in chunks without
   buffering, respecting backpressure. The client closed the connection - the Ollama request is
   aborted, the slot is freed.
6. `src/usage.ts` picks token counters out of the stream as it goes (a 64-character window at
   chunk boundaries), `src/openai.ts` cuts the token service chunk out of a `/v1` stream if the
   client did not ask for it. `src/metrics.ts` accumulates accounting, `src/log.ts` writes one
   JSON line per request to stdout and to `logs/<date>.jsonl` with `requestId` (also in the
   `X-Hub-Request-Id` header), and for services in `HUB_LOG_BODIES` the request body and the
   response to `logs/bodies/<date>/`.

Service requests (`/api/tags`, `/api/show`, `/api/version`, `/v1/models`) bypass the queue.
`/healthz`, `/readyz`, `/docs`, `/swagger`, `/openapi.json` are open without a key.

## Start (`index.ts`)

1. `loadConfig` (`src/config.ts`): environment variables and `hub.config.json` (models and services).
2. For local hosts in `OLLAMA_HOSTS` - `ensureLocalOllama` (`src/localOllama.ts`): if Ollama
   already answers (Ollama.app), takes it as is and warns that it cannot configure it; otherwise
   starts `ollama serve` with its own `OLLAMA_NUM_PARALLEL`, `OLLAMA_KV_CACHE_TYPE`,
   `OLLAMA_FLASH_ATTENTION`, `OLLAMA_CONTEXT_LENGTH` and restarts it after a crash
   (`src/childProcess.ts`).
3. The HTTP server.
4. The tunnel (`src/tunnel.ts`): `tailscaled --tun=userspace-networking` in `.hub/tailscale`,
   `tailscale up`, `tailscale serve --tcp`. Network clients call `http://llm-hub:11500`.
   No Tailscale - a warning, the hub works locally.
5. `pullMissingModels` (`src/provision.ts`) pulls the required models: pinned, alias targets,
   explicitly allowed to keys.
6. `warmUpModels` loads the pinned models with the same context requests will get.

## Files

```
index.ts               start in order and stop everything together
src/config.ts          environment variables and hub.config.json, value validation
src/auth.ts            keys: creation, sha256, finding the service by header
src/models.ts          model routes, names, aliases, access, keep_alive, context and load parameters
src/scheduler.ts       per-model slots and the shared priority queue
src/server.ts          routes, stream proxying, cancellation, accounting, /readyz, handler tables
src/usage.ts           token counters from the stream without buffering (both formats)
src/openai.ts          OpenAI format: errors, model list, token chunk filter
src/docs.ts            /docs (Scalar) and /swagger pages, openapi.json with the hub's models
src/metrics.ts         per-service accounting
src/log.ts             request log: stdout, day file, request and response bodies, old day cleanup
src/provision.ts       required models, pulling, warm-up, host readiness
src/localOllama.ts     starting its own Ollama and its variables
src/tunnel.ts          rootless tailscaled and tailscale serve
src/childProcess.ts    child processes with restart
src/errors.ts          HubError(status, message, retryAfterSeconds)
scripts/createKey.ts   npm run key -- <service>: a key and its hash in hub.config.json
openapi.json           API specification, /docs and /swagger are built from it
deploy/                launchd agent for a Mac
test/                  a file per module, server.test.ts goes through HTTP with a fake Ollama
```

## Rules that are easy to break

- **Model context and load parameters belong to the hub.** Ollama reloads the model on any
  different `num_ctx`, `num_thread`, `num_gpu`, `num_batch`, `use_mmap` (measured: 0.8 s on
  llama3.2, seconds on gemma4, on every change). So `getModelOptions` removes them from the
  request and sets one `num_ctx` per model: `models.context[model]` or `OLLAMA_CONTEXT_LENGTH`.
  If the hub has no context, `num_ctx` is just removed so that `/api` and `/v1` get the same
  Ollama context. Warm-up (`warmUpModels`) must load the model with the same `num_ctx`.
- **`/v1` does not accept `options`.** The context there is always `OLLAMA_CONTEXT_LENGTH`. A
  model-specific `context` for a model also used through `/v1` causes reloads - the hub warns
  about it at start.
- **Aliases are rejected for embeddings** (`/api/embed`, `/v1/embeddings`) with 400. Changing
  the model behind an alias would silently break clients' stored vectors.
- **Slots are counted per model**, like `OLLAMA_NUM_PARALLEL` in Ollama itself. Otherwise
  embeddings wait for chat. `HUB_SLOTS_PER_HOST` must match `OLLAMA_NUM_PARALLEL`.
- **The error format depends on the path**: `/v1/...` - `{error:{message,type,code}}`, otherwise
  `{error:"..."}`. Client SDKs parse only their own format.
- **The token counter in a `/v1` stream** is sent by Ollama only with `include_usage`. The hub
  always turns it on and cuts the `choices: []` chunk if the client did not ask. The filter must
  work on chunks split in the middle of an event.
- **A route without a description in `openapi.json` fails a test** (`documentation` in
  `server.test.ts`). A new route means an entry in the `server.ts` handler table and in `openapi.json`.
- **Documentation page scripts** are loaded from jsDelivr with a pinned version and an SRI hash.
  Changed the version - recompute the hash. Scalar's cloud features and telemetry are off: the
  page must not send the specification anywhere.
- **Keys.** `hub.config.json` has only sha256. Only `npm run key` prints a key, and only once. A
  new key takes effect after a hub restart.
- **The hub neither stops nor configures Ollama.app.** It stops its own Ollama together with itself.

## Verified Ollama facts (0.40)

Measured; the code relies on them:

- a new `num_ctx` or `num_thread` in a request reloads the model;
- `/v1` ignores `options.num_ctx` and understands `keep_alive`, including `-1`;
- `OLLAMA_NUM_PARALLEL` applies to each model separately;
- `OLLAMA_KV_CACHE_TYPE=q8_0` saves memory without losing speed (llama3.2 with a 32768 context:
  5.9 → 4.2 GB), works only with flash attention;
- gemma4 context is cheap: 2 slots of 32768 with q8_0 - 5.3 GB, of 8192 - 4.9 GB;
- an embedding model does not support `/api/generate`, it is loaded through `/api/embed` with an empty `input`;
- thinking models (gemma4, qwen3) spend `max_tokens` on reasoning: with a small limit the answer is empty.

## Example clients

The README and `hub.config.example.json` use two services:

| Service | How it connects | Client variables |
|---|---|---|
| `bot` - a bot | native API, `fetch`, priority via `AsyncLocalStorage` | `BOT_OLLAMA_URL`, `BOT_OLLAMA_KEY`, `BOT_OLLAMA_MODEL=chat` |
| `rag` - a RAG | ollama-js with `Authorization` and `X-Priority` headers | `OLLAMA_HOSTS`, `LLM_HUB_KEY`, `GENERATION_MODEL=chat`, `EMBEDDING_MODEL=bge-m3` |

The bot picks `num_ctx` 16384 or 32768 by prompt length, so the hub's `OLLAMA_CONTEXT_LENGTH` is
at least 32768. A request with a context larger than the hub's goes to the log with the
`contextRequested` field.

## Do not

- Do not read or change `.env` and `hub.config.json` - the owner edits them. The config example is
  `hub.config.example.json`, the variables are in `.env.example`.
- Do not run `npm run key` - it prints a real key and changes the config.
- Do not touch `.hub/` - it holds the Tailscale node identity.
- Do not stop other processes by name (`pkill node`): only your own, by PID.
- After live checks, unload the models you loaded from the owner's Ollama (`keep_alive: 0`).
- Do not add runtime dependencies without an explicit request.
