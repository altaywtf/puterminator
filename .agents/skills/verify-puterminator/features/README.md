# puterminator verification map

Recipes for proving each user-facing feature. [`SKILL.md`](../SKILL.md) owns `$V`, `$U`, launch, driving and evidence.

## Baseline

Start from [`SKILL.md#drive`](../SKILL.md#drive) (`$V up`, `$V doctor`, signed in, library tree attached, using the composer handles there). The fake library seed in [`dev-fake.ts`](../../../../src/server/testing/dev-fake.ts) holds Movies, Series, Downloads with six RIPGROVE release folders, and loose junk at the root.

## Reporting

- Record the feature ID and entry point beside each artifact.
- Report an entry point you could not reach with the command tried and the unmet precondition. Each entry point needs its own proof.

## Feature entry contract

Each feature file has an H1, one paragraph on the user-visible behaviour, then four H2s in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with verify.ts`, `Gotchas`. The driving section starts with `Preconditions:`, then pairs each user action with its exact command and observable result.

## Features

- [Plans](./plans.md): propose, untick, apply, undo, discard and retry library changes.
- [Standing rules](./rules.md): propose, approve, run, undo, pause and preview again a scheduled cleanup rule.
- [Library audit](./audit.md): scan the library and show the score card and tree.
- [Download links](./download-links.md): ask put.io for links and show them in a card.
- [Chat turns](./chat.md): send, stream, stop a reply, start a new thread.
- [Account](./account.md): sign in, sign out, forget me.
