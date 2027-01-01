import { Match } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { Change, Plan, Question, Run } from "../../shared/actions";
import { showKey } from "../../shared/show";
import { exclusionKey } from "../domain/media-selection";
import { cardHead, panel, shareBar, term } from "./cards";
import { COMPOSER_ID, Message } from "../main";
import { fmt, size } from "../domain/steps";

type H = Html.H<Message>;

type El = View.Content<Message>;

type Ctx = {
  expanded: ReadonlyArray<string>;
  agent?: { busy: boolean } | null;
  plans?: Readonly<Record<string, { status: string }>>;
};

const on = (ctx: Ctx, key: string) => ctx.expanded.includes(key);
const toggle = (key: string) => Message.ToggledStep({ key });

const held = (ctx: Ctx) =>
  ctx.agent?.busy
    ? "wait for the reply to finish"
    : Object.values(ctx.plans ?? {}).some((p) => p.status === "applying" || p.status === "undoing")
      ? "wait for the running changes to finish"
      : null;

const runButton = (
  h: H,
  ctx: Ctx,
  label: string,
  message: Message,
  primary = false,
  disabled = false,
) => {
  const wait = held(ctx);

  return h.button
    .attr("type", "button")
    .disabled(disabled || wait !== null)
    .attr("title", wait ? wait : undefined)
    .class(`btn btn-sm max-[480px]:min-h-11${primary ? " btn-primary" : ""}`)
    .on("click", message)
    .children(label);
};

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

const answerKey = (q: Question, id: string) => `question.${q.id}.${id}`;
const sentKey = (q: Question) => `question.${q.id}.sent`;

/** A terminal prompt, not a card: `?` and the question, then the choices under a `❯` pointer. One answer
    sends on click; several toggle `◉`/`◯` and send together. The answer goes back as the user's next
    message; once one exists (`settled`), it folds to `✓ question`. */
export const questionCard = (h: H, ctx: Ctx, q: Question, live = false, settled = false): El => {
  const chosen = q.options.filter((o) => on(ctx, answerKey(q, o.id)));

  const answered =
    settled || (q.multi ? on(ctx, sentKey(q)) && chosen.length > 0 : chosen.length > 0);

  const mono = "font-mono text-meta leading-[1.7]";
  const busy = ctx.agent?.busy ? "wait for the reply to finish" : null;

  if (answered)
    return h.p
      .class(`m-0 flex min-w-0 gap-2 ${mono}`)
      .children(
        h.span.class("flex-none text-ok").attr("aria-hidden", "true").children("✓"),
        h.span.class("min-w-0 truncate text-fg-3").children(q.prompt),
        chosen.length > 0
          ? [
              h.span.class("flex-none text-fg-4").attr("aria-hidden", "true").children("›"),
              h.span.class("truncate text-accent").children(chosen.map((o) => o.label).join(", ")),
            ]
          : [],
      );

  return h.div.class(`${live ? "enter" : ""} grid gap-1 ${mono}`).children(
    h.p
      .class("m-0 flex gap-2")
      .children(
        h.span.class("text-accent").attr("aria-hidden", "true").children("?"),
        h.span.class("text-fg-strong").children(q.prompt),
      ),
    h.div
      .class("grid")
      .attr("role", q.multi ? "group" : "radiogroup")
      .attr("aria-label", q.prompt)
      .children(
        q.options.map((o) => {
          const picked = on(ctx, answerKey(q, o.id));

          return h.button
            .attr("type", "button")
            .attr("role", q.multi ? "checkbox" : "radio")
            .attr("aria-checked", picked ? "true" : "false")
            .disabled(!q.multi && busy ? true : false)
            .attr("title", !q.multi && busy ? busy : undefined)
            .class(
              "group -mx-2 grid grid-cols-[1rem_minmax(0,auto)_minmax(0,1fr)] items-baseline gap-x-2 rounded-md px-2 text-start transition-colors duration-160 hover:bg-hover focus-visible:bg-hover",
            )
            .on(
              "click",
              q.multi ? toggle(answerKey(q, o.id)) : Message.ClickedStarter({ text: o.label }),
            )
            .children(
              h.span
                .class(
                  "text-accent opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100",
                )
                .attr("aria-hidden", "true")
                .children("❯"),
              h.span
                .class(`truncate ${picked ? "text-accent" : "text-fg group-hover:text-fg-strong"}`)
                .children(`${q.multi ? (picked ? "◉ " : "◯ ") : ""}${o.label}`),
              h.span.class("truncate text-fg-4").children(o.detail ? `  ${o.detail}` : ""),
            );
        }),
      ),
    h.div.class("flex items-center gap-4 ps-6 pt-1 text-fg-4").children(
      q.multi
        ? [
            h.button
              .attr("type", "button")
              .disabled(chosen.length === 0 || busy !== null)
              .attr("title", busy ? busy : undefined)
              .class(
                "hit transition-colors duration-160 enabled:text-accent enabled:hover:text-accent-bright",
              )
              .on("click", Message.ClickedStarter({ text: chosen.map((o) => o.label).join(", ") }))
              .children(chosen.length === 0 ? "pick one or more" : `↵ send ${fmt(chosen.length)}`),
          ]
        : [],
      h.label
        .attr("for", COMPOSER_ID)
        .class("hit cursor-text transition-colors duration-160 hover:text-fg")
        .children("or type something else"),
    ),
  );
};

const offKey = (plan: Plan, id: string) => exclusionKey(plan.id, id);

const videoOf = (c: Change) => c.id.replace(/s\d+$/, "");

type Hunk = { key: string; title: string; changes: Array<Change> };

const hunks = (plan: Plan): Array<Hunk> => {
  const folders = new Set(plan.changes.map((c) => parentOf(c.path)));
  const groups = new Map<string, Hunk>();

  for (const c of plan.changes) {
    const show = plan.media?.shows[videoOf(c)];
    const title = plan.media ? (show ?? "movies") : folders.has(c.path) ? c.path : parentOf(c.path);
    const key = plan.media ? (show ? `show:${showKey(show) || show}` : "movies") : title;
    const group = groups.get(key);

    if (group) group.changes.push(c);
    else groups.set(key, { key, title, changes: [c] });
  }

  const rows = [...groups.values()];

  if (plan.media) {
    const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
    const videos = new Map(plan.changes.map((c) => [c.id, c]));
    rows.sort(
      (a, b) =>
        Number(b.key === "movies") - Number(a.key === "movies") || order.compare(a.title, b.title),
    );

    for (const row of rows) {
      row.changes.sort((a, b) => {
        const left = videos.get(videoOf(a)) ?? a;
        const right = videos.get(videoOf(b)) ?? b;

        return (
          order.compare(parentOf(left.path), parentOf(right.path)) ||
          order.compare(left.to ?? left.path, right.to ?? right.path) ||
          order.compare(left.id, right.id)
        );
      });
    }
  }

  return rows;
};

const hunkOffKey = (plan: Plan, hunk: Hunk) => `plan.${plan.id}.hunkoff.${hunk.key}`;

const lineOn = (ctx: Ctx, plan: Plan, hunk: Hunk, c: Change) =>
  !on(ctx, hunkOffKey(plan, hunk)) &&
  !on(ctx, offKey(plan, c.id)) &&
  !on(ctx, offKey(plan, videoOf(c)));

const SIGN = {
  del: ["-", "bg-danger/8", "text-danger"],
  add: ["+", "bg-ok/8", "text-ok"],
} as const;

const line = (
  h: H,
  kind: "del" | "add",
  text: string,
  meta: string,
  active: boolean,
  media = false,
) => {
  const [sign, bg, fg] = SIGN[kind];

  if (media) {
    return h.span
      .class(`grid grid-cols-[1rem_minmax(0,1fr)] items-start py-0.5 pe-4 ${active ? bg : ""}`)
      .children(
        h.span
          .class(`select-none text-center ${active ? fg : "text-fg-4"}`)
          .attr("aria-hidden", "true")
          .children(sign),
        h.span
          .class(`[overflow-wrap:anywhere] ${active ? "text-fg" : "text-fg-3 line-through"}`)
          .children(text),
      );
  }

  return h.span
    .class(
      `grid grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-2 px-2 py-0.5 ${active ? bg : "opacity-40"}`,
    )
    .children(
      h.span
        .class(`select-none ${active ? fg : "text-fg-4"}`)
        .attr("aria-hidden", "true")
        .children(sign),
      h.span
        .class(
          `min-w-0 [overflow-wrap:anywhere] ${active ? "text-fg" : "text-fg-3 line-through decoration-fg-4"}`,
        )
        .children(text),
      h.span.class("text-fg-4 tabular-nums").children(meta),
    );
};

const slash = (c: Change, path: string) => (c.items === undefined ? path : `${path}/`);

const weight = (c: Change) =>
  [
    ...(c.items === undefined ? [] : [`${fmt(c.items)} ${c.items === 1 ? "item" : "items"}`]),
    ...(c.bytes > 0 ? [size(c.bytes)] : []),
  ].join(" · ");

const folderLabel = (h: H, path: string) =>
  h.span
    .class("min-w-0 [overflow-wrap:anywhere]")
    .children(
      h.span.class("max-[480px]:hidden").attr("aria-hidden", "true").children("@@ "),
      path,
      h.span.class("max-[480px]:hidden").attr("aria-hidden", "true").children(" @@"),
    );

const mark = (h: H, selected: boolean, partial = false) =>
  h.span
    .attr("aria-hidden", "true")
    .class(
      `grid size-3.5 place-items-center rounded-[3px] border text-[11px] leading-none ${selected ? "border-accent/55 text-accent" : "border-fg-4"}`,
    )
    .children(partial ? "−" : selected ? "✓" : "");

const diffChange = (h: H, ctx: Ctx, plan: Plan, hunk: Hunk, c: Change) => {
  const active = lineOn(ctx, plan, hunk, c);

  const locked =
    on(ctx, hunkOffKey(plan, hunk)) || (videoOf(c) !== c.id && on(ctx, offKey(plan, videoOf(c))));

  const name = nameOf(c.path);

  const lines = Match.value(c.op).pipe(
    Match.when("trash", () => [line(h, "del", slash(c, name), weight(c), active)]),
    Match.when("rename", () => [
      line(h, "del", slash(c, name), "", active, !!plan.media),
      line(h, "add", slash(c, c.to ?? ""), "", active, !!plan.media),
    ]),
    Match.whenOr("move", "restore", () => [
      line(h, "del", slash(c, c.path), "", active),
      line(h, "add", slash(c, c.to ?? ""), "", active),
    ]),
    Match.when("translate", () => [line(h, "add", nameOf(c.to ?? ""), "from english", active)]),
    Match.exhaustive,
  );

  const layout = plan.media
    ? "items-start ps-4 [&>span:first-child]:mt-[5px]"
    : "items-center gap-3 ps-3";

  const click = plan.media
    ? Message.SelectedMedia({ plan: plan.id, ids: [c.id], selected: !active })
    : toggle(offKey(plan, c.id));

  return h.button
    .attr("type", "button")
    .attr("role", "checkbox")
    .attr("aria-checked", active ? "true" : "false")
    .disabled(locked)
    .attr("aria-label", `${c.op} ${slash(c, c.path)}${c.to ? ` to ${slash(c, c.to)}` : ""}`)
    .attr(
      "title",
      locked
        ? "follows what it belongs to"
        : active
          ? "click to leave this out"
          : "click to put it back",
    )
    .class(
      `grid min-h-6 w-full grid-cols-[auto_minmax(0,1fr)] ${layout} text-start transition-colors duration-160 enabled:hover:bg-hover max-[480px]:min-h-11`,
    )
    .on("click", click)
    .children(mark(h, active), h.span.class("grid min-w-0 self-stretch").children(lines));
};

export const reviewPlan = (ctx: Ctx, plan: Plan) => {
  const hs = hunks(plan);
  const picked = hs.flatMap((hk) => hk.changes.filter((c) => lineOn(ctx, plan, hk, c)));

  const selected = new Set(picked);

  return { hs, picked, exclude: plan.changes.filter((c) => !selected.has(c)).map((c) => c.id) };
};

const disclosure = (
  h: H,
  key: string,
  open: boolean,
  title: string,
  count: string,
  sample?: Change,
  off = false,
) =>
  h.button
    .attr("type", "button")
    .attr("aria-expanded", open ? "true" : "false")
    .class(
      "grid min-h-11 min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto_1rem] items-center gap-x-2 py-2 pe-3 text-start leading-5 hover:bg-hover",
    )
    .on("click", toggle(key))
    .children(
      h.span
        .class(
          `truncate font-sans text-[length:var(--size-body)] font-medium ${off ? "text-fg-3 line-through" : "text-fg"}`,
        )
        .children(title),
      h.span.class("text-fg-2 tabular-nums").children(count),
      h.svg
        .attr("aria-hidden", "true")
        .attr("viewBox", "0 0 16 16")
        .class("size-4 text-fg-3")
        .children(
          h.path
            .attr("d", open ? "M4 6l4 4 4-4" : "M6 4l4 4-4 4")
            .attr("fill", "none")
            .attr("stroke", "currentColor")
            .attr("stroke-width", "1.5")
            .attr("stroke-linecap", "round")
            .attr("stroke-linejoin", "round"),
        ),
      ...(sample?.to
        ? [
            h.span
              .class("col-span-3 flex min-w-0 gap-1.5 text-fg-3")
              .attr("title", `${nameOf(sample.path)} → ${sample.to}`)
              .children(
                h.span.class("truncate").children(nameOf(sample.path)),
                h.span.class("shrink-0").children("→"),
                h.span.class("max-w-[65%] shrink-0 truncate text-fg-2").children(sample.to),
              ),
          ]
        : []),
    );

const mediaKey = (plan: Plan, hk: Hunk) => `media.${plan.id}.${hk.changes[0]?.id}`;

const mediaGroup = (h: H, ctx: Ctx, plan: Plan, hk: Hunk, checkbox: El, selected: number) => {
  const key = mediaKey(plan, hk);
  const open = on(ctx, key);
  const sample = hk.changes.find((c) => lineOn(ctx, plan, hk, c)) ?? hk.changes[0];

  const count =
    selected === hk.changes.length
      ? fmt(selected)
      : `${fmt(selected)} of ${fmt(hk.changes.length)}`;

  return h.div
    .id(key)
    .class("grid min-w-0 border-b border-line last:border-0")
    .children(
      h.div
        .class("sticky top-0 z-10 flex bg-sunk")
        .children(
          checkbox,
          disclosure(h, key, open, hk.title, count, open ? undefined : sample, !selected),
        ),
      ...(open
        ? hk.changes.flatMap((c, i) => {
            const folder = parentOf(c.path);
            const previous = hk.changes[i - 1];

            return [
              ...(!previous || parentOf(previous.path) !== folder
                ? [
                    h.div
                      .class("py-1 ps-[46px] pe-4 text-fg-3 [overflow-wrap:anywhere]")
                      .children(folder),
                  ]
                : []),
              diffChange(h, ctx, plan, hk, c),
            ];
          })
        : []),
    );
};

const skippedFiles = (h: H, ctx: Ctx, plan: Plan): Array<El> => {
  const media = plan.media;

  if (!media?.totalSkipped) return [];
  const key = `media.${plan.id}.skipped`;
  const open = on(ctx, key);

  return [
    h.div
      .id(key)
      .class("grid min-w-0")
      .children(
        h.div
          .class("sticky top-0 flex bg-sunk ps-[46px]")
          .children(disclosure(h, key, open, "skipped", fmt(media.totalSkipped))),
        ...(open
          ? media.skipped.map((s) =>
              h.div
                .class("grid gap-0.5 ps-[46px] pe-4 py-2 [overflow-wrap:anywhere]")
                .children(s.path, h.span.class("font-sans text-meta text-fg-3").children(s.why)),
            )
          : []),
        ...(open && media.totalSkipped > media.skipped.length
          ? [
              h.span
                .class("ps-[46px] pe-4 text-fg-3")
                .children(`showing ${fmt(media.skipped.length)} of ${fmt(media.totalSkipped)}`),
            ]
          : []),
      ),
  ];
};

export const planCard = (h: H, ctx: Ctx, plan: Plan, live = false): El => {
  const { hs, picked, exclude } = reviewPlan(ctx, plan);

  const stat = plan.media
    ? `${fmt(picked.length)} of ${fmt(plan.changes.length)} selected`
    : statLine(picked);

  return panel(h, "plan", live, [
    h.div
      .attr("data-plan-review", plan.id)
      .class("grid gap-1")
      .children(
        cardHead(h, plan.title, `${fmt(hs.length)} ${hs.length === 1 ? "group" : "groups"}`),
        ...(plan.media
          ? []
          : [
              h.span
                .class("text-meta text-fg-3")
                .children("uncheck a folder or change to leave it out."),
            ]),
      ),
    term(
      h,
      [
        ...hs.map((hk) => {
          const off = on(ctx, hunkOffKey(plan, hk));
          const selected = hk.changes.filter((c) => lineOn(ctx, plan, hk, c)).length;
          const partial = selected > 0 && selected < hk.changes.length;
          const checked = selected > 0 ? "true" : "false";

          const click = plan.media
            ? Message.SelectedMedia({
                plan: plan.id,
                ids: hk.changes.flatMap((c) =>
                  partial || !selected || videoOf(c) === c.id ? [c.id] : [],
                ),
                selected: partial || !selected,
              })
            : !off && !selected
              ? Message.RestoredGroup({ keys: hk.changes.map((c) => offKey(plan, c.id)) })
              : toggle(hunkOffKey(plan, hk));

          const header = h.button
            .attr("type", "button")
            .attr("role", "checkbox")
            .attr("aria-checked", partial ? "mixed" : checked)
            .attr("aria-label", plan.media ? `include ${hk.title}` : undefined)
            .class(
              plan.media
                ? `grid min-h-11 w-[46px] shrink-0 justify-items-center hover:bg-hover ${on(ctx, mediaKey(plan, hk)) ? "items-center" : "items-start pt-[11px]"}`
                : `grid min-h-8 grid-cols-[auto_minmax(0,1fr)] items-center gap-3 px-3 py-1.5 text-start transition-colors duration-160 hover:bg-hover max-[480px]:min-h-11 ${off ? "text-fg-4 line-through" : "text-accent/80"}`,
            )
            .on("click", click)
            .children(
              mark(h, selected > 0, partial),
              ...(plan.media ? [] : [folderLabel(h, hk.title)]),
            );

          if (plan.media) return mediaGroup(h, ctx, plan, hk, header, selected);

          return h.div.class("grid").children(
            header,
            hk.changes.map((c) => diffChange(h, ctx, plan, hk, c)),
          );
        }),
        ...skippedFiles(h, ctx, plan),
      ],
      false,
      !!plan.media,
    ),
    h.div.class("flex flex-wrap items-center justify-between gap-x-4 gap-y-3").children(
      h.span
        .class("font-mono text-mono text-fg-3")
        .children(picked.length === 0 ? "nothing to apply" : stat),
      h.span.class("flex items-center gap-2").children(
        h.button
          .attr("type", "button")
          .class("btn btn-sm max-[480px]:min-h-11 border-transparent text-fg-2")
          .on("click", Message.ClickedDiscard({ plan: plan.id }))
          .children("discard"),
        runButton(
          h,
          ctx,
          "apply",
          Message.ClickedApply({ plan: plan.id, exclude }),
          true,
          picked.length === 0,
        ),
      ),
    ),
  ]);
};

type State = Run["steps"][number]["state"] | "unconfirmed" | "not started";

const displayState = (step: Run["steps"][number]): State => {
  if (step.state !== "failed") return step.state;

  if (step.maybeApplied) return "unconfirmed";

  return step.error === "stopped" || step.error === "interrupted" ? "not started" : "failed";
};

const MARK: Record<State, [glyph: string, cls: string]> = {
  queued: ["", ""],
  running: ["›", "text-accent"],
  done: ["✓", "text-ok"],
  unconfirmed: ["?", "text-warn"],
  "not started": ["–", "text-fg-4"],
  failed: ["✗", "text-danger"],
};

const runLine = (h: H, state: State, kind: "del" | "add", text: string, meta: string) => {
  const [sign, bg, fg] = SIGN[kind];
  const [glyph, glyphCls] = MARK[state];

  const rowCls = Match.value(state).pipe(
    Match.when("queued", () => "opacity-40"),
    Match.when("running", () => "bg-accent/10"),
    Match.when("failed", () => "bg-danger/12"),
    Match.when("unconfirmed", () => "bg-warn/10"),
    Match.when("not started", () => "text-fg-4"),
    Match.when("done", () => bg),
    Match.exhaustive,
  );

  return h.span
    .class(`grid grid-cols-[1rem_1.25rem_minmax(0,1fr)_auto] gap-x-2 px-3 ${rowCls}`)
    .children(
      h.span.class(`select-none ${glyphCls}`).attr("aria-hidden", "true").children(glyph),
      h.span
        .class(`select-none ${state === "queued" ? "text-fg-4" : fg}`)
        .attr("aria-hidden", "true")
        .children(sign),
      h.span.class("min-w-0 [overflow-wrap:anywhere] text-fg").children(text),
      h.span.class("text-fg-4 tabular-nums").children(meta),
    );
};

const runChange = (h: H, c: Change, state: State, error: string | null) => {
  const name = nameOf(c.path);

  const lines = Match.value(c.op).pipe(
    Match.when("trash", () => [runLine(h, state, "del", slash(c, name), weight(c))]),
    Match.when("rename", () => [
      runLine(h, state, "del", slash(c, name), ""),
      runLine(h, state, "add", slash(c, c.to ?? ""), ""),
    ]),
    Match.when("restore", () => [runLine(h, state, "add", slash(c, name), weight(c))]),
    Match.when("move", () => [
      runLine(h, state, "del", slash(c, c.path), ""),
      runLine(h, state, "add", slash(c, c.to ?? ""), ""),
    ]),
    Match.when("translate", () => [runLine(h, state, "add", nameOf(c.to ?? ""), "from english")]),
    Match.exhaustive,
  );

  const label = state === "unconfirmed" ? "unconfirmed" : error;
  const tone = state === "unconfirmed" ? "text-warn" : "text-danger/80";

  return h.div
    .class("grid")
    .attr("aria-label", `${c.op} ${name}: ${state}`)
    .children(
      lines,
      label && state !== "not started"
        ? [h.span.class(`ps-[3.75rem] pe-3 ${tone}`).children(`# ${label}`)]
        : [],
    );
};

const statLine = (changes: ReadonlyArray<Change>) => {
  const n = (op: Change["op"]) => changes.filter((c) => c.op === op).length;
  const freed = changes.filter((c) => c.op === "trash").reduce((a, c) => a + c.bytes, 0);

  return [
    `${fmt(changes.length)} ${changes.length === 1 ? "change" : "changes"}`,
    ...(n("trash") > 0 ? [`${fmt(n("trash"))} trashed`] : []),
    ...(n("rename") > 0 ? [`${fmt(n("rename"))} renamed`] : []),
    ...(n("move") > 0 ? [`${fmt(n("move"))} moved`] : []),
    ...(n("restore") > 0 ? [`${fmt(n("restore"))} restored`] : []),
    ...(n("translate") > 0 ? [`${fmt(n("translate"))} translated`] : []),
    ...(freed > 0 ? [`${size(freed)} freed`] : []),
  ].join(", ");
};

/** Running: the plan's diff with a status per line. Finished: a commit line, failures, and the diff on tap.
    `undoable`: the receipt offers undo. `undo`: this run reverses an earlier one. */
export const runCard = (
  h: H,
  ctx: Ctx,
  run: Run,
  live = false,
  opts: { undoable?: boolean; undo?: boolean } = {},
): El => {
  const step = new Map(
    run.steps.map((s) => [s.change, { state: displayState(s), error: s.error }]),
  );

  const stateOf = (c: Change): State => step.get(c.id)?.state ?? "queued";
  const done = run.changes.filter((c) => stateOf(c) === "done");

  const outstanding = (c: Change) => {
    const state = stateOf(c);

    return state === "failed" || state === "unconfirmed" || state === "not started";
  };

  const failed = run.changes.filter(outstanding);
  const settled = done.length + failed.length;
  const finished = settled === run.steps.length;

  const hunkLines = (filter: (c: Change) => boolean) =>
    hunks(run).flatMap((hk) => {
      const cs = hk.changes.filter(filter);

      return cs.length === 0
        ? []
        : [
            h.span.class("min-w-0 px-3 pt-2 text-accent/80").children(folderLabel(h, hk.title)),
            ...cs.map((c) => runChange(h, c, stateOf(c), step.get(c.id)?.error ?? null)),
          ];
    });

  if (!finished)
    return panel(h, opts.undo ? "undoing changes" : "applying changes", live, [
      cardHead(
        h,
        opts.undo ? `undo ${run.title}` : run.title,
        `${fmt(settled)}/${fmt(run.steps.length)}`,
      ),
      shareBar(h, settled / Math.max(1, run.steps.length)),
      term(
        h,
        hunkLines(() => true),
      ),
      h.div.class("flex items-center justify-between gap-4").children(
        h.span
          .class("font-mono text-mono text-fg-3")
          .children(
            `${opts.undo ? "undoing" : "applying"}… ${fmt(done.length)} done${failed.length > 0 ? `, ${fmt(failed.length)} failed` : ""}`,
          ),
        h.button
          .attr("type", "button")
          .class("btn btn-sm max-[480px]:min-h-11")
          .on("click", Message.ClickedStopRun({ plan: run.id }))
          .children("stop"),
      ),
    ]);

  const unconfirmed = failed.filter((c) => stateOf(c) === "unconfirmed").length;
  const notStarted = failed.filter((c) => stateOf(c) === "not started").length;
  const other = failed.length - unconfirmed - notStarted;

  const summary = [
    ...(done.length > 0 ? [statLine(done)] : []),
    ...(unconfirmed ? [`${fmt(unconfirmed)} unconfirmed`] : []),
    ...(notStarted ? [`${fmt(notStarted)} not started`] : []),
    ...(other ? [`${fmt(other)} failed`] : []),
  ].join(" · ");

  const retryLabel = `${unconfirmed ? "check and retry" : "retry"} ${fmt(failed.length)}`;
  const openKey = `run.${run.id}.${opts.undo ? "undo" : "diff"}`;
  const open = on(ctx, openKey);

  return panel(h, "receipt", live, [
    h.p
      .class("m-0 font-mono text-mono leading-[1.7] text-fg-2")
      .children(
        h.span
          .class("text-accent")
          .children(opts.undo ? `[undo ${run.title}] ` : `[${run.title}] `),
        summary,
      ),
    ...(failed.length > 0 ? [term(h, hunkLines(outstanding))] : []),
    ...(open
      ? [
          term(
            h,
            hunkLines((c) => stateOf(c) === "done"),
          ),
        ]
      : []),
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      ...(done.length
        ? [
            h.button
              .attr("type", "button")
              .attr("aria-expanded", open ? "true" : "false")
              .class(
                "hit font-mono text-mono text-fg-3 transition-colors duration-160 hover:text-fg",
              )
              .on("click", toggle(openKey))
              .children(open ? "hide diff" : "show diff"),
          ]
        : []),
      h.span.class("ms-auto flex flex-wrap items-center gap-2").children(
        ...(failed.length
          ? [
              runButton(
                h,
                ctx,
                retryLabel,
                Message.ClickedRetryRun({
                  plan: run.id,
                  operation: opts.undo ? "undo" : "apply",
                  revision: run.revision ?? 0,
                }),
              ),
            ]
          : []),
        ...(opts.undoable && (done.length || unconfirmed)
          ? [runButton(h, ctx, "undo", Message.ClickedUndoRun({ plan: run.id }))]
          : []),
      ),
    ),
  ]);
};

/** A plan the user threw away: one line where the diff was. */
export const discardedLine = (h: H, plan: Plan): El =>
  h.p
    .class("m-0 flex min-w-0 gap-2 font-mono text-mono text-fg-4")
    .children(
      h.span.attr("aria-hidden", "true").children("✗"),
      h.span.class("truncate line-through").children(plan.title),
      h.span("discarded"),
    );
