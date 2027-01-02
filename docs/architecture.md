# Architecture

A Cloudflare Worker routes each signed-in user to a Durable Object that runs tools against their put.io library and streams replies.

## Request flow

```mermaid
flowchart LR
  B[Browser] -- "/, /assets/*, /privacy" --> A[Static assets: dist/]
  B -- "/auth/*, /api/*" --> W[Worker: routes.ts]
  B -- "/agent WebSocket" --> W
  A -- "no file matches" --> W
  W -- "getByName(putio-uid)" --> D[Durable Object Puterminator: agent.ts + conversation.ts]
  W -- OAuth code exchange --> P[put.io API]
  D -- "@putdotio/sdk" --> P
  D -- "OpenCode ai.loop (runner.ts)" --> I[Per-user Inference object]
   I -- "chat and subtitle translation" --> O[DeepSeek on Ollama Cloud]
  D --- S[(SQLite in the Durable Object: store.ts)]
```

- [`WORKER_ROUTES`](../src/shared/contract.ts) go straight to the Worker. Elsewhere, assets answer first. Missing `/assets/*` return 404; other misses get the app shell.
- Every authenticated route checks the signed session cookie and its `session_gen` against the user's Durable Object, so sign-out ends every session at once.
- The browser and the Durable Object exchange `ClientEvent` and `ServerEvent` JSON frames ([`contract.ts`](../src/shared/contract.ts)). Both sides decode with Effect Schema and drop frames that fail.

## Credits

Each user gets `MONTHLY_CREDITS` a month ([`config.ts`](../src/server/config.ts)); 1 credit is 1 cent of model cost.

- [`router.ts`](../src/server/inference/router.ts) reserves one grant per account. Charge only [final usage](../src/server/inference/ollama.ts) matched to the grant, in its original month. Release unused or definitively rejected grants.
- [Recovery](../src/server/agent.ts) blocks further inference until the grant settles or the service absorbs it. After 30 minutes, check once more. If evidence is still missing, atomically replace the hold with `inference_absorbed:<grant>` and charge nothing. Older grants start their grace period on first observation. Never replay, estimate usage, charge a late receipt for an absorbed grant or clear a hold by hand.
- An operator-approved exception in `inference_review` retains the grant, sequence, month and generation across deletion. New turns use separate grants. A 499 or a missing receipt cannot establish the final charge.
- Use `INFERENCE_PAUSED=true` to stop imports and requests during recovery. Redeploy a revision that registers `inference-recovery` and can erase SDK history. Earlier revisions can strand alarms or leave data behind.
- [`credits.ts`](../src/server/inference/credits.ts) blocks an account at its cap until the next UTC month. Provider limits leave the account balance unchanged.

## A turn

```mermaid
sequenceDiagram
  participant B as Browser
  participant D as Durable Object
  participant C as Ollama Cloud via Inference
  participant P as put.io
  B->>D: send {text, folder}
  D->>D: append user message + <context>
  loop until end_turn, ask_user, or credits stop it
    D->>C: messages (append-only history)
    C-->>D: streamed text, tool_use
    D-->>B: partial frames
    D->>P: read library or request a download-link job
    D->>D: tool results; snapshot reads from SQLite
    D-->>B: message frames, cards decode tool results
  end
  D-->>B: state {busy: false}
```

- Append [`MessageParam`](../src/shared/contract.ts) rows without editing past messages, so thinking signatures and the cached prompt prefix stay valid.
- Snapshot tools check the last scan's root and reject another folder's data. Media info and download links use put.io directly.
- With a token and an idle agent, connecting starts a background scan if the snapshot is missing, over 10 minutes old or for another folder. The model sees its age in `<context>` and is instructed to rescan in those cases or on request.

## Plans

```mermaid
stateDiagram-v2
  [*] --> proposed: propose_changes
  proposed --> discarded: discard
  proposed --> applying: apply
  applying --> done: steps finish or stop
  done --> applying: retry failed steps
  done --> undoing: undo
  undoing --> undone: steps finish or stop
  undone --> undoing: retry failed steps
```

- [`plan-machine.ts`](../src/server/plans/plan-machine.ts) invokes the runner. Save its snapshot with the plan. [`activity-machine.ts`](../src/server/chat/activity-machine.ts) allows one run at a time. Turns can start during runs; runs can't start during turns.
- [The runner](../src/server/chat/conversation.ts) processes up to three translations in parallel, then other changes one by one in order, then attempts a rescan. A move can create folders and rename files.
- Send each write once. A lost response may mean put.io applied it. Undo includes steps marked "may have happened" when the file ID is known. [Undoing a translation](../src/server/plans/changes.ts) trashes the uploaded subtitle by its saved ID.
- Trash goes to put.io's trash. With trash off in the account, trash steps fail instead of deleting for good.

## Standing rules

```mermaid
stateDiagram-v2
  [*] --> previewed: propose_rule
  previewed --> active: approve
  state active {
    [*] --> waiting
    waiting --> checking: alarm at the due time
    checking --> waiting: nothing to do, or busy
    checking --> applying: matches within limits, plan applied
    applying --> waiting: run done
  }
  active --> paused: pause, failed step, interrupted run, undo, cap or share exceeded, drift, trash off, signed out
  paused --> previewed: preview again
```

- Each [rule](../src/server/rules/rule-machine.ts) runs a plan with the same stop, retry, undo and receipt. Restarting a paused rule requires a fresh preview and approval.
- Each rule has one durable `Alchemy.makeCallback` alarm on the Durable Object. Delivery is at least once; ignore `DUE` unless it matches the next due time.
- [Pause](../src/server/rules/rules.ts) above the approved cap or when matches exceed both 10 videos and half the videos in scope. Exclude protected folders.

## Durable Object storage

```mermaid
flowchart TB
  D[Puterminator, one per put.io user]
  D --- st[cf_agents_state: AgentState JSON]
  D --- se[secrets: encrypted put.io token, session_gen, snapshot_root]
  D --- us[usage: weighted tokens per month]
  D --- me[messages and archived_messages: chat history]
  D --- fi[files and file_mime: library snapshot and MIME types]
  D --- pl[plans: proposals, runs, undo runs, machine snapshots]
  D --- ru[rules: standing rule machine snapshots]
  D --- fb[feedback_sent: daily feedback rate-limit count]
```

[`token-cipher.ts`](../src/server/token-cipher.ts) encrypts the put.io token with `TOKEN_ENCRYPTION_KEY` and binds it to its Durable Object. Each object unlocks its token on start, encrypts one saved by an earlier release, and refuses to start if the token doesn't open. The Worker secret and the storage share one Cloudflare account, so an account admin can still decrypt.

[`store.ts`](../src/server/store.ts) owns the table definitions; [AGENTS.md](../AGENTS.md#hazards) lists the names that carry users' data across deploys.
