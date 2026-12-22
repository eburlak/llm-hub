# Contributing

Issues and pull requests are welcome.

## Setup

```sh
npm install        # TypeScript and Node types, the hub itself has no runtime dependencies
npm run typecheck  # must be clean
npm test           # node --test with a fake Ollama, no real Ollama needed
```

## Rules

- No runtime dependencies. TypeScript must stay erasable (`erasableSyntaxOnly`): Node runs it
  without a build step.
- A new route goes into the handler table in `src/server.ts` and into `openapi.json`; a route
  missing from the spec fails the `documentation` test.
- Check behavior next to a real Ollama with a separate hub and Ollama on free ports
  (`HUB_PORT=11436`, `OLLAMA_HOSTS=http://127.0.0.1:11437`, `HUB_TUNNEL=none`,
  `HUB_PULL_MISSING=false`).
- Read [AGENTS.md](AGENTS.md) before changing the request path: it lists the non-obvious rules
  (who owns `num_ctx`, per-model slots, the `/v1` usage chunk filter) and the Ollama behavior
  they rely on.
