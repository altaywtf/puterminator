import { Option, Predicate, Schema } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { RuleRecord } from "../../shared/actions";
import type { MessageParam } from "../../shared/contract";
import { RuleOutput } from "../../shared/tools";
import { runCard } from "./actions";
import { cardHead, panel, term } from "./cards";
import { Message } from "../main";
import type { Model } from "../main";
import { fmt, size } from "../domain/steps";

type H = Html.H<Message>;

type El = View.Content<Message>;

type Ctx = Pick<Model, "expanded" | "plans" | "rules"> & { agent?: Model["agent"] };

const decodeRuleOutput = Schema.decodeUnknownOption(Schema.fromJsonString(RuleOutput));

const when = (iso: string) =>
  new Date(iso)
    .toLocaleString("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    })
    .toLowerCase();

const meta = (rule: RuleRecord) => {
  switch (rule.status) {
    case "previewed":
      return "waiting for you";
    case "running":
      return "running";
    case "paused":
      return "paused";
    case "active":
      return rule.nextAt ? `next ${when(rule.nextAt)}` : "active";
  }
};

const ruleButton = (
  h: H,
  rule: RuleRecord,
  label: string,
  action: "approve" | "pause" | "resume" | "delete",
  primary = false,
  wait: string | null = null,
) =>
  h.button
    .attr("type", "button")
    .disabled(wait !== null)
    .attr("title", wait ? wait : undefined)
    .class(
      `btn btn-sm max-[480px]:min-h-11${primary ? " btn-primary" : action === "delete" ? " border-transparent text-fg-2" : ""}`,
    )
    .on("click", Message.ClickedRule({ rule: rule.id, action, preview: rule.preview.at }))
    .children(label);

const actionsOf = (h: H, ctx: Ctx, rule: RuleRecord) => {
  const last = rule.runs[0] === undefined ? undefined : ctx.plans[rule.runs[0]];

  const wait =
    last?.status === "applying" || last?.status === "undoing"
      ? "wait for its last run to finish"
      : null;

  switch (rule.status) {
    case "previewed":
      return [
        ruleButton(h, rule, "delete rule", "delete", false, wait),
        rule.preview.paths?.length === rule.preview.count
          ? ruleButton(h, rule, "run now & repeat", "approve", true, wait)
          : ruleButton(h, rule, "refresh preview", "resume", true, wait),
      ];
    case "active":
    case "running":
      return [
        ruleButton(h, rule, "delete rule", "delete", false, wait),
        ruleButton(h, rule, "pause schedule", "pause"),
      ];
    case "paused":
      return [
        ruleButton(h, rule, "delete rule", "delete", false, wait),
        ruleButton(h, rule, "preview again", "resume", true),
      ];
  }
};

const receipt = (h: H, ctx: Ctx, planId: string): Array<El> => {
  const record = ctx.plans[planId];

  if (!record?.run) return [];

  return [
    record.undo
      ? runCard(h, ctx, record.undo, false, { undo: true })
      : runCard(h, ctx, record.run, false, { undoable: record.status === "done" }),
  ];
};

/** A standing rule as a terminal block: what it trashes and how often, today's preview while it waits for approval,
    why it paused, and its latest runs' receipts, newest first, where undo lives. */
export const ruleCard = (h: H, ctx: Ctx, rule: RuleRecord, live = false): El => {
  const { preview } = rule;
  const key = `rule.${rule.id}.${preview.at}`;
  const open = ctx.expanded.includes(key);
  const paths = preview.paths ?? [];
  const last = ctx.plans[rule.runs[0] ?? ""];

  const note =
    rule.status === "previewed"
      ? paths.length !== preview.count
        ? "refresh to see every path before you start."
        : `runs now, then every ${rule.every} without asking. put.io counts the first play, even if you watched again. you can undo each run from its receipt.`
      : last?.status === "applying"
        ? "pause affects future runs. use stop on the current run to skip remaining files."
        : rule.status === "active" && rule.runs.length > 0
          ? "undo also pauses the schedule. deleting the rule keeps past receipts."
          : null;

  const card = panel(h, "rule", live, [
    cardHead(h, rule.title, meta(rule)),
    term(h, [
      h.span
        .class("min-w-0 px-3 [overflow-wrap:anywhere] text-fg")
        .children(
          `$ every ${rule.every}: trash videos in ${rule.within.join(", ")} first opened ${fmt(rule.openedDaysAgo)}+ days ago`,
        ),
      h.span
        .class("min-w-0 px-3 [overflow-wrap:anywhere] text-fg-3")
        .children(
          `  ${rule.protect.length > 0 ? `never ${rule.protect.join(", ")} · ` : ""}at most ${fmt(rule.cap)} a run · in ${rule.folder}`,
        ),
      ...(rule.status === "previewed"
        ? [
            h.span
              .class("px-3 pt-2 text-accent/60")
              .children(
                preview.count === 0
                  ? "# nothing to trash today"
                  : `# today: ${fmt(preview.count)} ${preview.count === 1 ? "file" : "files"}, ${size(preview.bytes)}`,
              ),
            ...(open ? paths : paths.slice(0, 5)).map((path) =>
              h.span
                .class("min-w-0 bg-danger/8 px-3 [overflow-wrap:anywhere] text-fg")
                .children(
                  h.span.class("text-danger").attr("aria-hidden", "true").children("- "),
                  path,
                ),
            ),
            ...(paths.length > 5
              ? [
                  h.button
                    .attr("type", "button")
                    .attr("aria-expanded", open ? "true" : "false")
                    .class("hit justify-self-start px-3 text-accent")
                    .on("click", Message.ToggledStep({ key }))
                    .children(open ? "show fewer" : `show all ${fmt(paths.length)} paths`),
                ]
              : []),
          ]
        : []),
      ...(rule.why
        ? [
            h.span
              .class("min-w-0 px-3 pt-2 [overflow-wrap:anywhere] text-warn")
              .children(`# paused: ${rule.why}`),
          ]
        : []),
    ]),
    ...(note ? [h.p.class("m-0 text-meta text-fg-2").children(note)] : []),
    h.div.class("flex flex-wrap items-center justify-end gap-2").children(actionsOf(h, ctx, rule)),
  ]);

  const receipts = rule.runs.flatMap((id) => receipt(h, ctx, id));

  return receipts.length === 0 ? card : h.div.class("grid gap-3").children(card, receipts);
};

const proposedIn = (history: ReadonlyArray<MessageParam>) =>
  new Set(
    history.flatMap((m) =>
      Predicate.isString(m.content)
        ? []
        : m.content.flatMap((b) =>
            b.type === "tool_result" && Predicate.isString(b.content)
              ? Option.toArray(Option.map(decodeRuleOutput(b.content), (o) => o.rule))
              : [],
          ),
    ),
  );

/** Rules proposed in an earlier thread, so a run days later still shows where the person is. */
export const rulesElsewhere = (h: H, model: Model): Array<El> => {
  const here = proposedIn(model.history);

  const rules = Object.values(model.rules);
  const shown = new Set(rules.flatMap((r) => r.runs));

  const older = Object.values(model.plans)
    .filter((p) => p.rule && p.run && !shown.has(p.plan.id))
    .reverse();

  const key = "rule.receipts";
  const open = model.expanded.includes(key);

  return [
    ...rules.filter((r) => !here.has(r.id)).map((r) => ruleCard(h, model, r)),
    ...(older.length
      ? [
          h.div.class("grid min-w-0 gap-3").children(
            h.button
              .attr("type", "button")
              .attr("aria-expanded", open ? "true" : "false")
              .class("hit justify-self-start font-mono text-mono text-fg-2")
              .on("click", Message.ToggledStep({ key }))
              .children(`${open ? "hide" : "show"} past rule receipts (${fmt(older.length)})`),
            ...(open ? older.flatMap((p) => receipt(h, model, p.plan.id)) : []),
          ),
        ]
      : []),
  ];
};

export const proposedRuleCard = (h: H, ctx: Ctx, output: string, live: boolean): El | null =>
  Option.match(
    Option.flatMapNullishOr(decodeRuleOutput(output), (o) => ctx.rules[o.rule]),
    { onNone: () => null, onSome: (r) => ruleCard(h, ctx, r, live) },
  );
