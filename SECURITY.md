# Security

## Reporting a vulnerability

Please do not open a public issue for a vulnerability. Report it privately through
[GitHub security advisories](https://github.com/eburlak/llm-hub/security/advisories/new) with the
steps to reproduce and the affected version or commit. You will get an answer within a week.

## What is in scope

- bypassing the service key check or reaching a model the key is not allowed to use;
- reaching closed Ollama endpoints (`/api/pull`, `/api/delete`, `/api/ps` and others) through the hub;
- leaking keys, the Tailscale node state (`.hub/`) or request bodies;
- the documentation pages (`/docs`, `/swagger`) loading scripts other than the pinned ones.

## Design notes

- Keys are 256 random bits; `hub.config.json` stores only their sha256.
- The hub and its Ollama listen on `127.0.0.1` only; other machines come through Tailscale.
- The hub does not limit request rate or tokens beyond per-key concurrency and the queue.
