# Contributing

Start with the [local demo](README.md#run-locally). Run `pnpm verify` before
pushing. The [proof map](AGENTS.md#proof-map) lists the checks for each change.

## Use real APIs

Copy [the environment template](.env.example) to `.env`, fill in the values,
and run `pnpm dev`. Set the put.io OAuth callback to `<origin>/auth/callback`.

## Try DeepSeek chat

Set `MODEL=deepseek-v4.1-flash:1214` and inject `OLLAMA_API_KEY` from your secret manager.
Run `pnpm dev:fake` for the sample library or `pnpm dev` for your own account.
Both send chat history and tool results to [Ollama Cloud](https://docs.ollama.com/api/anthropic-compatibility).
Use a fresh thread when switching providers. Structured subtitle requests still use the existing OpenRouter route in real mode.

Chat credits use [peak token rates](https://ollama.com/pricing), including the cached input rate.
Stopping a reply lets the current request finish for metering. If the final stream is lost,
the reservation stays open. Ollama's [usage API](https://docs.ollama.com/api/cloud-usage) only reports aggregates.
Keep hosted chat on Claude until the sign-in notice and privacy policy cover Ollama.

## Deploy

Set your domain in [worker.ts](src/server/worker.ts) and attach it to the
Cloudflare Worker. Review the [deployment hazards](AGENTS.md#hazards) before
running `pnpm deploy`. A push to `main` also [deploys to production](.github/workflows/ci.yml).
