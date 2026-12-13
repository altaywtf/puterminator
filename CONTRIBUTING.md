# Contributing

Start with the [local demo](README.md#run-locally). Run `pnpm verify` before
pushing. The [proof map](AGENTS.md#proof-map) lists the checks for each change.

## Use real APIs

Copy [the environment template](.env.example) to `.env`, fill in the values,
and run `pnpm dev`. Set the put.io OAuth callback to `<origin>/auth/callback`.

## Deploy

Set your domain in [worker.ts](src/server/worker.ts) and attach it to the
Cloudflare Worker. Review the [deployment hazards](AGENTS.md#hazards) before
running `pnpm deploy`. A push to `main` also [deploys to production](.github/workflows/ci.yml).
