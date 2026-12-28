---
name: verify-billing
description: Model-check puterminator inference holds, duplicate settlement, eviction and late Ollama usage. Use for billing, cancellation, provider dispatch, recovery callbacks or the SDK grant fence.
---

# Verify billing

Run `bash .agents/skills/verify-billing/check.sh` at the repository root after `pnpm install --frozen-lockfile`.
It writes the trace, state counts and Vitest output in the printed `.verify/billing.*` directory.

One accepted grant can dispatch once. Preserve missing evidence as a reservation until the 30-minute deadline.
`Absorb` represents a final unsuccessful check at or after that deadline. A late receipt cannot charge an absorbed grant.
Only a final receipt can increase usage, once. A broken fence can charge the same user twice.

1. [Broken.cfg](model/Broken.cfg) removes the local settlement guard. Require [Everystate](../everystate.sh) exit 12 for `SettleOnce`: two recoveries read the pending grant, then both charge.
2. A scratch copy allows `Absorb` before expiry. Require exit 12 for `KeepUnknown`.
3. Require exit 0 and an empty queue on the original with [Billing.cfg](model/Billing.cfg).
4. Require [router](../../../src/server/inference/router.test.ts), [stream metering](../../../src/server/inference/ollama.test.ts) and [credits](../../../src/server/inference/credits.test.ts) tests to pass. Replay counterexamples against those owners before calling a trace a product bug.

For the monthly cap, change `<` to `<=` in a scratch copy of [blockedBy](../../../src/server/inference/credits.ts). Require the credit tests to fail at equality.

## Mapping and limits

[Billing.tla](model/Billing.tla) starts after [reserve](../../../src/server/inference/router.ts) obtains a hold.

- `Claim`, `Dispatch`, `Identify` and `RecoverUnused` map to [SDK grant and receipt handling](../../../src/server/inference/sdk.ts). `Identify` supplies the generation ID. `FinalReceipt` represents validated [Ollama usage](../../../src/server/inference/ollama.ts) saved against the matching key. `RecoverUnused` covers pre-dispatch recovery only.
- `Read` uses the verified outcome from `reconcile`. `Settle` and `Absorb` consume the matching hold in [storage](../../../src/server/store.ts). Eviction drops volatile work.
- `alarms = 3` represents expiry. [Recovery](../../../src/server/agent.ts) can run on activation or before another request without three alarm deliveries. The deadline starts at reservation or, for legacy holds, the first failed observation. Final evidence at expiry wins. Check actual timing in the router tests.

One grant, one month, one unit of final cost, two competing readers. The real semaphore serializes readers; the model allows overlapping reads. It assumes a working SDK sequence fence, durable storage and correct receipt matching. It checks safety, with no promise that missing evidence eventually appears. Timing, deletion, rollover, multiple users, manual exceptions and network behavior need the concrete tests and [chat journey](../verify-puterminator/SKILL.md).

Synced at `293a7ac` for the linked product code, [chat and subtitle callers](../../../src/server/chat/conversation.ts) and [inference machine](../../../src/server/inference/inference-machine.ts). When these change, check that the model and guide still cover the billing path. Use `slopverify` in Update mode if available. Keep the bound and failing trace on a finding.
