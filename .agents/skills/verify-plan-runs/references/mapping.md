# Plan and rule run verification mapping

## Model-to-code mapping

| Model | Code |
| --- | --- |
| `Deliver`, `Issue` | `DUE` in [`rule-machine.ts`](../../../../src/server/rules/rule-machine.ts), accepted only for `nextAt`, which it advances; `ruleDue` in `conversation.ts`, which arms the next due time after `DUE` commits and re-arms `nextAt` for any other delivery |
| `CheckLater`, `CheckNothing`, `CheckStop` | the `later`, `none` and `stop` outcomes of `checkDue` |
| `Mark`, `Launch`, `Fizzle`, `Started` | `STARTING`, then `storePlan` and `applyAll` in `checkDue`; a refused start (`discard`, `later`); the `started` outcome |
| `PlanEnds`, `Settle` | the rule plan settling (`persistPlan`, `settleRuleRun`: `RUN_SETTLED` while applying) |
| `Pause`, `Preview`, `Approve` | `PAUSE` (frame; `pauseRules` on sign-out or a rejected token, previewed rules included); `resumeRule` and `PREVIEWED`; `APPROVE` with the shown `preview.at`, armed before it commits, refused while the latest run is running (`ruleFrame`) |
| `Delete`, `UndoRun` | `DELETE`, refused while the latest run is running; an undo of a rule plan pausing the rule in `persistPlan` |
| `Evict` | `settleRuleAfterRestart` |
| `Apply`, `Retry`, `Undo` | `APPLY`, `RETRY`, `UNDO` in [`plan-machine.ts`](../../../../src/server/plans/plan-machine.ts); `startRun`, `apply`, `undo` and their `receive` cases (`apply`, `retry`, `undo`, `stopRun`) in [`conversation.ts`](../../../../src/server/chat/conversation.ts) |
| `InUndo` | `undoChanges` in [`changes.ts`](../../../../src/server/plans/changes.ts) |
| `PrecheckPass`, `PrecheckFail` | `runPlan`: `refused`, the opening `scanFolder(folder)` and its listing, `trashed`, `staleChanges`, `trashEnabled`, `finish(error)` |
| `StartStep`, `WriteOk`, `WriteRefused`, `WriteLost` | `runPlan` loop: `setStep(…, "running")` (a `STEP` the plan's actor acknowledges before the write), `applyChange`, `failStep`; `maybeApplied` and the 4xx-means-refused rule in [`putio.ts`](../../../../src/server/library/putio.ts) |
| `LoopDone`, `Finish` | the closing `rescan` of the run's folder, the restore rechecks against its listing, `finish(null)` (`FINISH`) |
| `Halt` | `STOP`, the runner's `onDone` and `onError` (stop, crash), and `INTERRUPTED` through `settleAfterRestart` (eviction) in `plan-machine.ts`; any `STEP` acknowledgement is a point where a stop lands |
| `FailUnfinished`, `FailUnfinishedMaybe`, `SetCur` | `failUnfinished`, `setStep` in `plan-machine.ts` |

`PrecheckPass` computes `skip`. In `runPlan`, `StartStep` marks an uncertain trash already absent or an uncertain rename already at its target as done without another write. Undo also skips a rename already at its original name. Check both lost-response outcomes in [conversation tests](../../../../src/server/chat/conversation.test.ts). [Stale-change tests](../../../../src/server/plans/changes.test.ts) cover folder companions and duplicate subtitle destinations under `PrecheckFail`.

`Preview` includes refreshing an existing preview. `Deliver` models accepted due times; early or stale delivery re-arms without starting work. `ruleDue` serializes delivery, and missed intervals collapse to the next due time. `CheckStop` includes changed paths or folder identities in `checkDue`. A final folder mismatch takes `PrecheckFail`. Expired authorization stops remaining writes. [Conversation tests](../../../../src/server/chat/conversation.test.ts) exercise these guards; the models abstract clock values, tokens, file identity and physical alarm persistence.

## Negative controls

After editing a model, break the matching action in a scratch copy and confirm the named invariant goes red:

| Break | Invariant that catches it |
| --- | --- |
| `FailUnfinishedMaybe(s, m) == m` (stop forgets a running write) | `UndoSeesEveryWrite` |
| `Retry` drops the receipt status or revision guard | `CurrentReceiptOnly` |
| `Retry` re-queues failed steps with `maybe` cleared | `UndoSeesEveryWrite` |
| `InUndo(st, mb) == st = "done"` | `UndoLeavesNothing` |
| `PrecheckPass` skips without checking `lib[i] = Target` | `UndoLeavesNothing` |
| `WriteLost` sets the step back to `"queued"` | `NoSilentWrite` |
| `FailUnfinished` leaves `"running"` steps alone | `NoOrphanRunning` |
| `Deliver` drops `d = nextDue` | `OneRunPerDue` |
| `Evict` sends a cut-off `checking` rule back to `waiting` whatever its `phase` | `NoRunWithoutApproval` |
| `Settle` ignores `failed` | `NoRunWithoutApproval` |
| `Approve` drops `plan # "running"` | `NoRunWithoutApproval` |
| `Approve` drops `shown = preview` (a stale frame approves the new preview) | `NoRunWithoutApproval` |
| `Init` starts the rule `waiting` with a due time issued | `NoRunWithoutApproval` |
| `Delete` leaves the rule `waiting` with its alarm | `NoRunWithoutApproval` |
