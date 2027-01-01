import { Duration, Effect, Layer, Match, Option, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type { Folder } from "../shared/contract";
import {
  AgentState,
  ClientEvent,
  ContentBlock,
  Feedback,
  feedbackText,
  Library,
  Me,
  MessageParam,
  ROOT_FOLDER,
} from "../shared/contract";
import { PlanRecord, Receipt, RuleRecord } from "../shared/actions";
import { DownloadLinksResponse } from "../shared/tools";
import { Agent } from "./agent/agent";
import type { AgentUpdate } from "./agent/agent";
import { getJson } from "./http";
import { discardPartial, emptyClock, onMessage, onPartial, ThinkingClock } from "./domain/thinking";
import {
  exclusionKey,
  savedExclusions,
  saveExclusions,
  selectMedia,
} from "./domain/media-selection";

const MAX_PROMPT = 4000;
export const COMPOSER_ID = "composer";
export const THREAD_ID = "thread";
export const LENGTH_ERROR = `keep it under ${MAX_PROMPT.toLocaleString("en-US")} characters.`;
const NOT_CONNECTED = "not connected. try again in a moment.";

export const Session = UiSchema.TaggedEnum({
  Loading: {},
  SignedOut: { configured: Schema.Boolean },
  SignedIn: {},
  Failed: {},
});

export type Session = typeof Session.Type;

const Connection = UiSchema.TaggedEnum({
  Idle: {},
  Connecting: {},
  Connected: {},
  Lost: {},
});

const DraftState = Schema.Union([
  Schema.Struct({ state: Schema.Literals(["sending", "sent"]) }),
  Schema.Struct({ state: Schema.Literal("failed"), message: Schema.String }),
]);

const LinksState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("loading") }),
  Schema.Struct({ state: Schema.Literal("done"), links: Schema.Array(Schema.String) }),
  Schema.Struct({ state: Schema.Literal("failed"), message: Schema.String }),
]);

const ComposerHandoff = Schema.Literals(["none", "fine", "always"]);

export const Model = Schema.Struct({
  session: Session,
  connection: Connection,
  attempts: Schema.Int,
  agent: Schema.NullOr(AgentState),
  history: Schema.Array(MessageParam),
  synced: Schema.Boolean,
  partial: Schema.NullOr(Schema.Array(ContentBlock)),
  error: Schema.NullOr(Schema.String),
  sending: Schema.Boolean,
  stopping: Schema.Boolean,
  stopArmed: Schema.Boolean,
  draft: Schema.String,
  composerFocused: Schema.Boolean,
  composerHandoff: ComposerHandoff,
  expanded: Schema.Array(Schema.String),
  clock: ThinkingClock,
  wait: Schema.NullOr(Schema.Struct({ since: Schema.Finite, now: Schema.Finite })),
  library: Schema.NullOr(Library),
  plans: Schema.Record(Schema.String, PlanRecord),
  rules: Schema.Record(Schema.String, RuleRecord),
  treeOpen: Schema.Boolean,
  treeExpanded: Schema.Array(Schema.Finite),
  treeFocus: Schema.NullOr(Schema.Finite),
  avatarFailed: Schema.Boolean,
  confirmingDelete: Schema.Boolean,
  feedback: Schema.NullOr(
    Schema.Struct({
      kind: Feedback.fields.kind,
      text: Schema.String,
      status: Schema.Literals(["editing", "sending", "sent"]),
      error: Schema.NullOr(Schema.String),
      draft: Schema.NullOr(Schema.String),
    }),
  ),
  drafts: Schema.Record(Schema.String, DraftState),
  player: Schema.NullOr(Schema.Struct({ id: Schema.Finite, name: Schema.String })),
  links: Schema.Record(Schema.String, LinksState),
});

export type Model = typeof Model.Type;

const targetFolder = (model: Model): Folder => model.agent?.folder ?? ROOT_FOLDER;
export const isBusy = (model: Model) => model.agent?.busy === true;

/** Busy, or a send the server has not answered yet. */
export const isLocked = (model: Model) => model.sending || isBusy(model);

const treeMove = {
  id: Schema.Finite,
  key: Schema.Literals(["ArrowDown", "ArrowUp", "Home", "End"]),
};

export const Message = UiSchema.TaggedEnum({
  GotMe: { me: Me },
  FailedMe: {},
  ClickedRetryMe: {},
  KeptSession: {},
  ConnectedSocket: {},
  LostSocket: { attempts: Schema.Int },
  ClickedRetryNow: {},
  ReceivedState: { state: AgentState },
  ReceivedHistory: { messages: Schema.Array(MessageParam) },
  ReceivedMessage: { message: MessageParam, at: Schema.Finite },
  ReceivedPartial: { content: Schema.NullOr(Schema.Array(ContentBlock)), at: Schema.Finite },
  Ticked: { at: Schema.Finite },
  ReceivedError: { message: Schema.String },
  ReceivedLibrary: { library: Library },
  ReceivedPlan: { record: PlanRecord, excluded: Schema.Array(Schema.String) },
  SelectedMedia: {
    plan: Schema.String,
    ids: Schema.Array(Schema.String),
    selected: Schema.Boolean,
  },
  ReceivedRule: { rule: RuleRecord },
  ReceivedRules: { rules: Schema.Array(RuleRecord) },
  ReceivedRuleDeleted: { id: Schema.String },
  ClickedRule: {
    rule: Schema.String,
    action: Schema.Literals(["approve", "pause", "resume", "delete"]),
    preview: Schema.String,
  },
  ClickedApply: { plan: Schema.String, exclude: Schema.Array(Schema.String) },
  ClickedDiscard: { plan: Schema.String },
  ClickedStopRun: { plan: Schema.String },
  ClickedRetryRun: { plan: Schema.String, ...Receipt.fields },
  ClickedUndoRun: { plan: Schema.String },
  ClickedNewThread: {},
  ToggledTree: {},
  ClosedTree: {},
  ToggledTreeNode: { id: Schema.Finite },
  MovedInTree: treeMove,
  RevealedFile: { id: Schema.Finite },
  OpenedPlayer: { id: Schema.Finite, name: Schema.String },
  ClosedPlayer: {},
  ClickedLinks: { id: Schema.Finite },
  GotLinks: { id: Schema.Finite, links: Schema.Array(Schema.String) },
  FailedLinks: { id: Schema.Finite, message: Schema.String },
  ClickedCopyLinks: { id: Schema.Finite },
  FailedAvatar: {},
  UpdatedDraft: { value: Schema.String },
  FocusedComposer: { focused: Schema.Boolean },
  SubmittedDraft: {},
  ClickedStarter: { text: Schema.String },
  ClickedStop: {},
  ArmedStop: {},
  SentFrame: {},
  FailedFrame: { error: Schema.String, unsent: Schema.NullOr(Schema.String) },
  RestoredGroup: { keys: Schema.Array(Schema.String) },
  ToggledStep: { key: Schema.String },
  ClickedSignOut: {},
  ClickedDeleteData: {},
  CancelledDelete: {},
  ConfirmedDelete: {},
  ClickedFeedback: {
    kind: Feedback.fields.kind,
    text: Schema.String,
    draft: Schema.NullOr(Schema.String),
  },
  ClickedSendDraft: { key: Schema.String, kind: Feedback.fields.kind, text: Schema.String },
  SentDraft: { key: Schema.String },
  FailedDraft: { key: Schema.String, message: Schema.String },
  ChoseFeedbackKind: { kind: Feedback.fields.kind },
  UpdatedFeedback: { text: Schema.String },
  SubmittedFeedback: {},
  SentFeedback: { draft: Schema.NullOr(Schema.String) },
  FailedFeedback: { error: Schema.String, draft: Schema.NullOr(Schema.String) },
  ClosedFeedback: {},
});

export type Message = typeof Message.Type;

export const AppDef = Html.component({ name: "Puterminator", model: Model, message: Message });

const toMessage = (update: AgentUpdate): Message =>
  Match.value(update).pipe(
    Match.tagsExhaustive({
      Connected: () => Message.ConnectedSocket(),
      Lost: ({ attempts }) => Message.LostSocket({ attempts }),
      Received: ({ event, at }) =>
        Match.value(event).pipe(
          Match.discriminatorsExhaustive("type")({
            state: ({ state }) => Message.ReceivedState({ state }),
            history: ({ messages }) => Message.ReceivedHistory({ messages }),
            message: ({ message }) => Message.ReceivedMessage({ message, at }),
            partial: ({ content }) => Message.ReceivedPartial({ content, at }),
            error: ({ message }) => Message.ReceivedError({ message }),
            library: ({ library }) => Message.ReceivedLibrary({ library }),
            plan: ({ record }) =>
              Message.ReceivedPlan({
                record,
                excluded:
                  record.plan.media && record.status === "proposed"
                    ? savedExclusions(record.plan)
                    : [],
              }),
            rule: ({ rule }) => Message.ReceivedRule({ rule }),
            rules: ({ rules }) => Message.ReceivedRules({ rules }),
            ruleDeleted: ({ id }) => Message.ReceivedRuleDeleted({ id }),
          }),
        ),
    }),
  );

const agentMessages = Stream.unwrap(
  Effect.map(Agent, (agent) => Stream.map(agent.updates, toMessage)),
);

class SendFrame extends Command.Service<SendFrame>()("puterminator/SendFrame", {
  args: { event: ClientEvent },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Agent,
      (agent) =>
        ({ event }) =>
          agent.send(event).pipe(
            Effect.as(Message.SentFrame()),
            Effect.orElseSucceed(() =>
              Message.FailedFrame({
                error: NOT_CONNECTED,
                unsent: event.type === "send" ? event.text : null,
              }),
            ),
          ),
    ),
  );
}

export class RetryNow extends Command.Service<RetryNow>()("puterminator/RetryNow", { args: {} }) {
  static readonly layer = this.toLayer(Effect.map(Agent, (agent) => () => agent.retryNow));
}

export const AgentLayer = Layer.mergeAll(SendFrame.layer, RetryNow.layer).pipe(
  Layer.provideMerge(Agent.layer),
);

const decodeMe = Schema.decodeUnknownEffect(Me);

const FetchMe = Command.make("FetchMe", {}, () =>
  getJson("/api/me").pipe(
    Effect.flatMap(decodeMe),
    Effect.map((me) => Message.GotMe({ me })),
    Effect.orElseSucceed(() => Message.FailedMe()),
  ),
);

export const CheckMe = Command.make("CheckMe", {}, () =>
  getJson("/api/me").pipe(
    Effect.flatMap(decodeMe),
    Effect.map((me) => (me.signedIn ? Message.KeptSession() : Message.GotMe({ me }))),
    Effect.orElseSucceed(() => Message.KeptSession()),
  ),
);

const SignOut = Command.make("SignOut", {}, () =>
  Effect.tryPromise(() => fetch("/auth/logout", { method: "POST" })).pipe(
    Effect.ignore,
    Effect.flatMap(() => Effect.sync(() => location.reload())),
    Effect.as(Component.noop),
  ),
);

const DeleteData = Command.make("DeleteData", {}, () =>
  Effect.gen(function* () {
    const res = yield* Effect.tryPromise(() => fetch("/auth/delete", { method: "POST" })).pipe(
      Effect.option,
    );

    if (Option.isSome(res) && (res.value.ok || res.value.status === 401)) {
      yield* Effect.sync(() => location.reload());

      return Component.noop;
    }

    return Message.FailedFrame({
      error:
        Option.isSome(res) && res.value.status === 409
          ? "wait for the reply or plan run to finish, then try again"
          : "couldn’t forget you; try again",
      unsent: null,
    });
  }),
);

const postFeedback = (feedback: Feedback) =>
  Effect.tryPromise(() =>
    fetch("/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(feedback),
    }),
  ).pipe(
    Effect.option,
    Effect.map((res): string | null =>
      Option.isSome(res) && res.value.ok
        ? null
        : Option.isSome(res) && res.value.status === 429
          ? "that’s enough for today. try again tomorrow."
          : "couldn’t send it. try again.",
    ),
  );

export const SendFeedback = Command.make(
  "SendFeedback",
  { args: { feedback: Feedback, draft: Schema.NullOr(Schema.String) } },
  ({ feedback, draft }) =>
    postFeedback(feedback).pipe(
      Effect.map((error) =>
        error === null ? Message.SentFeedback({ draft }) : Message.FailedFeedback({ error, draft }),
      ),
    ),
);

export const SendDraft = Command.make(
  "SendDraft",
  { args: { key: Schema.String, feedback: Feedback } },
  ({ key, feedback }) =>
    postFeedback(feedback).pipe(
      Effect.map((message) =>
        message === null ? Message.SentDraft({ key }) : Message.FailedDraft({ key, message }),
      ),
    ),
);

const ArmStop = Command.make("ArmStop", {}, () =>
  Effect.sleep(Duration.millis(300)).pipe(Effect.as(Message.ArmedStop())),
);

const afterRender = Effect.callback<void>((resume) => {
  const frame = requestAnimationFrame(() => resume(Effect.void));

  return Effect.sync(() => cancelAnimationFrame(frame));
});

const finePointer = () => matchMedia("(pointer: fine)").matches;

const nothingFocused = () =>
  document.activeElement === null || document.activeElement === document.body;

export const KeepComposerFocus = Mount.make(
  "KeepComposerFocus",
  { args: { handoff: ComposerHandoff } },
  (composer: HTMLTextAreaElement, { handoff }) =>
    Effect.sync(() =>
      handoff === "always" || (handoff === "fine" && finePointer())
        ? composer.focus({ preventScroll: true })
        : undefined,
    ).pipe(Effect.andThen(Effect.never)),
);

const FocusComposer = Command.make(
  "FocusComposer",
  { args: { when: Schema.Literals(["always", "idle", "keep"]), wasFocused: Schema.Boolean } },
  ({ when, wasFocused }) =>
    afterRender.pipe(
      Effect.flatMap(() =>
        Effect.sync(() => {
          const allowed = Match.value(when).pipe(
            Match.when("always", () => true),
            Match.when("idle", () => finePointer() && nothingFocused()),
            Match.when("keep", () => finePointer() || wasFocused),
            Match.exhaustive,
          );

          if (allowed) document.getElementById(COMPOSER_ID)?.focus({ preventScroll: true });
        }),
      ),
      Effect.as(Component.noop),
    ),
);

export const treeNodeId = (id: number) => `tree-${id}`;
export const LIBRARY_ID = "library";
export const ACCOUNT_BUTTON_ID = "account";
export const FEEDBACK_TEXT_ID = "feedback-text";

const FetchLinks = Command.make("FetchLinks", { args: { id: Schema.Finite } }, ({ id }) =>
  getJson(`/api/download-links/${id}`).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DownloadLinksResponse)),
    Effect.map((r) =>
      r.status === "done"
        ? Message.GotLinks({ id, links: r.links })
        : Message.FailedLinks({
            id,
            message:
              r.status === "pending"
                ? "put.io is still making them. try again in a moment."
                : r.message,
          }),
    ),
    Effect.orElseSucceed(() =>
      Message.FailedLinks({ id, message: "couldn’t get the links from put.io. try again." }),
    ),
  ),
);

const CopyText = Command.make("CopyText", { args: { text: Schema.String } }, ({ text }) =>
  Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
    Effect.ignore,
    Effect.as(Component.noop),
  ),
);

export const ShieldThread = Mount.make("ShieldThread", { args: {} }, () =>
  Effect.callback<never>(() => {
    const frame = document.getElementById("thread-frame");
    const narrow = matchMedia("(width < 1180px)");

    const sync = () => {
      if (frame) frame.inert = narrow.matches;
    };

    sync();
    narrow.addEventListener("change", sync);

    return Effect.sync(() => {
      narrow.removeEventListener("change", sync);

      if (frame) frame.inert = false;
    });
  }),
);

const focusRow = (row: Element | null | undefined) => {
  const button = row?.querySelector("button");

  button?.focus({ preventScroll: true });
  button?.scrollIntoView({ block: "nearest" });
};

const MoveInTree = Command.make("MoveInTree", { args: treeMove }, ({ id, key }) =>
  Effect.sync(() => {
    const rows = Array.from(document.querySelectorAll("#library [role=treeitem]"));
    const index = rows.findIndex((row) => row.id === treeNodeId(id));

    const next = { Home: 0, End: rows.length - 1, ArrowDown: index + 1, ArrowUp: index - 1 };

    if (index >= 0) focusRow(rows[next[key]]);

    return Component.noop;
  }),
);

const FocusDrawer = Command.make(
  "FocusDrawer",
  { args: { open: Schema.Boolean, node: Schema.NullOr(Schema.Finite) } },
  ({ open, node }) =>
    Effect.sync(
      () => document.getElementById(LIBRARY_ID)?.contains(document.activeElement) === true,
    ).pipe(
      Effect.tap(() => afterRender),
      Effect.andThen((wasInside) =>
        Effect.sync(() => {
          if (open) {
            const row = node === null ? null : document.getElementById(treeNodeId(node));

            const target =
              row ??
              document.getElementById(LIBRARY_ID)?.querySelector<HTMLElement>("[role=treeitem]");

            focusRow(target ?? document.getElementById(LIBRARY_ID));
          } else if (wasInside || nothingFocused()) {
            document.getElementById(ACCOUNT_BUTTON_ID)?.focus({ preventScroll: true });
          }
        }),
      ),
      Effect.as(Component.noop),
    ),
);

const ScrollTreeNode = Command.make("ScrollTreeNode", { args: { id: Schema.Finite } }, ({ id }) =>
  afterRender.pipe(
    Effect.andThen(
      Effect.sync(() => {
        const el = document.getElementById(treeNodeId(id));
        el?.scrollIntoView({ block: "center" });
        focusRow(el);
      }),
    ),
    Effect.as(Component.noop),
  ),
);

const SaveSelection = Command.make(
  "SaveSelection",
  { args: { plan: Schema.String, ids: Schema.Array(Schema.String) } },
  ({ plan, ids }) =>
    Effect.try(() => saveExclusions(plan, ids)).pipe(
      Effect.match({
        onFailure: () =>
          Message.ReceivedError({
            message: "couldn’t save your selection in this tab. reloading may reset it.",
          }),
        onSuccess: () => Component.noop,
      }),
    ),
);

const ScrollMediaGroup = Command.make(
  "ScrollMediaGroup",
  { args: { key: Schema.String, opening: Schema.Boolean } },
  ({ key, opening }) =>
    afterRender.pipe(
      Effect.andThen(
        Effect.sync(() => {
          const group = document.getElementById(key);
          const list = group?.parentElement;

          if (!group || !list) return;

          const offset =
            group.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientTop;

          if (opening || offset < 0) list.scrollTop += offset;
        }),
      ),
      Effect.as(Component.noop),
    ),
);

const STICK_TO_BOTTOM_PX = 160;
let previousScrollHeight = 0;

const ScrollThread = Command.make(
  "ScrollThread",
  { args: { force: Schema.Boolean } },
  ({ force }) =>
    afterRender.pipe(
      Effect.andThen(
        Effect.sync(() => {
          const el = document.getElementById(THREAD_ID);

          if (!el) return;

          if (force || previousScrollHeight - el.scrollTop - el.clientHeight < STICK_TO_BOTTOM_PX) {
            const plan = el
              .querySelector('article[data-role="assistant"]:last-of-type [data-plan-review]')
              ?.closest("section");

            const top = plan
              ? plan.getBoundingClientRect().top - el.getBoundingClientRect().top
              : 0;

            el.scrollTop = plan && !force ? el.scrollTop + Math.max(0, top - 28) : el.scrollHeight;
          }

          previousScrollHeight = el.scrollHeight;
        }),
      ),
      Effect.as(Component.noop),
    ),
);

const sendFrame = (event: ClientEvent) => SendFrame.make({ event });

const send = (text: string) =>
  AppDef.update(($) => {
    const trimmed = text.trim();
    const model = $.model;

    if (!trimmed || isLocked(model) || !Connection.guards.Connected(model.connection)) return model;

    if (trimmed.length > MAX_PROMPT) return $.evolve({ error: LENGTH_ERROR });

    const composerHandoff =
      model.history.length > 0 ? "none" : model.composerFocused ? "always" : "fine";

    return $.evolve({
      draft: "",
      error: null,
      sending: true,
      stopArmed: false,
      composerHandoff,
    }).run(
      sendFrame({ type: "send", text: trimmed, folder: targetFolder(model) }),
      ScrollThread.make({ force: true }),
      ArmStop.make(),
      FocusComposer.make({ when: "keep", wasFocused: model.composerFocused }),
    );
  });

export const update = AppDef.update({
  GotMe: ($, { me }) =>
    me.signedIn
      ? $.evolve({ session: Session.SignedIn(), connection: Connection.Connecting() })
      : $.evolve({
          session: Session.SignedOut({ configured: me.configured }),
          connection: Connection.Idle(),
          agent: null,
          partial: null,
          clock: emptyClock,
        }),
  FailedMe: ($) => $.evolve({ session: Session.Failed() }),
  ClickedRetryMe: ($) => $.evolve({ session: Session.Loading() }).run(FetchMe.make()),
  KeptSession: ($) => $.model,
  ConnectedSocket: ($) =>
    $.evolve({ connection: Connection.Connected(), attempts: 0, error: null }).run(
      FocusComposer.make({ when: "idle", wasFocused: $.model.composerFocused }),
    ),
  LostSocket: ($, { attempts }) =>
    $.evolve({
      connection: Connection.Lost(),
      attempts,
      partial: null,
      clock: discardPartial,
      sending: false,
      stopping: false,
    }).run(CheckMe.make()),
  ClickedRetryNow: ($) =>
    Connection.guards.Lost($.model.connection)
      ? $.evolve({ connection: Connection.Connecting() }).run(RetryNow.make())
      : $.model,
  ReceivedState: ($, { state }) =>
    $.evolve({
      agent: state,
      sending: (s) => s && !state.busy,
      stopping: (s) => s && state.busy,
      wait: (w) => (state.busy || $.model.sending ? w : null),
    }),
  ReceivedHistory: ($, { messages }) =>
    $.evolve({
      history: messages,
      partial: null,
      clock: messages.length === 0 ? emptyClock : discardPartial,
      synced: true,
      composerHandoff: "none",
    }).run(ScrollThread.make({ force: true })),
  ReceivedMessage: ($, { message: m, at }) =>
    $.evolve({
      history: (h) => [...h, m],
      partial: null,
      sending: false,
      clock: (c) => (m.role === "assistant" ? onMessage(c, $.model.history.length, at) : c),
      composerHandoff: (handoff) => (m.role === "assistant" ? "none" : handoff),
    }).run(ScrollThread.make({ force: false })),
  Ticked: ($, { at }) =>
    $.evolve({ wait: (w) => (isLocked($.model) ? { since: w?.since ?? at, now: at } : null) }),
  ReceivedPartial: ($, { content, at }) =>
    $.evolve({
      partial: content,
      clock: (c) => (content ? onPartial(c, content, at) : discardPartial(c)),
    }).run(ScrollThread.make({ force: false })),
  ReceivedError: ($, { message: error }) =>
    $.evolve({ error, sending: false, wait: (w) => (isBusy($.model) ? w : null) }),
  UpdatedDraft: ($, { value }) =>
    $.evolve({
      draft: value,
      error: (e) => (e === LENGTH_ERROR && value.trim().length <= MAX_PROMPT ? null : e),
    }),
  FocusedComposer: ($, { focused }) => $.evolve({ composerFocused: focused }),
  SubmittedDraft: ($) => $.combine(send($.model.draft)),
  ClickedStarter: ($, { text }) => $.combine(send(text)),
  ClickedStop: ($) =>
    !$.model.stopArmed || $.model.stopping
      ? $.model
      : $.evolve({ stopping: true }).run(
          sendFrame({ type: "stop" }),
          FocusComposer.make({ when: "keep", wasFocused: $.model.composerFocused }),
        ),
  ArmedStop: ($) => $.evolve({ stopArmed: true }),
  SentFrame: ($) => $.model,
  FailedFrame: ($, { error, unsent }) =>
    $.evolve({
      error,
      sending: false,
      stopping: false,
      draft: (d) => (d === "" && unsent !== null ? unsent : d),
    }),
  RestoredGroup: ($, { keys }) =>
    $.evolve({ expanded: (ks) => ks.filter((k) => !keys.includes(k)) }),
  ToggledStep: ($, { key }) => {
    const opening = !$.model.expanded.includes(key);

    const next = $.evolve({
      expanded: (ks) => (opening ? [...ks, key] : ks.filter((k) => k !== key)),
    });

    return key.startsWith("media.") ? next.run(ScrollMediaGroup.make({ key, opening })) : next;
  },
  ReceivedLibrary: ($, { library }) => $.evolve({ library }),
  ReceivedPlan: ($, { record, excluded }) => {
    const plan = record.plan.id;
    const previous = $.model.plans[plan];
    const restore = !previous && excluded.length > 0;

    const clear =
      record.plan.media &&
      record.status !== "proposed" &&
      (!previous || previous.status === "proposed");

    const next = $.evolve({
      plans: (ps) => ({ ...ps, [plan]: record }),
      expanded: (keys) =>
        restore
          ? selectMedia(keys, { plan, ids: excluded, selected: false })
          : clear
            ? keys.filter(
                (key) => !key.startsWith(`plan.${plan}.`) && !key.startsWith(`media.${plan}.`),
              )
            : keys,
    });

    return clear ? next.run(SaveSelection.make({ plan, ids: [] })) : next;
  },
  SelectedMedia: ($, change) => {
    const record = $.model.plans[change.plan];

    if (!record?.plan.media || record.status !== "proposed") return $.model;
    const expanded = selectMedia($.model.expanded, change);
    const keys = new Set(expanded);

    const ids = record.plan.changes.flatMap(({ id }) =>
      keys.has(exclusionKey(change.plan, id)) ? [id] : [],
    );

    return $.evolve({ expanded }).run(SaveSelection.make({ plan: change.plan, ids }));
  },
  ReceivedRule: ($, { rule }) => $.evolve({ rules: (rs) => ({ ...rs, [rule.id]: rule }) }),
  ReceivedRuleDeleted: ($, { id }) =>
    $.evolve({
      rules: (rs) => Object.fromEntries(Object.entries(rs).filter(([key]) => key !== id)),
    }),
  ReceivedRules: ($, { rules }) =>
    $.evolve({ rules: Object.fromEntries(rules.map((r) => [r.id, r])) }),
  ClickedRule: ($, { rule, action, preview }) =>
    $.run(sendFrame({ type: "rule", rule, action, preview })),
  ClickedApply: ($, { plan, exclude }) => $.run(sendFrame({ type: "apply", plan, exclude })),
  ClickedDiscard: ($, { plan }) => $.run(sendFrame({ type: "discard", plan })),
  ClickedStopRun: ($, { plan }) => $.run(sendFrame({ type: "stopRun", plan })),
  ClickedRetryRun: ($, { plan, operation, revision }) =>
    $.run(sendFrame({ type: "retry", plan, operation, revision })),
  ClickedUndoRun: ($, { plan }) => $.run(sendFrame({ type: "undo", plan })),
  ClickedNewThread: ($) => $.run(sendFrame({ type: "newThread" })),
  ToggledTree: ($) =>
    $.evolve({ treeOpen: !$.model.treeOpen }).run(
      FocusDrawer.make({ open: !$.model.treeOpen, node: $.model.treeFocus }),
    ),
  ClosedTree: ($) =>
    $.model.treeOpen
      ? $.evolve({ treeOpen: false }).run(FocusDrawer.make({ open: false, node: null }))
      : $.model,
  MovedInTree: ($, { id, key }) => $.run(MoveInTree.make({ id, key })),
  ToggledTreeNode: ($, { id }) =>
    $.evolve({
      treeExpanded: (ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]),
      treeFocus: id,
    }),
  RevealedFile: ($, { id }) =>
    $.evolve({ treeOpen: true, treeFocus: id }).run(ScrollTreeNode.make({ id })),
  OpenedPlayer: ($, { id, name }) => $.evolve({ player: { id, name } }),
  ClickedLinks: ($, { id }) =>
    $.evolve({ links: (ls) => ({ ...ls, [id]: { state: "loading" as const } }) }).run(
      FetchLinks.make({ id }),
    ),
  GotLinks: ($, { id, links }) =>
    $.evolve({ links: (ls) => ({ ...ls, [id]: { state: "done" as const, links } }) }),
  FailedLinks: ($, { id, message }) =>
    $.evolve({ links: (ls) => ({ ...ls, [id]: { state: "failed" as const, message } }) }),
  ClickedCopyLinks: ($, { id }) => {
    const entry = $.model.links[id];

    return entry?.state === "done"
      ? $.run(CopyText.make({ text: entry.links.join("\n") }))
      : $.model;
  },
  ClosedPlayer: ($) => $.evolve({ player: null }),
  FailedAvatar: ($) => $.evolve({ avatarFailed: true }),
  ClickedSignOut: ($) => $.run(SignOut.make()),
  ClickedDeleteData: ($) => $.evolve({ confirmingDelete: true }),
  CancelledDelete: ($) => $.evolve({ confirmingDelete: false }),
  ConfirmedDelete: ($) => $.evolve({ confirmingDelete: false }).run(DeleteData.make()),
  ClickedFeedback: ($, { kind, text, draft }) =>
    $.evolve({ feedback: { kind, text, status: "editing" as const, error: null, draft } }),
  ChoseFeedbackKind: ($, { kind }) =>
    $.evolve({ feedback: (f) => (f && f.status === "editing" ? { ...f, kind } : f) }),
  UpdatedFeedback: ($, { text }) =>
    $.evolve({ feedback: (f) => (f && f.status === "editing" ? { ...f, text, error: null } : f) }),
  SubmittedFeedback: ($) => {
    const f = $.model.feedback;
    const text = f ? feedbackText(f.text) : null;

    if (!f || f.status !== "editing" || text === null) return $.model;

    const draft = f.draft;

    return $.evolve({
      feedback: { ...f, status: "sending" as const, error: null },
      drafts: (ds) => (draft === null ? ds : { ...ds, [draft]: { state: "sending" as const } }),
    }).run(SendFeedback.make({ feedback: { kind: f.kind, text }, draft }));
  },
  SentFeedback: ($, { draft }) => {
    const showing = $.model.feedback?.status === "sending" && $.model.feedback.draft === draft;

    const next = $.evolve({
      feedback: (f) => (f && showing ? { ...f, status: "sent" as const } : f),
      drafts: (ds) => (draft === null ? ds : { ...ds, [draft]: { state: "sent" as const } }),
    });

    return next;
  },
  ClickedSendDraft: ($, { key, kind, text }) => {
    const trimmed = feedbackText(text);
    const state = $.model.drafts[key]?.state;

    if (trimmed === null || state === "sending" || state === "sent") return $.model;

    return $.evolve({ drafts: (ds) => ({ ...ds, [key]: { state: "sending" as const } }) }).run(
      SendDraft.make({ key, feedback: { kind, text: trimmed } }),
    );
  },
  SentDraft: ($, { key }) =>
    $.evolve({ drafts: (ds) => ({ ...ds, [key]: { state: "sent" as const } }) }),
  FailedDraft: ($, { key, message }) =>
    $.evolve({ drafts: (ds) => ({ ...ds, [key]: { state: "failed" as const, message } }) }),
  FailedFeedback: ($, { error, draft }) =>
    $.evolve({
      feedback: (f) =>
        f && f.status === "sending" && f.draft === draft
          ? { ...f, status: "editing" as const, error }
          : f,
      drafts: (ds) =>
        draft === null ? ds : { ...ds, [draft]: { state: "failed" as const, message: error } },
    }),
  ClosedFeedback: ($) => $.evolve({ feedback: null }),
});

export const initialModel: Model = {
  session: Session.Loading(),
  connection: Connection.Idle(),
  attempts: 0,
  agent: null,
  history: [],
  synced: false,
  partial: null,
  error: null,
  sending: false,
  stopping: false,
  stopArmed: true,
  draft: "",
  composerFocused: false,
  composerHandoff: "none",
  expanded: [],
  clock: emptyClock,
  wait: null,
  library: null,
  plans: {},
  rules: {},
  treeOpen: false,
  treeExpanded: [],
  treeFocus: null,
  avatarFailed: false,
  confirmingDelete: false,
  feedback: null,
  drafts: {},
  player: null,
  links: {},
};

export const init = AppDef.init(($) => $.set(initialModel).run(FetchMe.make()));

export const subscriptions = AppDef.subscriptions(({ model }) => [
  !Connection.guards.Idle(model.connection) && Subscription.make("agent", agentMessages),
  isLocked(model) &&
    Subscription.make(
      "waitTicks",
      Stream.tick(Duration.seconds(1)).pipe(Stream.map(() => Message.Ticked({ at: Date.now() }))),
    ),
]);
