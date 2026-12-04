---
name: verify-puterminator
description: Drive puterminator's browser UI against the local put.io and Anthropic fakes and capture proof. Use to prove a change to chat turns, tool cards, plans (apply, undo, retry), standing rules, library audit, sign-in, or download links the way a user sees it. Model-checking plan and rule lifecycles belongs in verify-plan-runs; card visuals belong in pnpm lab.
---

# Verify puterminator

`verify.ts` (beside this file, Node 26) runs one isolated instance per checkout and drives it headless with `@playwright/cli`. Every command below runs from the repository root.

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
| Plan cards | `getByRole('region', { name })`: `plan` (`apply`, `discard`), `applying changes`, `undoing changes`, `receipt` (`undo`, `retry`) |
| Rule card | `getByRole('region', { name: 'rule' })` (`approve`, `pause`, `preview again`) |
| Audit card | `getByRole('region', { name: 'library score' })` (with `img` `/^library score \d+ out of 100/`), plus `getByRole('tree', { name: 'Your Files tree' })` |
| Other cards | `getByRole('region', { name })`: `files`, `folder`, `download links`, `feedback draft` |
| Credits | `getByRole('meter', { name: 'credits left this month' })` |
| Account menu | `getByRole('button', { name: 'account: altay' })` |

## Evidence

A proof has three parts, each saved under `.verify/<run>/evidence/`:

1. **The user's view**: `$V pw snapshot "<locator>" --filename=<name>.aria.yml` of the card, plus `$V pw screenshot --filename=<name>.png`. Capture the state before and after the action.
2. **The writes put.io received**: `$V writes` prints every library write the fake logged, in order. `$V log` prints every fake call, Anthropic requests included. Save the output into the evidence folder.
3. **What the Durable Object stored**: `$V db "<SQL>"` runs read-only SQL on the signed-in user's SQLite. Tables are in [`store.ts`](../../../src/server/store.ts). For example: `$V db "SELECT json_extract(json, '\$.record.status') AS status FROM plans"`.

Drive the feature through its UI: the composer, the suggestion buttons, the card buttons.

## Cleanup

```bash
$V down
```

Closes the browser, stops every process `up` started, puts the stashed storage back, and drops `.verify/current`. A run that stopped any other way stays `current`; run `down` before the next `up`. The run folder stays, with `server.log` and `evidence/`; delete old runs by hand.
