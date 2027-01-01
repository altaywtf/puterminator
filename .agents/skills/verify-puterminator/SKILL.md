---
name: verify-puterminator
description: Verify puterminator chat locally and after deployment. Use for changes to Worker startup, OAuth, SDK, Ollama, billing, tool continuation, plans, rules, library audit, sign-in, or downloads.
---

# Verify puterminator

## Chat integration

Run `.agents/skills/verify-puterminator/verify.ts chat` from a clean checkout with dependencies installed and Chrome available. It owns launch and cleanup. It first checks status and cache headers for `index.html`, a hashed asset, a missing asset, a deep link and an API route. [The driver](../../../proof/opencode/chat.mjs) uses the locked Playwright version and records a unique `.verify/pt-check-*/chat.json`. Require `passed:true`, two distinct usage increases and zero fake library writes. For a negative control, in a scratch checkout replace `query: probe` with `query: "wrong.txt"` in [the fake](../../../src/server/testing/dev-fake.ts). Expect `one exact search` to fail even though the reply is `0`.

Synced at `89c1a7e` for the chat path: [worker](../../../src/server/worker.ts), [agent](../../../src/server/agent.ts), [routes](../../../src/server/http/routes.ts), [conversation](../../../src/server/chat/conversation.ts), [runner](../../../src/server/inference/runner.ts), [SDK](../../../src/server/inference/sdk.ts), [router](../../../src/server/inference/router.ts), [store](../../../src/server/store.ts) and [browser](../../../src/client/main.ts). Review new callers and CI changes against this guide. Use `verify` in Update mode if available. The other UI recipes below are manual; this check does not certify those journeys.

- `pnpm verify` includes [independent cold startup](../../../src/server/worker.test.ts) and workerd restart checks. Removing `yield* Inference` from Worker startup must fail the cold-start test. The local browser uses real app wiring but substitutes OAuth, library and provider traffic. Send `late receipt` to exercise delayed provider evidence. See [billing verification](../verify-billing/SKILL.md) for concurrent returns.
- [CI](../../../.github/workflows/ci.yml) checks assets and `/api/me` separately. After a critical push, require the authenticated live step on the same SHA. It uses `PUTERMINATOR_SMOKE_SESSION` from the production environment. Never use a personal account. Keep the dedicated account free of rules, plans and unrelated chat. The live check uses existing OAuth state; it excludes the login form.
- The driver sends one marker, checks `search_files`, its matching empty result, the reply `0`, two credit increases, persisted history and an enabled next send. It leaves that draft unsent. Credit changes are indirect evidence of settlement; provider itemization and a second paid turn are outside scope. The live check requires the [default monthly cap](../../../src/shared/credits.ts) and less than 50 credits used. A turn can cross that threshold.
- On failure retain the CI step output. Treat a missing or expired session as blocked. Renew through the dedicated account's normal OAuth flow and pipe only the host session to `gh secret set PUTERMINATOR_SMOKE_SESSION --env production`. Never print a cookie, prompt history, library contents or a browser trace. Check the hold and provider record before authorizing another turn. Do not rerun paid work automatically.

`verify.ts` (beside this file, using the Node version in [.node-version](../../../.node-version)) runs one isolated instance per checkout and drives it headless with `@playwright/cli`. Every command below runs from the repository root.

```bash
V=.agents/skills/verify-puterminator/verify.ts
```

## Launch

```bash
$V up
```

- Starts `pnpm dev:fake`, which serves this checkout at its own [portless](https://portless.sh) URL, `https://<branch>.puterminator.localhost:1355`, so runs in other worktrees never meet. `.verify/current/run.json` records the run's `url` and `fakePort`.
- Moves `.alchemy/local/puterminator-Puterminator` (shared with `pnpm dev`) into the run folder and puts it back on `down`, so every run starts with no user, no history and no plans. The fake's library resets on every start.
- Ready means the log shows `-> <url>` (and the fake's localhost port) and `GET /api/me` answers `"configured":true`. `up` waits up to 180 s; on failure it stops what it started and restores the storage.
- portless refuses a second `dev:fake` in one checkout, so `up` fails while yours runs. Stop `pnpm dev` here first too: it shares that storage.

## Doctor

```bash
$V doctor
```

Run it first whenever anything looks off. It exits non-zero unless the process is alive, the Worker answers `/api/me`, and the fake answers.

## Drive

`$V pw <command>` is `playwright-cli` bound to this run's browser session, with its working directory in the run's evidence folder, and exits non-zero when the command fails. Target elements with Playwright locators, by role and accessible name:

```bash
U=$(node -p "require('./.verify/current/run.json').url")
$V pw open "$U/"
$V pw click "getByRole('link', { name: 'continue with put.io' })"
$V pw run-code "async page => { await page.getByRole('heading', { name: /^hi altay/ }).waitFor({ timeout: 30000 }); }"
$V pw run-code "async page => { await page.locator('[role=tree]').first().waitFor({ state: 'attached', timeout: 30000 }); }"
$V pw snapshot
```

- Sign-in goes through the fake OAuth with no form: the click lands back on `/` signed in as `altay` (user id 4242). The library tree attaches once the sign-in scan lands; tools answer from that snapshot, so wait for it before asking for anything.
- Wait with `run-code` and `locator.waitFor`. Replies stream word by word. Card action buttons (`apply`, `undo`, `retry`) stay disabled via `held(ctx)` in [`actions.ts`](../../../src/client/components/actions.ts) while a reply streams or a run is `applying`/`undoing`: wait for `getByRole('button', { name: 'stop reply' })` to be `{ state: 'detached' }` before clicking them.
- `$V pw snapshot` prints the accessibility tree with refs. `$V pw find "<text or regexp>"` searches it.
- [`dev-fake.ts`](../../../src/server/testing/dev-fake.ts) seeds `Movies`, `Series`, `Downloads` (six `RIPGROVE` release folders), and loose root junk, and picks the model's reply from keywords in `plan()` (non-keyword messages stream ~10 s for stop tests; writes to filenames containing `locked` fail).
- A phone layout: `$V pw resize 375 812` before driving.

Stable handles in the UI:

| Handle | Locator |
| --- | --- |
| Composer | `getByRole('textbox', { name: 'message puterminator' })`, `getByRole('button', { name: 'send' })` |
| Stop a reply | `getByRole('button', { name: 'stop reply' })` |
| Turns | `getByRole('article', { name: 'you' })`, `getByRole('article', { name: 'puterminator' })` |
| Plan cards | `getByRole('region', { name })`: `plan` (`apply`, `discard`), `applying changes`, `undoing changes`, `receipt` (`undo`, `retry`, `check and retry`). Verify folder exclusions and mixed selection against writes. Distinguish `unconfirmed` from `not started`; replaying an old revision must add no write. |
| Rule card | `getByRole('region', { name: 'rule' })` (`run now & repeat`, `refresh preview`, `pause schedule`, `preview again`, `delete rule`). Check old receipts after deletion. |
| Audit card | `getByRole('region', { name: 'library score' })` (with `img` `/^library score \d+ out of 100/`), plus `getByRole('tree', { name: 'Your Files tree' })` |
| Other cards | `getByRole('region', { name })`: `files`, `folder`, `download links`, `feedback draft` |
| Credits | `getByRole('meter', { name: 'credits left this month' })` |
| Account menu | `getByRole('button', { name: 'account: altay' })` |

## Evidence

A proof has three parts, each saved under `.verify/<run>/evidence/`:

1. **The user's view**: `$V pw snapshot "<locator>" --filename=<name>.aria.yml` of the card, plus `$V pw screenshot --filename=<name>.png`. Capture the state before and after the action.
2. **The writes put.io received**: `$V writes` prints every library write the fake logged, in order. `$V log` prints every fake call, Anthropic requests included. Save the output into the evidence folder.
3. **What the Durable Object stored**: `$V db "<SQL>"` reads only the signed-in user's application SQLite. `up` also stashes the separate `Inference` store. Tables are in [`store.ts`](../../../src/server/store.ts). For example: `$V db "SELECT json_extract(json, '\$.record.status') AS status FROM plans"`.

Drive the feature through its UI: the composer, the suggestion buttons, the card buttons.

## Cleanup

```bash
$V down
```

Closes the browser, stops every process `up` started, puts the stashed storage back, and drops `.verify/current`. A run that stopped any other way stays `current`; run `down` before the next `up`. The run folder stays, with `server.log` and `evidence/`; delete old runs by hand.
