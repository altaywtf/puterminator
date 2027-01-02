# AGENTS.md

Write `puterminator` in lowercase. See [architecture](docs/architecture.md) for billing and runs.

## Skills

- Effect code: read `node_modules/effect/AGENTS.md` first, then `node_modules/effect/src`.
- For named states (resume, stop, retry, inspect), use XState `setupEffect` with declared `createEffectLogic` actors for side effects. Otherwise use plain Effect. First read `node_modules/xstate` and `node_modules/@xstate/effect`; check their peers and Alchemy's on Effect upgrades.
- Proving behaviour in the browser: [`verify-puterminator`](.agents/skills/verify-puterminator/SKILL.md) drives an isolated `dev:fake` instance and captures proof.
- Plan runs (apply, stop, retry, undo): [`verify-plan-runs`](.agents/skills/verify-plan-runs/SKILL.md) model-checks them with TLA+.

## Lifecycle

```bash
pnpm dev:fake                    # portless in a linked worktree: https://<branch-leaf>.puterminator.localhost:1355
pnpm lab                         # every card in every fixture state on :5174/src/client/lab/
pnpm verify                      # typecheck, format, lint, knip, tests, OpenCode proof, build
pnpm check --fix                 # format and lint; the commit hook does this for staged files
```

[Bootstrap](README.md#run-locally) first. `PORTLESS=0 pnpm dev:fake` defaults to :1337. [Real APIs](CONTRIBUTING.md#use-real-apis) need secrets. `alchemy dev` skips typechecking; run `pnpm verify`. Stop only servers you started, by PID.

## Proof map

| Change | Proof |
| --- | --- |
| Docs, copy, lint config | `pnpm verify` |
| Scoring rules, credits, plan validation, apply and undo | Vitest at the owner's boundary: [`audit.test.ts`](src/server/library/audit.test.ts), [`credits.test.ts`](src/server/inference/credits.test.ts), [`conversation.test.ts`](src/server/chat/conversation.test.ts) against the fakes in [`src/server/testing`](src/server/testing) |
| Tools, turns, routes | [`conversation.test.ts`](src/server/chat/conversation.test.ts), [`routes.test.ts`](src/server/http/routes.test.ts) |
| Cards and visuals | `pnpm lab`, plus [`verify-puterminator`](.agents/skills/verify-puterminator/SKILL.md) at 375px wide for anything a phone shows |
| User journeys: turns, plans, links, sign-in | [`verify-puterminator`](.agents/skills/verify-puterminator/SKILL.md) |
| Plan run engine | [`verify-plan-runs`](.agents/skills/verify-plan-runs/SKILL.md), plus Vitest |
| Startup, SDK, provider, chat and billing | `pnpm verify`, [authenticated browser journey](.agents/skills/verify-puterminator/SKILL.md#chat-integration) and [billing model](.agents/skills/verify-billing/SKILL.md) |
| Deployed behaviour | Separate CI asset health from authenticated live chat. Critical integration work stays open until the deployed journey passes. On failure inspect evidence before another paid turn. |

For root Vitest suites, iterate with `pnpm test --since-last-run`, then run `pnpm verify`. Test only gaps in coverage. Revert the fix to prove the test fails.

## Hazards

- The frozen Durable Object, alarm, and SQLite names tested in [`store.test.ts`](src/server/store.test.ts) and [`routes.test.ts`](src/server/http/routes.test.ts) hold live users' data and pending alarms; renaming them strands both.
- Before another request, settle the previous grant or record a service-paid exception after the [receipt deadline](src/server/inference/router.ts). Check the account’s monthly cap before each request.
- A plan snapshot never resumes a run: a run cut off by eviction settles as interrupted on the next activation, and plans saved before the machine load from `record.status`.
- History is append-only; editing a stored message breaks thinking signatures and the prompt cache.
- The model only proposes library changes: trash, rename, move, restore and subtitle uploads start from browser frames (`apply`, `retry`, `undo`) or from the alarm of a rule the person approved, once per due time, and are never retried automatically. The one write a tool makes is asking put.io for download links.
- A deploy deletes any live secret that [`config.ts`](src/server/config.ts) doesn't read through `Config`.
- Losing or replacing `TOKEN_ENCRYPTION_KEY` locks every signed-in user out of their Durable Object: back it up before the first deploy that uses it. A release without [`token-cipher.ts`](src/server/token-cipher.ts) signs out each user whose token is encrypted, so fix forward past it.
- Roll back by redeploying an earlier commit; `wrangler rollback` fails on this script.

## Needs the user

- Writes against any real put.io library, including Altay's own. `pnpm dev:fake` needs no approval.
- Secrets, the put.io OAuth app's settings, the domain and Cloudflare tokens.
- Show UI changes locally. Ship only after Altay signs off.

Pushing to `main` [deploys to production](CONTRIBUTING.md#deploy).
