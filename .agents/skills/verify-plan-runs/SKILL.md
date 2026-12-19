---
name: verify-plan-runs
description: Model-check the plan run engine (apply, stop, retry, undo, eviction, standing-rule alarms) with TLA+. Use when a change touches how plan steps run, fail, stop, retry or undo in conversation.ts, when a rule's alarm starts a run (rule-machine.ts, ruleDue, checkDue), undoChanges or staleChanges in changes.ts, or maybeApplied and error mapping in putio.ts. Browser UI journeys belong in verify-puterminator.
---

# Verify plan runs

[`PlanRuns.tla`](PlanRuns.tla) models one plan's runs against put.io. TLC checks every order of user frames, write outcomes, stops and evictions. Its `Apply` is any start of a run, from an `apply` frame or from a rule's alarm.

[`RuleRuns.tla`](RuleRuns.tla) models one standing rule and the runs its alarm starts, with each run's plan reduced to running, then settled with or without a failed step. TLC checks every order of alarm deliveries, checks, pauses, previews, approvals (stale ones included), run outcomes, undos, deletes and evictions. [Scope](#scope) gives the bounds.

## The promises

| Invariant | Promise | Harm if broken |
| --- | --- | --- |
| `NoSilentWrite` | A step reaches put.io at most once per apply, retry or undo frame, or rule alarm, that queued it. | The library changes without a click: a lost write gets sent again. |
| `CurrentReceiptOnly` | Retry must match both the operation and the revision on the current receipt. | A stale click repeats work from a later run. |
| `UndoSeesEveryWrite` | After a run, every step whose write may have landed is `done` or failed with `maybeApplied`. | Undo skips a change put.io made, and the library keeps it. |
| `UndoLeavesNothing` | An undo whose steps all finished leaves every touched file as it was before the apply. | The user trusts "undone" while files stay moved, renamed or trashed. |
| `NoOrphanRunning` | With no run fiber, no step is still `running`. | A dead run blocks retry and undo, and its step's fate stays unknown. |
| `OneRunPerDue` (rule) | A rule starts at most one run per due time, however often its alarm is delivered. | A redelivered alarm trashes a second batch nobody approved. |
| `NoRunWithoutApproval` (rule) | After a pause, a safety stop, a failed run or a run cut off by eviction, the rule starts nothing until a fresh preview is approved. | A rule keeps trashing after something went wrong. |

## Does a change touch it?

Covered code, last confirmed against commit `b3892da`, is mapped in [`references/mapping.md`](references/mapping.md).

[`plan-machine.test.ts`](../../../src/server/plans/plan-machine.test.ts) checks the machine allows exactly the model's status transitions. Change it with the model.

See what changed since the sync commit:

```bash
git diff 89c1a7e -- src/server/chat/conversation.ts src/server/plans/plan-machine.ts src/server/rules/rule-machine.ts src/server/plans/changes.ts src/server/library/putio.ts src/server/agent.ts src/server/store.ts
```

The change touches the verification when a hunk lands in a function in [`references/mapping.md`](references/mapping.md).

Synced at `89c1a7e`. Check new callers and alarm wiring outside this list too. Pair the model with `pnpm test src/server/chat/conversation.test.ts` for authorization expiry, stale receipts, early alarms and replaced folders. See [browser verification](../verify-puterminator/SKILL.md) for the click through the receipt.

## Run it

```bash
.agents/skills/verify-plan-runs/check.sh
```

It needs Java 11 or newer and downloads TLC 1.7.4 once into `~/.cache/tla2tools`. A pass prints `Model checking completed. No error has been found.` under each `== <model>` line. Capture stdout and stderr to a unique file under `.verify/`. In scratch copies remove `receipt = status /\ revision = retries` from `Retry` (exit 12, `CurrentReceiptOnly`) and `shown = preview` from `Approve` (exit 13, `NoRunWithoutApproval`). Keep both traces.

### Undo selection

When [undoChanges](../../../src/server/plans/changes.ts) or `maybeApplied` changes, also run `bash .agents/skills/check-tla-ts.sh undo` from the root after `pnpm install --frozen-lockfile`.
The [runner](../check-tla-ts.sh) bundles the implementation with esbuild so Node resolves its imports. TLA-ts checks [nine pairs](undo.tla.ts) of video and subtitle move outcomes: done, lost response or rejected.
Require `undoCoversPossibleWrites` to fail when the scratch copy ignores uncertain writes, then pass on the original function.

This checks selection and video-first ordering. It allows independent outcomes, including pairs the runner may prevent.
Inspect both logs in the printed directory. Treat skipped exports or unsupported code as incomplete. Replay unexpected traces in [changes.test.ts](../../../src/server/plans/changes.test.ts).
Keep TLC for run interleavings. TLA-ts 0.0.22 crashes on `PlanRuns.tla` with `v0 is not defined`.

## Read a failure

TLC prints `Invariant <name> is violated` and the shortest trace from `Init`. Retell it as steps in the code's words, mapping each state's action name through [`references/mapping.md`](references/mapping.md). `step`, `ustep` are the apply and undo runs' step states, `maybe`/`umaybe` are `maybeApplied`, `lib` is whether put.io holds the changed (`"changed"`) or original (`"orig"`) file, and `fiber` is where the run's fiber waits.

- **Real bug**: every transition in the trace can happen in the code. Report it with the trace in plain steps, the invariant's promise and its harm. Leave the invariant and the product code as they are unless the user asks for a fix.
- **Modeling error**: a transition can't happen in the code (an action allows an order the code forbids). Fix the action so it matches the code, and say what you changed.

## Change the model with the code

When a change in [`references/mapping.md`](references/mapping.md) is intended, mirror it in the matching action, then run `check.sh`. Change an invariant only when the product promise itself changes, and tell the user which promise moved.

After editing the model, prove the check can still fail using the matching negative control in [`references/mapping.md#negative-controls`](references/mapping.md#negative-controls).

Move the sync commit in `Does a change touch it?` forward only after confirming the model matches the code at the new commit.

## Scope

- One plan, 3 steps, 2 of them trash, at most 2 retries; one rule, 4 due times, 3 previews. `RuleRuns` leaves out a receipt retry after the run settled (the code pauses an active rule when one fails, in `settleRuleRun`), and treats the stored alarm as always armed for `nextAt`: alarm storage commits apart from the rule, so a crash can only skip a due time, which `ruleDue` re-arms on the next delivery. Runs on two plans at once are left out: the `plans` region of [`activity-machine.ts`](../../../src/server/chat/activity-machine.ts) keeps them apart, and `RUN_ENDED` goes out only once the runner has exited and its plan is saved as settled.
- A 4xx from put.io means the write did not happen. A lost response or a stopped or evicted request may or may not have landed.
- Left out: translate steps (parallel uploads, subtitle ids saved after the upload), the video-then-subtitle ordering in `failedVideos`, folder creation inside a move, unticked changes, and the snapshot rescans themselves. A pass says nothing about those paths.
