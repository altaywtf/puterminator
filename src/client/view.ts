import { Match, Predicate } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { AlertDialog, Dialog } from "effect/ui/kit";
import {
  blockedText,
  creditsLeft,
  creditsTotal,
  feedbackText,
  shortDate,
} from "../shared/contract";
import type { Credits } from "../shared/contract";
import { toTurns } from "../shared/thread";
import type { Item, Turn } from "../shared/thread";
import { art, icon } from "./components/art";
import type { IconName } from "./components/art";
import logoUrl from "./logo.svg?inline";
import {
  COMPOSER_ID,
  FEEDBACK_TEXT_ID,
  isBusy,
  isLocked,
  KeepComposerFocus,
  LENGTH_ERROR,
  ACCOUNT_BUTTON_ID,
  AppDef,
  Message,
  Session,
  THREAD_ID,
} from "./main";
import type { Model } from "./main";
import { toolCard } from "./components/cards";
import { rulesElsewhere } from "./components/rules";
import { treeDrawer } from "./components/files";
import { Player } from "./player/player";
import { landingView } from "./components/landing";
import { renderMarkdown } from "./components/markdown";
import { callLine, describeStep, fmt } from "./domain/steps";
import { thoughtSeconds } from "./domain/thinking";

type H = Html.H<Message>;

type El = View.Content<Message>;

type ToolItem = Extract<Item, { kind: "tool" }>;

type ThinkingItem = Extract<Item, { kind: "thinking" }>;

const STARTERS: Array<[prompt: string, does: string]> = [
  ["what can you do?", "a short tour, then a first step"],
  ["audit my library", "score naming, junk, duplicates"],
  ["what’s eating my space?", "the biggest files, doubles, things nobody played"],
  ["clean up my downloads", "junk, release names and wrapper folders as one diff"],
  ["download links for my biggest files", "direct links to paste anywhere"],
];

const LOW_CREDITS = 30;

const FAILURES_BEFORE_NOTICE = 2;

const COLUMN = "mx-auto grid w-full max-w-[calc(46rem+40px)] px-5 max-[480px]:px-4";

const ENTER_INSERTS_NEWLINE =
  typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;

const isConnected = Predicate.isTagged("Connected");

const isLost = Predicate.isTagged("Lost");

const mark = (h: H, px: number) =>
  h.img
    .attr("src", logoUrl)
    .attr("alt", "")
    .attr("width", `${px}`)
    .attr("height", `${px}`)
    .attr("draggable", "false")
    .class("block flex-none select-none [image-rendering:pixelated]")
    .style({ width: `${px}px`, height: `${px}px` });

const dot = (h: H, tone: "warn" | "error" | null = null) =>
  h.span.class(`dot ${tone ? `dot-${tone}` : ""}`).attr("aria-hidden", "true");

const status = (h: H, model: Model) =>
  isConnected(model.connection)
    ? []
    : [
        h.span
          .class("flex items-center gap-2 text-meta text-fg-3")
          .children(
            dot(h, isLost(model.connection) ? "warn" : null),
            isLost(model.connection) ? "reconnecting" : "connecting",
          ),
      ];

const frame = (h: H, topbarEnd: Array<El>, children: Array<El>) =>
  h.div
    .id("thread-frame")
    .class("grid h-dvh grid-rows-[auto_minmax(0,1fr)] bg-bg text-fg")
    .children(
      h.header
        .class("flex-none")
        .children(
          h.div
            .class(`${COLUMN} flex! h-14 items-center gap-4`)
            .children(
              h.span
                .class("flex items-center gap-2.5 font-display text-[16px] text-accent")
                .children(mark(h, 22), "puterminator"),
              topbarEnd,
            ),
        ),
      h.main.class("relative flex min-h-0 min-w-0 flex-col").children(children),
    );

const liveStatus = (h: H, model: Model) =>
  h.div
    .class("sr-only")
    .attr("role", "status")
    .attr("aria-live", "polite")
    .children(
      isLost(model.connection)
        ? "connection lost. reconnecting."
        : isBusy(model)
          ? "puterminator is working."
          : model.history.length > 0
            ? "reply ready."
            : "",
    );

const avatar = (h: H, username: string, url: string | null) =>
  url
    ? h.img
        .attr("src", url)
        .attr("alt", "")
        .attr("width", "24")
        .attr("height", "24")
        .attr("referrerpolicy", "no-referrer")
        .attr("draggable", "false")
        .on("error", Message.FailedAvatar())
        .class("block size-6 flex-none rounded-full bg-raised object-cover select-none")
    : h.span
        .class(
          "grid size-6 flex-none place-items-center rounded-full bg-raised text-[12px] font-medium text-fg-2 select-none",
        )
        .attr("aria-hidden", "true")
        .children(username.slice(0, 1));

const ACCOUNT_MENU_ID = "account-menu";

const MENU_ROW =
  "flex h-8 max-[480px]:h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-start text-[13px] no-underline transition-colors duration-160";

const MENU_ACTION = `${MENU_ROW} text-fg-2 hover:bg-hover hover:text-fg focus-visible:bg-hover focus-visible:text-fg`;

const menuItem = (h: H, name: IconName, text: string, message: Message, cls = MENU_ACTION) =>
  h.button
    .attr("type", "button")
    .attr("popovertarget", ACCOUNT_MENU_ID)
    .attr("popovertargetaction", "hide")
    .class(cls)
    .on("click", message)
    .children(icon(h, name), text);

const menuRule = (h: H) => h.hr.class("-mx-1 my-1 border-0 border-t border-line");

const nextMonthDay = (month: string) => {
  const [y, m] = month.split("-").map(Number);

  return new Date(Date.UTC(y ?? 1970, m ?? 1, 1)).toISOString().slice(0, 10);
};

const creditsMeter = (h: H, credits: Credits) => {
  const note = h.p
    .class(`m-0 text-meta ${credits.blocked ? "text-fg-2" : "text-fg-4"}`)
    .children(
      credits.blocked
        ? blockedText(credits.blocked)
        : `refills ${shortDate(nextMonthDay(credits.month))}`,
    );

  const total = creditsTotal(credits);
  const left = creditsLeft(credits);
  const share = total > 0 ? Math.round((left / total) * 100) : 0;

  return [
    h.div.class("grid gap-1.5 px-2.5 py-1.5").children(
      h.p
        .class("m-0 flex items-baseline justify-between gap-2 text-[13px] text-fg-2 tabular-nums")
        .children(
          h.span(`${fmt(left)} credits left`),
          h.span.class("text-meta text-fg-4").children(`of ${fmt(total)}`),
        ),
      h.div
        .attr("role", "meter")
        .attr("aria-label", "credits left this month")
        .attr("aria-valuenow", String(left))
        .attr("aria-valuemin", "0")
        .attr("aria-valuemax", String(total))
        .class("h-1 overflow-hidden rounded-full bg-hover")
        .children(
          h.div
            .class(
              `h-full rounded-full ${left < LOW_CREDITS || credits.blocked ? "bg-danger" : "bg-accent"}`,
            )
            .style({ width: `${share}%` }),
        ),
      note,
    ),
  ];
};

const accountMenu = (h: H, model: Model, username: string, url: string | null) => [
  h.button
    .id(ACCOUNT_BUTTON_ID)
    .attr("type", "button")
    .attr("popovertarget", ACCOUNT_MENU_ID)
    .attr("aria-label", `account: ${username}`)
    .class("hit rounded-full [anchor-name:--account]")
    .children(avatar(h, username, url)),
  h.div
    .id(ACCOUNT_MENU_ID)
    .attr("popover", "auto")
    .class(
      "m-0 mt-2 w-52 rounded-xl border border-line-strong bg-raised p-1 text-fg shadow-[0_12px_32px_rgb(0_0_0/0.45)] [position-anchor:--account] [inset:auto] [top:anchor(bottom)] [right:anchor(right)]",
    )
    .children(
      h.p
        .class("m-0 truncate px-2.5 pt-1.5 pb-1 text-meta text-fg-4")
        .children(`signed in as ${username}`),
      model.agent ? creditsMeter(h, model.agent.credits) : [],
      menuRule(h),
      model.history.length > 0 && !isBusy(model)
        ? [menuItem(h, "plus", "new thread", Message.ClickedNewThread())]
        : [],
      model.library ? [menuItem(h, "folder", "browse library", Message.ToggledTree())] : [],
      menuItem(
        h,
        "mail",
        "send feedback",
        Message.ClickedFeedback({ kind: "bug", text: "", draft: null }),
      ),
      h.a.attr("href", "/privacy").class(MENU_ACTION).children(icon(h, "lock"), "privacy"),
      h.a
        .attr("href", "https://github.com/altaywtf/puterminator")
        .attr("target", "_blank")
        .attr("rel", "noopener")
        .class(MENU_ACTION)
        .children(icon(h, "code"), "source code"),
      menuItem(h, "trash", "forget me", Message.ClickedDeleteData()),
      menuRule(h),
      menuItem(h, "exit", "sign out", Message.ClickedSignOut()),
    ),
];

const POPUP =
  "pop relative grid w-full gap-3 rounded-xl border border-line-strong bg-raised p-5 shadow-[0_12px_32px_rgb(0_0_0/0.45)]";

const deleteDialog = (h: H, model: Model) =>
  AlertDialog(h, {
    key: "forget-me",
    props: { open: model.confirmingDelete, triggerId: ACCOUNT_BUTTON_ID },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => Message.CancelledDelete(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class("contents").children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div)?.class("fixed inset-0 bg-black/70"),
          dialog
            .viewport(h.div)
            .class("fixed inset-0 grid place-items-center p-4")
            .children(
              dialog
                .popup(h.div)
                .class(POPUP, "max-w-[400px]")
                .children(
                  dialog
                    .title(h.h2)
                    .class("m-0 text-[15px] font-medium text-fg-strong")
                    .children("make puterminator forget you?"),
                  dialog
                    .description(h.p)
                    .class("m-0 text-[13px] leading-[1.6] text-fg-2")
                    .children(
                      "your chats, plans, library snapshot and put.io sign-in go for good, and every session signs out. your put.io files stay as they are.",
                    ),
                  h.div
                    .class("mt-2 flex justify-end gap-2")
                    .children(
                      dialog
                        .initialFocus(dialog.close(h.button))
                        .class("btn btn-sm border-transparent text-fg-2")
                        .children("cancel"),
                      h.button
                        .attr("type", "button")
                        .class("btn btn-sm border-danger/40 bg-danger/10 text-danger")
                        .on("click", Message.ConfirmedDelete())
                        .children("forget me"),
                    ),
                ),
            ),
        ),
      ),
  });

const FEEDBACK_KINDS = [
  ["bug", "something broke"],
  ["idea", "an idea"],
] as const;

const feedbackBody = (
  h: H,
  f: NonNullable<Model["feedback"]>,
  heading: (text: string) => El,
  close: (cls: string, text: string) => El,
) => {
  const sending = f.status === "sending";

  const body =
    f.status === "sent"
      ? [
          heading("thanks. it’s on its way."),
          h.p
            .class("m-0 text-[13px] leading-[1.6] text-fg-2")
            .children(
              "it went to the maintainer’s inbox with your put.io username and email, so they can write back.",
            ),
          h.div.class("mt-2 flex justify-end").children(close("btn btn-sm", "close")),
        ]
      : [
          heading("send feedback"),
          h.div
            .attr("role", "radiogroup")
            .attr("aria-label", "kind")
            .class("flex gap-2")
            .children(
              FEEDBACK_KINDS.map(([kind, label]) =>
                h.button
                  .attr("type", "button")
                  .attr("role", "radio")
                  .attr("aria-checked", f.kind === kind ? "true" : "false")
                  .disabled(sending)
                  .class(
                    f.kind === kind
                      ? "btn btn-sm border-accent/50 bg-accent/10 text-accent"
                      : "btn btn-sm border-line-strong text-fg-2",
                  )
                  .on("click", Message.ChoseFeedbackKind({ kind }))
                  .children(label),
              ),
            ),
          h.label.attr("for", FEEDBACK_TEXT_ID).class("sr-only").children("your feedback"),
          h.textarea
            .id(FEEDBACK_TEXT_ID)
            .attr("autofocus", "")
            .value(f.text)
            .attr("rows", "5")
            .disabled(sending)
            .attr(
              "placeholder",
              f.kind === "bug"
                ? "what happened, and what did you expect?"
                : "what should puterminator do?",
            )
            .class(
              "block min-h-[120px] w-full resize-y rounded-lg border border-line-strong bg-bg p-3 text-[16px] leading-normal text-fg-strong caret-accent outline-none placeholder:text-fg-3 focus-visible:border-accent/60 pointer-fine:text-[14px]",
            )
            .on("input", ({ value: text }) => Message.UpdatedFeedback({ text })),
          h.p
            .class("m-0 text-meta leading-[1.6] text-fg-3")
            .children(
              "it goes to the maintainer with your put.io username and email, so they can write back.",
            ),
          ...(f.error
            ? [h.p.attr("role", "alert").class("m-0 text-[13px] text-danger").children(f.error)]
            : []),
          h.div.class("mt-1 flex justify-end gap-2").children(
            close("btn btn-sm border-transparent text-fg-2", "cancel"),
            h.button
              .attr("type", "button")
              .disabled(sending || feedbackText(f.text) === null)
              .class("btn btn-sm btn-primary")
              .on("click", Message.SubmittedFeedback())
              .children(sending ? "sending…" : "send"),
          ),
        ];

  return body;
};

const feedbackDialog = (h: H, model: Model) =>
  Dialog(h, {
    key: "feedback",
    props: {
      open: model.feedback !== null,
      triggerId: model.feedback?.draft == null ? ACCOUNT_BUTTON_ID : null,
    },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => Message.ClosedFeedback(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class("contents").children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div)?.class("fixed inset-0 bg-black/70"),
          dialog
            .viewport(h.div)
            .class("fixed inset-0 grid place-items-center p-4")
            .children(
              dialog
                .popup(h.div)
                .class(POPUP, "max-w-[440px]")
                .children(
                  model.feedback &&
                    feedbackBody(
                      h,
                      model.feedback,
                      (text) =>
                        dialog
                          .title(h.h2)
                          .class("m-0 text-[15px] font-medium text-fg-strong")
                          .children(text),
                      (cls, text) => dialog.close(h.button).class(cls).children(text),
                    ),
                ),
            ),
        ),
      ),
  });

const shell = (h: H, model: Model, children: Array<El>) =>
  h.div.class("contents").children(
    frame(
      h,
      [
        h.span.class("grow"),
        ...status(h, model),
        ...(model.agent?.username
          ? accountMenu(
              h,
              model,
              model.agent.username,
              model.avatarFailed ? null : (model.agent.avatarUrl ?? null),
            )
          : []),
      ],
      [liveStatus(h, model), ...children],
    ),
    ...treeDrawer(h, model),
    model.player &&
      Player(h, {
        key: String(model.player.id),
        props: model.player,
        onEmit: { Closed: () => Message.ClosedPlayer() },
      }),
    deleteDialog(h, model),
    feedbackDialog(h, model),
  );

const loadingView = (h: H) =>
  h.div
    .class("h-dvh bg-bg")
    .attr("aria-busy", "true")
    .children(h.span.class("sr-only").attr("role", "status").children("loading"));

type SignIn = "unconfigured" | "failed";

const signInOutput = (h: H, kind: SignIn): Array<El> =>
  Match.value(kind).pipe(
    Match.when("unconfigured", () => [
      h.span.class("text-warn").children("! sign-in isn’t wired up yet"),
    ]),
    Match.when("failed", () => [
      h.span.class("text-danger").attr("role", "alert").children("! couldn’t reach puterminator"),
    ]),
    Match.exhaustive,
  );

const signInAction = (h: H, kind: SignIn) =>
  Match.value(kind).pipe(
    Match.when("unconfigured", () =>
      h.button
        .attr("type", "button")
        .disabled(true)
        .class("btn justify-self-start")
        .children("continue with put.io"),
    ),
    Match.when("failed", () =>
      h.button
        .attr("type", "button")
        .class("btn justify-self-start")
        .on("click", Message.ClickedRetryMe())
        .children("try again"),
    ),
    Match.exhaustive,
  );

const signInView = (h: H, kind: SignIn) =>
  h.div
    .class("grid min-h-dvh place-items-center bg-bg p-6 text-fg")
    .children(
      h.div
        .class("enter grid w-full max-w-[400px] gap-6")
        .children(
          art(h, "unplugged", 56),
          h.h1
            .class("m-0 font-display text-[28px] leading-none font-medium text-accent")
            .children("puterminator"),
          h.div
            .class(
              "grid gap-0.5 rounded-xl border border-line bg-sunk px-4 py-3 font-mono text-mono leading-[1.7]",
            )
            .children(
              h.span.class("text-fg-2").children("$ puterminator login"),
              signInOutput(h, kind),
            ),
          signInAction(h, kind),
          h.p
            .class("m-0 text-meta text-fg-4")
            .children(
              "AI sees your chat and relevant file details. ",
              h.a
                .attr("href", "/privacy")
                .class("text-fg-3 underline decoration-fg-4 underline-offset-2 hover:text-fg")
                .children("privacy and disclaimer"),
            ),
        ),
    );

const slot = (h: H, child: El) =>
  h.span.class("grid w-2.5 flex-none place-items-center").children(child);

const chev = (h: H) => h.span.class("chev leading-none").attr("aria-hidden", "true").children("›");

const stepBody = (h: H, id: string, children: Array<El>) =>
  h.div
    .id(id)
    .class("ms-1 mb-1 grid min-w-0 gap-0.5 border-s border-line py-1 ps-4 text-fg-3")
    .children(children);

const mono = (h: H, text: string, extra = "") =>
  h.div
    .class(`min-w-0 truncate font-mono text-[12px] text-fg-2 ${extra}`)
    .attr("title", text)
    .children(text);

const toggle = (h: H, key: string, open: boolean, bodyId: string, children: Array<El>) =>
  h.button
    .attr("type", "button")
    .class("step-head hit")
    .attr("aria-expanded", open ? "true" : "false")
    .attr("aria-controls", open ? bodyId : undefined)
    .on("click", Message.ToggledStep({ key }))
    .children(slot(h, chev(h)), children);

const detailSpan = (h: H, detail: string | null) =>
  detail === null
    ? []
    : [h.span.class("min-w-0 truncate text-fg-4 tabular-nums").children(`· ${detail}`)];

const liveRow = (h: H, text: string, detail: string | null = null) =>
  h.div
    .class("step-head")
    .children(
      slot(h, h.span.class("cursor").attr("aria-hidden", "true")),
      h.span.class("text-fg").children(text),
      detailSpan(h, detail),
    );

const waited = (model: Model) => {
  if (!model.wait) return null;
  const s = Math.max(0, Math.floor((model.wait.now - model.wait.since) / 1000));

  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

const lastLine = (text: string) =>
  text
    .split("\n")
    .map((l) => l.replaceAll(/\*\*|^#+\s*/g, "").trim())
    .findLast((l) => l.length > 0) ?? null;

const thinkingRow = (h: H, item: ThinkingItem, model: Model) => {
  const bodyId = `step-${item.key}`;
  const open = model.expanded.includes(item.key);

  if (item.streaming) {
    const line = lastLine(item.text);

    return h.div
      .key(item.key)
      .class("grid min-w-0 enter-soft")
      .children(
        liveRow(h, "thinking", waited(model)),
        line
          ? [stepBody(h, bodyId, [h.div.class("min-w-0 truncate text-[12px]").children(line)])]
          : [],
      );
  }

  const seconds = thoughtSeconds(model.clock, item.key);

  return h.div
    .key(item.key)
    .class("grid")
    .children(
      toggle(h, item.key, open, bodyId, [
        h.span
          .class("name")
          .children(seconds === null ? "thought for a few seconds" : `thought for ${seconds}s`),
      ]),
      open
        ? [
            stepBody(h, bodyId, [
              h.div.class("max-w-[64ch] text-[12px] whitespace-pre-wrap").children(item.text),
            ]),
          ]
        : [],
    );
};

const toolRow = (h: H, item: ToolItem, model: Model) => {
  const bodyId = `step-${item.key}`;
  const open = model.expanded.includes(item.key);
  const d = describeStep(item.name, item.input, item.output);

  const body = stepBody(h, bodyId, [
    mono(h, callLine(item.name, item.input)),
    ...d.lines.map((l) => mono(h, l, "text-fg-3")),
  ]);

  const head =
    item.state === "running"
      ? liveRow(h, d.title, d.detail)
      : toggle(h, item.key, open, bodyId, [
          ...(item.state === "error" ? [dot(h, "error")] : []),
          h.span
            .class(`name min-w-0 truncate ${item.state === "error" ? "text-danger" : ""}`)
            .children(d.title),
          ...detailSpan(
            h,
            item.state === "error" && item.output === null ? "didn’t finish" : d.detail,
          ),
        ]);

  return h.div
    .key(item.key)
    .class(`grid min-w-0 ${item.state === "running" ? "enter-soft" : ""}`)
    .children(head, open || item.state === "running" ? [body] : []);
};

const runLog = (h: H, key: string, rows: Array<El>) =>
  h.div.key(`log.${key}`).class("grid min-w-0").children(rows);

const doneLog = (h: H, model: Model, key: string, summary: string, rows: Array<El>) => {
  const k = `log.${key}`;
  const open = model.expanded.includes(k);

  return h.div
    .key(k)
    .class("grid min-w-0")
    .children(
      h.button
        .attr("type", "button")
        .class("step-head hit")
        .attr("aria-expanded", open ? "true" : "false")
        .on("click", Message.ToggledStep({ key: k }))
        .children(slot(h, chev(h)), h.span.class("name min-w-0 truncate").children(summary)),
      open ? [h.div.class("ms-1 grid min-w-0 border-s border-line ps-3").children(rows)] : [],
    );
};

const markdownBlock = (
  h: H,
  _key: string,
  text: string,
  streaming: boolean,
  library: Model["library"],
) => renderMarkdown(h, text, streaming, library);

const agentBody = (
  h: H,
  turn: Turn,
  model: Model,
  caretKey: string | null,
  live: boolean,
  settled: boolean,
): Array<El> => {
  const out: Array<El> = [];
  let rows: Array<El> = [];
  let logKey = "";
  let running = false;
  let calls: Array<string> = [];
  let detail: string | null = null;
  let failed = 0;

  const flush = () => {
    if (rows.length > 0) {
      const summary = `$ ${calls.length > 0 ? calls.join(" && ") : "think"}${failed > 0 ? "  # didn’t finish" : detail ? `  # ${detail}` : ""}`;
      out.push(running ? runLog(h, logKey, rows) : doneLog(h, model, logKey, summary, rows));
    }

    rows = [];
    running = false;
    calls = [];
    detail = null;
    failed = 0;
  };

  for (const item of turn.items) {
    switch (item.kind) {
      case "text":
        flush();
        out.push(
          h.div
            .key(item.key)
            .class("min-w-0")
            .children(
              h.lazy(markdownBlock, item.key, item.text, item.key === caretKey, model.library),
            ),
        );
        break;
      case "thinking":
        if (rows.length === 0) logKey = item.key;
        running ||= item.streaming;
        rows.push(thinkingRow(h, item, model));
        break;
      case "tool": {
        if (rows.length === 0) logKey = item.key;
        running ||= item.state === "running";
        calls.push(item.name);
        detail = describeStep(item.name, item.input, item.output).detail;

        if (item.state === "error") failed++;
        rows.push(toolRow(h, item, model));
        const card = item.state === "done" ? toolCard(h, model, item, live, settled) : null;

        if (card) {
          flush();
          out.push(h.div.key(`card.${item.key}`).children(card));
        }

        break;
      }

      case "user":
        break;
    }
  }

  flush();

  return out.length > 0
    ? out
    : [runLog(h, `${turn.key}.wait`, [liveRow(h, "thinking", waited(model))])];
};

const agentView = (
  h: H,
  turn: Turn,
  model: Model,
  caretKey: string | null,
  live: boolean,
  settled = false,
) =>
  h.article
    .key(turn.key)
    .class("grid min-w-0 gap-3")
    .attr("data-role", "assistant")
    .attr("aria-label", "puterminator")
    .children(agentBody(h, turn, model, caretKey, live, settled));

const userView = (h: H, turn: Turn, live: boolean) =>
  h.article
    .key(turn.key)
    .class(`grid justify-items-end ${live ? "enter-soft" : ""}`)
    .attr("data-role", "user")
    .attr("aria-label", "you")
    .children(
      h.div
        .class(
          "max-w-[80%] rounded-2xl bg-raised px-4 py-2.5 break-words whitespace-pre-wrap text-fg-strong",
        )
        .children(turn.items[0]?.kind === "user" ? turn.items[0].text : ""),
    );

const starterRows = (h: H, enabled: boolean) =>
  h.div
    .class(
      "grid overflow-hidden rounded-xl border border-line bg-sunk py-2 font-mono text-mono leading-[1.7]",
    )
    .children(
      STARTERS.map(([prompt, does]) =>
        h.button
          .attr("type", "button")
          .disabled(!enabled)
          .class(
            "group grid max-[480px]:min-h-11 max-[480px]:items-center grid-cols-[1.5ch_minmax(0,auto)_minmax(0,1fr)] items-baseline gap-x-2 px-4 py-0.5 text-start transition-colors duration-160 hover:bg-hover disabled:opacity-40",
          )
          .on("click", Message.ClickedStarter({ text: prompt }))
          .children(
            h.span
              .class("text-fg-4 group-hover:text-accent")
              .attr("aria-hidden", "true")
              .children("$"),
            h.span.class("truncate text-fg group-hover:text-fg-strong").children(prompt),
            h.span.class("truncate ps-3 text-fg-4 max-[520px]:hidden").children(`# ${does}`),
          ),
      ),
    );

const connectionNotice = (h: H, model: Model) =>
  model.attempts < FAILURES_BEFORE_NOTICE
    ? []
    : [
        h.div
          .class("notice")
          .attr("role", "status")
          .children(
            dot(h, "warn"),
            h.span.class("grow").children("can’t reach the agent. retrying…"),
            isLost(model.connection)
              ? [
                  h.button
                    .attr("type", "button")
                    .class("hit btn btn-sm")
                    .on("click", Message.ClickedRetryNow())
                    .children("retry now"),
                ]
              : [],
          ),
      ];

const statusRows = (h: H, model: Model) => [
  ...connectionNotice(h, model),
  ...(model.error === null || model.error === LENGTH_ERROR
    ? []
    : [h.div.class("notice").attr("role", "alert").children(dot(h, "error"), h.span(model.error))]),
];

const composer = (h: H, model: Model, placeholder: string) => {
  const busy = isBusy(model);
  const connected = isConnected(model.connection);
  const canSend = connected && !model.sending && model.draft.trim().length > 0;
  const tooLong = model.error === LENGTH_ERROR;
  const errorId = `${COMPOSER_ID}-error`;
  const credits = model.agent ? creditsLeft(model.agent.credits) : null;

  return h.form
    .class(
      `pointer-events-auto grid w-full gap-2 rounded-2xl border bg-raised py-2.5 ps-4 pe-2.5 shadow-[0_8px_24px_rgb(0_0_0/0.25)] transition-colors duration-160 ${tooLong ? "border-danger/60!" : "border-line-strong hover:border-line-hover focus-within:border-line-hover!"}`,
    )
    .on("submit", Message.SubmittedDraft())
    .children(
      h.label.attr("for", COMPOSER_ID).class("sr-only").children("message puterminator"),
      h.div.class("flex min-w-0 items-end gap-3").children(
        h.textarea
          .id(COMPOSER_ID)
          .value(model.draft)
          .attr("rows", "1")
          .attr("placeholder", placeholder)
          .attr("autocomplete", "off")
          .attr("enterkeyhint", ENTER_INSERTS_NEWLINE ? "enter" : "send")
          .attr("aria-invalid", tooLong ? "true" : undefined)
          .attr("aria-describedby", tooLong ? errorId : undefined)
          .class(
            "block max-h-[160px] min-h-[32px] w-full resize-none border-0 bg-transparent p-0 py-1 text-[16px] leading-normal text-fg-strong caret-accent outline-none [field-sizing:content] placeholder:text-fg-3 focus-visible:outline-none pointer-fine:text-[15px]",
          )
          .on("input", ({ value }) => Message.UpdatedDraft({ value }))
          .onMount(KeepComposerFocus({ handoff: model.composerHandoff }))
          .on("focus", Message.FocusedComposer({ focused: true }))
          .on("blur", Message.FocusedComposer({ focused: false }))
          .on(
            "keydown",
            ({ key, shift, alt, composing }) =>
              key === "Enter" && !ENTER_INSERTS_NEWLINE && !shift && !alt && !composing
                ? Message.SubmittedDraft()
                : undefined,
            { preventDefault: true },
          ),
        credits !== null && credits < LOW_CREDITS
          ? [
              h.span
                .class("flex-none pb-1.5 text-meta text-fg-3 tabular-nums")
                .attr("title", "credits left this month")
                .children(`${fmt(credits)} credits left`),
            ]
          : [],
        busy
          ? h.button
              .key("stop")
              .attr("type", "button")
              .disabled(model.stopping)
              .attr("aria-label", model.stopping ? "stopping reply" : "stop reply")
              .attr("title", "stop")
              .class("hit btn btn-icon flex-none")
              .on("click", Message.ClickedStop())
              .children(
                h.span.class("block size-2.5 rounded-[2px] bg-fg").attr("aria-hidden", "true"),
              )
          : h.button
              .key("send")
              .attr("type", "submit")
              .disabled(!canSend)
              .attr("aria-label", "send")
              .attr("title", "send")
              .class("hit btn btn-icon btn-primary flex-none text-[16px] disabled:opacity-30")
              .children(h.span.attr("aria-hidden", "true").children("↑")),
      ),
      tooLong
        ? [
            h.p
              .id(errorId)
              .class("m-0 flex items-center gap-2 text-meta text-fg-2")
              .attr("role", "alert")
              .children(dot(h, "error"), LENGTH_ERROR),
          ]
        : [],
    );
};

const emptyThread = (h: H, model: Model) => {
  const enabled = isConnected(model.connection) && !isLocked(model);

  return h.div
    .id(THREAD_ID)
    .class("flex-1 overflow-y-auto overscroll-contain")
    .children(
      h.div
        .class(`${COLUMN} enter gap-8 pt-[16svh] pb-16`)
        .children(
          h.div
            .class("grid justify-items-start gap-4")
            .children(
              art(h, "idle", 56),
              h.h1
                .class("m-0 font-display text-[36px] leading-[1.1] font-medium text-fg-strong")
                .children(model.agent?.username ? `hi ${model.agent.username}.` : "hi."),
              h.p
                .class("m-0 max-w-[52ch] text-fg-2")
                .children(
                  "i’m puterminator. i read your put.io library, find junk and doubles, rename and sort files, play them and make download links. start here, or ask anything:",
                ),
            ),
          h.div
            .class("grid gap-3")
            .children(starterRows(h, enabled), composer(h, model, "or ask puterminator…")),
          rulesElsewhere(h, model),
          statusRows(h, model),
        ),
    );
};

const threadPage = (h: H, model: Model) => {
  const busy = isBusy(model);
  const turns = toTurns(model.history, model.partial, busy);

  if (!model.synced)
    return shell(h, model, [
      h.div
        .id(THREAD_ID)
        .class("flex-1 overflow-y-auto")
        .children(h.div.class(`${COLUMN} pt-[10svh]`).children(connectionNotice(h, model))),
    ]);

  if (turns.length === 0) return shell(h, model, [emptyThread(h, model)]);

  const last = turns.at(-1);
  const lastItem = last?.items.at(-1);
  const liveText = model.partial?.at(-1)?.type === "text";

  const caretKey =
    liveText && lastItem?.kind === "text" && lastItem.key.startsWith("live.") ? lastItem.key : null;

  const pending = busy && last?.role === "user";

  return shell(h, model, [
    h.div
      .id(THREAD_ID)
      .class("flex-1 overflow-y-auto overscroll-contain [scroll-padding-bottom:56px]")
      .children(
        h.div.class(`${COLUMN} gap-9 pt-10 pb-14`).children(
          rulesElsewhere(h, model),
          turns.map((t, i) =>
            t.role === "user"
              ? userView(h, t, busy && (t === last || t === turns.at(-2)))
              : agentView(
                  h,
                  t,
                  model,
                  caretKey,
                  busy && t === last,
                  turns.slice(i + 1).some((u) => u.role === "user"),
                ),
          ),
          pending
            ? [agentView(h, { key: "pending", role: "assistant", items: [] }, model, null, true)]
            : [],
          statusRows(h, model),
        ),
      ),
    h.div
      .class(
        "pointer-events-none relative -mt-10 flex-none bg-linear-to-b from-transparent to-bg to-35% pt-10 pb-[max(16px,env(safe-area-inset-bottom))]",
      )
      .children(h.div.class(COLUMN).children(composer(h, model, "reply…"))),
  ]);
};

export const view = AppDef.view((h, model) =>
  Session.match(model.session, {
    Loading: () => loadingView(h),
    SignedOut: ({ configured }) =>
      configured ? landingView(h, model) : signInView(h, "unconfigured"),
    Failed: () => signInView(h, "failed"),
    SignedIn: () => threadPage(h, model),
  }),
);
