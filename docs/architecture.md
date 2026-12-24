# Architecture

puterminator is a chat agent for one person's put.io library: a Cloudflare Worker routes each signed-in user to their own Durable Object, which runs the tool loop against put.io and streams the conversation to the browser.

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

- Assets answer first. Only `WORKER_ROUTES` in [`contract.ts`](../src/shared/contract.ts) reach the Worker first. The Worker also answers paths no file matches: 404 for `/assets/*`, the SPA for the rest.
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
    D->>P: tool reads (scan, download links)
    D->>D: tool results; snapshot reads from SQLite
    D-->>B: message frames, cards decode tool results
  end
  D-->>B: state {busy: false}
```

- Append [`MessageParam`](../src/shared/contract.ts) rows without editing past messages, so thinking signatures and the cached prompt prefix stay valid.
- Tools see only the snapshot of the folder last scanned. The snapshot records its root folder, and tools refuse to answer from a scan of another folder.
- A browser connecting to a snapshot older than 10 minutes, or of another folder, starts a background rescan. The model sees the scan's age in `<context>` and rescans itself past that.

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

- [`plan-machine.ts`](../src/server/plans/plan-machine.ts) owns these states and invokes the step runner; its snapshot is saved with the plan. [`activity-machine.ts`](../src/server/chat/activity-machine.ts) allows one run at a time, and none during a turn.
- A run applies the changes one at a time, in order (a move may also create folders and rename), then rescans. Each write is sent once: a lost response could mean put.io already applied it, so the step is marked "may have happened" and undo reverses it too.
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
  active --> paused: pause, a failed step, over the cap or share, drift, trash off, signed out
  paused --> previewed: preview again
```

- [`rule-machine.ts`](../src/server/rules/rule-machine.ts) owns these states; each run is an ordinary plan, so stop, retry, undo and the receipt work as above. Only a fresh preview, approved again, restarts a paused rule.
- One durable alarm per rule (`Alchemy.makeCallback` on the Durable Object's native alarm) wakes it at the due time. Delivery is at least once, so `DUE` for any time but the next due one is ignored.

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
