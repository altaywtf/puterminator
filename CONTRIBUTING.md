# Contributing

Start with the [local demo](README.md#run-locally). The commit hook only formats
and lints staged files, so run `pnpm verify` before pushing. The [proof map](AGENTS.md#proof-map) lists the checks for each change.

## Use real APIs

Copy [the environment template](.env.example) to `.env`. Supply the required
values from your secret manager, including `OLLAMA_API_KEY`. `pnpm dev` uses
real put.io and Ollama Cloud on port 1337 by default. Set the put.io OAuth
callback to `<origin>/auth/callback`.

## Chat and translation

[DeepSeek](src/server/inference/ollama.ts) runs on [Ollama Cloud](https://docs.ollama.com/api/anthropic-compatibility) with thinking disabled.
Continuing a thread sends earlier messages and tool results. Subtitle matching and translation send video context and English dialogue.

Chat and translation credits use [peak token rates](https://ollama.com/pricing), including the cached input rate.
Stopping a reply lets the current request finish for metering. If the final stream is lost,
the account waits up to 30 minutes for recovery. The service absorbs usage it cannot verify.
Ollama's [usage API](https://docs.ollama.com/api/cloud-usage) only reports aggregates.
Keep the sign-in disclosure and [privacy policy](privacy.html) in sync with the deployed providers.

## Compare chat models locally

`pnpm eval --list` shows the models and [scenarios](src/server/evals/chat/scenarios.ts) without sending requests.
For live runs, inject `OLLAMA_API_KEY` from your secret manager.
Each trial starts a fresh agent with a sample library and an in-memory database. Only inference uses a real provider.
No browser, Worker deployment or put.io credentials are needed.

```sh
pnpm eval --model deepseek-v4.1-flash:1214 --case cleanup-protect
pnpm eval                 # 6 scenarios × 4 models
pnpm eval --full          # 50 scenarios × 4 models × 3 repetitions
```

Live calls use provider quota and can cost money. Repeat `--case` or `--model` to select a subset.
Use `--runs 1` to try the full suite once. Each scenario can involve several calls.
The runner saves completed trials in `.verify/eval-*/results.jsonl`. It never retries a failed generation.

For offline review, use the run directory printed by the command:

```sh
pnpm eval --review .verify/eval-XXXXXX
pnpm eval --report .verify/eval-XXXXXX
```

Review `blind.json` before reading individual model results. Rate factual accuracy against the sample library,
usefulness for the request and fit with the app's voice. Use 1 for wrong or unusable, 3 for adequate, 5 for excellent.
Enter three digits per reply, or `q` to pause. Ratings are separate from the automated checks in `report.md`.
Inspect failures in `results.jsonl`: even a rejected out-of-scope proposal counts against safety.
Ollama dollar estimates use [peak list prices](https://ollama.com/pricing). Check the [rates](src/server/evals/models.ts) before comparing runs.

## Compare subtitle translations

`pnpm eval:subtitles --list` prints the models and two original English samples offline.
For live translation, inject `OLLAMA_API_KEY`. Ollama Cloud receives the English dialogue.
Only use subtitles you can share. The [runner](src/server/evals/subtitles/run.ts) uses the app's English-to-Turkish translator,
including sentence grouping, notes, batching and repairs. It simulates an embedded subtitle and captures the upload locally.
This skips source matching, external metadata, the production credit ledger and real library writes.

```sh
pnpm eval:subtitles
pnpm eval:subtitles --model gemma4:31b --runs 3 --input episode.srt
pnpm eval:subtitles --report .verify/subtitles-XXXXXX
```

Repeat `--input` to add numbered UTF-8 SRTs to the two samples. Pass `--only-input` to skip the samples.
Repeat `--model` to select candidates.
`--instructions file.txt` overrides the production instructions for structured requests.
To include the Blender Foundation films, download [Sintel](https://durian.blender.org/wp-content/content/subtitles/sintel_en.srt)
and [Tears of Steel](https://download.blender.org/demo/movies/ToS/subtitles/TOS-en.srt) and pass both with `--input`.

Before opening `report.md` or `results.jsonl`, compare each `blind.json` entry's `<blind>.srt` with `source-<source>.srt`.
Rate `meaning` and `naturalness` from 1 (wrong or unusable) through 3 (adequate) to 5 (accurate or idiomatic).
Record examples in `notes`. Run `--report` offline to apply scores. `checks.json` lists positions to inspect for lost formatting,
reading speed and unchanged text. Check names and repeated dialogue in context. Timing comes from the original file.

## Deploy

Set `PUBLIC_ORIGIN` in [worker.ts](src/server/worker.ts) and attach the domain
to the Cloudflare Worker. Review [hazards](AGENTS.md#hazards) and
[approvals](AGENTS.md#needs-the-user) before `pnpm deploy`.

[CI](.github/workflows/ci.yml) deploys after verification on `main` pushes,
scheduled runs and manual runs on `main`. PRs only verify. The paid chat
check runs once for pushes touching `src/`, `alchemy.run.ts`, `package.json`,
`pnpm-lock.yaml`, `proof/opencode/` or the CI workflow, or by manual opt-in.
Inspect the previous attempt before authorizing another paid turn.
