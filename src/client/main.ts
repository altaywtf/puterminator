import { Context, Duration, Effect, Exit, Layer, Match, Option, Queue, Ref, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type { Folder } from "../shared/contract";
import {
  AgentState,
  ClientEvent,
  ClientFrame,
  ContentBlock,
  Feedback,
  feedbackText,
  Library,
  Me,
  MessageParam,
  ROOT_FOLDER,
  ServerFrame,
} from "../shared/contract";
import type { ServerEvent } from "../shared/contract";
import { PlanRecord, RuleRecord } from "../shared/actions";
import { DownloadLinksResponse } from "../shared/tools";
import { emptyClock, onMessage, onPartial, ThinkingClock } from "./thinking";

const CONNECT_TIMEOUT = Duration.seconds(8);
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
  player: Schema.NullOr(
    Schema.Struct({ id: Schema.Finite, name: Schema.String, src: Schema.NullOr(Schema.String), failed: Schema.Boolean }),
  ),
  links: Schema.Record(Schema.String, LinksState),
});

export type Model = typeof Model.Type;

const targetFolder = (model: Model): Folder => model.agent?.folder ?? ROOT_FOLDER;
export const isBusy = (model: Model) => model.agent?.busy === true;

/** Busy, or a send the server has not answered yet. */
export const isLocked = (model: Model) => model.sending || isBusy(model);

export const Message = UiSchema.TaggedEnum({
  GotMe: { me: Me },
  FailedMe: {},
  ClickedRetryMe: {},
  KeptSession: {},
  ConnectedSocket: {},
  FailedSocket: {},
  ClosedSocket: {},
  RetriedConnect: { attempts: Schema.Int },
  ReceivedState: { state: AgentState },
  ReceivedHistory: { messages: Schema.Array(MessageParam) },
  ReceivedMessage: { message: MessageParam, at: Schema.Finite },
  ReceivedPartial: { content: Schema.NullOr(Schema.Array(ContentBlock)), at: Schema.Finite },
  Ticked: { at: Schema.Finite },
  ReceivedError: { message: Schema.String },
  ReceivedLibrary: { library: Library },
  ReceivedPlan: { record: PlanRecord },
  ReceivedRule: { rule: RuleRecord },
  ReceivedRules: { rules: Schema.Array(RuleRecord) },
  ReceivedRuleDeleted: { id: Schema.String },
  ClickedRule: { rule: Schema.String, action: Schema.Literals(["approve", "pause", "resume", "delete"]), preview: Schema.String },
  ClickedApply: { plan: Schema.String, exclude: Schema.Array(Schema.String) },
  ClickedDiscard: { plan: Schema.String },
  ClickedStopRun: { plan: Schema.String },
  ClickedRetryRun: { plan: Schema.String },
  ClickedUndoRun: { plan: Schema.String },
  ClickedNewThread: {},
  ToggledTree: {},
  ClosedTree: {},
  ToggledTreeNode: { id: Schema.Finite },
  RevealedFile: { id: Schema.Finite },
  OpenedPlayer: { id: Schema.Finite, name: Schema.String },
  GotStream: { id: Schema.Finite, src: Schema.String },
  FailedStream: { id: Schema.Finite },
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
  ToggledStep: { key: Schema.String },
  ClickedSignOut: {},
  ClickedDeleteData: {},
  CancelledDelete: {},
  ConfirmedDelete: {},
  ClickedFeedback: { kind: Feedback.fields.kind, text: Schema.String, draft: Schema.NullOr(Schema.String) },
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

class AgentSocket extends Context.Service<AgentSocket, { readonly current: Ref.Ref<WebSocket | null> }>()("puterminator/AgentSocket") {
  static readonly layer = Layer.effect(AgentSocket, Effect.map(Ref.make<WebSocket | null>(null), (current) => ({ current })));
}

const agentUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/agent`;

const openSocket = Effect.callback<WebSocket, Error>((resume) => {
  const socket = new WebSocket(agentUrl());
  const onOpen = () => resume(Effect.succeed(socket));
  const onError = () => resume(Effect.fail(new Error("Could not reach the agent")));
  socket.addEventListener("open", onOpen, { once: true });
  socket.addEventListener("error", onError, { once: true });

  return Effect.sync(() => {
    socket.removeEventListener("open", onOpen);
    socket.removeEventListener("error", onError);
    socket.close();
  });
}).pipe(Effect.timeoutOrElse({ duration: CONNECT_TIMEOUT, orElse: () => Effect.fail(new Error("Agent connection timed out")) }));

const decodeServerFrame = Schema.decodeUnknownExit(ServerFrame);

const toMessage = (event: ServerEvent, at: number): Message =>
  Match.value(event).pipe(
    Match.discriminatorsExhaustive("type")({
      state: ({ state }) => Message.ReceivedState({ state }),
      history: ({ messages }) => Message.ReceivedHistory({ messages }),
      message: ({ message }) => Message.ReceivedMessage({ message, at }),
      partial: ({ content }) => Message.ReceivedPartial({ content, at }),
      error: ({ message }) => Message.ReceivedError({ message }),
      library: ({ library }) => Message.ReceivedLibrary({ library }),
      plan: ({ record }) => Message.ReceivedPlan({ record }),
      rule: ({ rule }) => Message.ReceivedRule({ rule }),
      rules: ({ rules }) => Message.ReceivedRules({ rules }),
      ruleDeleted: ({ id }) => Message.ReceivedRuleDeleted({ id }),
    }),
  );

const socketMessages = (socket: WebSocket) =>
  Stream.callback<Message>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onFrame = (event: MessageEvent) => {
          const exit = decodeServerFrame(event.data);

          if (Exit.isSuccess(exit)) Queue.offerUnsafe(queue, toMessage(exit.value, Date.now()));
          else if (import.meta.env.DEV) console.warn("dropped a malformed agent frame", exit.cause);
        };

        const onClose = () => {
          Queue.offerUnsafe(queue, Message.ClosedSocket());
          Queue.endUnsafe(queue);
        };

        socket.addEventListener("message", onFrame);
        socket.addEventListener("close", onClose);

        return { onFrame, onClose };
      }),
      ({ onFrame, onClose }) =>
        Effect.sync(() => {
          socket.removeEventListener("message", onFrame);
          socket.removeEventListener("close", onClose);
        }),
    ).pipe(Effect.flatMap(() => Effect.never)),
  );

const agentFrames = Stream.unwrap(
  Effect.gen(function* () {
    const { current } = yield* AgentSocket;

    return yield* Effect.acquireRelease(openSocket, (socket) => Ref.set(current, null).pipe(Effect.andThen(Effect.sync(() => socket.close())))).pipe(
      Effect.tap((socket) => Ref.set(current, socket)),
      Effect.map((socket) => Stream.concat(Stream.make(Message.ConnectedSocket()), socketMessages(socket))),
      Effect.orElseSucceed(() => Stream.make(Message.FailedSocket())),
    );
  }),
);

const encodeClientFrame = Schema.encodeSync(ClientFrame);

class SendFrame extends Command.Service<SendFrame>()("puterminator/SendFrame", { args: { event: ClientEvent }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { current } = yield* AgentSocket;

      return ({ event }) =>
        Ref.get(current).pipe(
          Effect.flatMap((socket) => (socket ? Effect.try(() => socket.send(encodeClientFrame(event))) : Effect.fail(new Error(NOT_CONNECTED)))),
          Effect.as(Message.SentFrame()),
          Effect.orElseSucceed(() => Message.FailedFrame({ error: NOT_CONNECTED, unsent: event.type === "send" ? event.text : null })),
        );
    }),
  );
}

export const AgentLayer = SendFrame.layer.pipe(Layer.provideMerge(AgentSocket.layer));

const decodeMe = Schema.decodeUnknownEffect(Me);

const getJson = (path: string) =>
  Effect.tryPromise(async () => {
    const response = await fetch(path, { headers: { accept: "application/json" } });

    if (!response.ok) throw new Error(`${path} returned ${response.status}`);

    const body: unknown = await response.json();

    return body;
  });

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

export const RetryConnect = Command.make("RetryConnect", { args: { attempts: Schema.Int } }, ({ attempts }) =>
  Effect.sleep(Duration.millis(Math.min(10_000, 1000 * 2 ** Math.max(0, attempts - 1)))).pipe(Effect.as(Message.RetriedConnect({ attempts }))),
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
    const res = yield* Effect.tryPromise(() => fetch("/auth/delete", { method: "POST" })).pipe(Effect.option);

    if (Option.isSome(res) && (res.value.ok || res.value.status === 401)) {
      yield* Effect.sync(() => location.reload());

      return Component.noop;
    }

    return Message.FailedFrame({
      error: Option.isSome(res) && res.value.status === 409 ? "wait for the reply or plan run to finish, then try again" : "couldn’t forget you; try again",
      unsent: null,
    });
  }),
);

const postFeedback = (feedback: Feedback) =>
  Effect.tryPromise(() =>
    fetch("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(feedback) }),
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

export const SendFeedback = Command.make("SendFeedback", { args: { feedback: Feedback, draft: Schema.NullOr(Schema.String) } }, ({ feedback, draft }) =>
  postFeedback(feedback).pipe(Effect.map((error) => (error === null ? Message.SentFeedback({ draft }) : Message.FailedFeedback({ error, draft })))),
);

export const SendDraft = Command.make("SendDraft", { args: { key: Schema.String, feedback: Feedback } }, ({ key, feedback }) =>
  postFeedback(feedback).pipe(Effect.map((message) => (message === null ? Message.SentDraft({ key }) : Message.FailedDraft({ key, message })))),
);

const ArmStop = Command.make("ArmStop", {}, () => Effect.sleep(Duration.millis(300)).pipe(Effect.as(Message.ArmedStop())));

const afterRender = Effect.callback<void>((resume) => {
  const frame = requestAnimationFrame(() => resume(Effect.void));

  return Effect.sync(() => cancelAnimationFrame(frame));
});

const finePointer = () => matchMedia("(pointer: fine)").matches;
const nothingFocused = () => document.activeElement === null || document.activeElement === document.body;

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
export const PLAYER_ID = "player";
export const PLAYER_CLOSE_ID = "player-close";
export const DELETE_CANCEL_ID = "delete-cancel";
export const FEEDBACK_TEXT_ID = "feedback-text";
export const FEEDBACK_CLOSE_ID = "feedback-close";

let lastFocus: Element | null = null;

if (typeof document !== "undefined")
  document.addEventListener("focusin", (e) => {
    if (e.target instanceof Element && !e.target.closest("[role=dialog]")) lastFocus = e.target;
  });

let beforeDialog: Element | null = null;

export const FocusDialog = Command.make("FocusDialog", { args: { focus: Schema.NullOr(Schema.String) } }, ({ focus }) =>
  Effect.sync(() => {
    if (focus !== null) {
      const menu = lastFocus?.closest("[popover]");

      beforeDialog = menu ? document.querySelector(`[popovertarget="${menu.id}"]`) : lastFocus;
    }
  }).pipe(
    Effect.andThen(afterRender),
    Effect.andThen(
      Effect.sync(() => {
        if (focus !== null) {
          document.getElementById(focus)?.focus({ preventScroll: true });
        } else {
          if (beforeDialog instanceof HTMLElement && beforeDialog.isConnected) beforeDialog.focus({ preventScroll: true });
          beforeDialog = null;
        }
      }),
    ),
    Effect.as(Component.noop),
  ),
);

const StreamResponse = Schema.Struct({ hls: Schema.String });

const FetchLinks = Command.make("FetchLinks", { args: { id: Schema.Finite } }, ({ id }) =>
  getJson(`/api/download-links/${id}`).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DownloadLinksResponse)),
    Effect.map((r) =>
      r.status === "done"
        ? Message.GotLinks({ id, links: r.links })
        : Message.FailedLinks({ id, message: r.status === "pending" ? "put.io is still making them. try again in a moment." : r.message }),
    ),
    Effect.orElseSucceed(() => Message.FailedLinks({ id, message: "couldn’t get the links from put.io. try again." })),
  ),
);

const CopyText = Command.make("CopyText", { args: { text: Schema.String } }, ({ text }) =>
  Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(Effect.ignore, Effect.as(Component.noop)),
);

const FetchStream = Command.make("FetchStream", { args: { id: Schema.Finite } }, ({ id }) =>
  getJson(`/api/files/${id}/stream`).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(StreamResponse)),
    Effect.map(({ hls }) => Message.GotStream({ id, src: hls })),
    Effect.orElseSucceed(() => Message.FailedStream({ id })),
  ),
);

const loadHls = (video: HTMLVideoElement, src: string) =>
  Effect.gen(function* () {
    const hasMediaSource = "MediaSource" in window || "ManagedMediaSource" in window;
    const Hls = hasMediaSource ? (yield* Effect.tryPromise(() => import("hls.js/light"))).default : null;

    if (Hls?.isSupported()) {
      const player = yield* Effect.acquireRelease(
        Effect.sync(() => new Hls()),
        (player) => Effect.sync(() => player.destroy()),
      );

      yield* Effect.callback<void, Error>((resume) => {
        player.on(Hls.Events.MANIFEST_PARSED, () => resume(Effect.void));
        player.on(Hls.Events.ERROR, (_event, data) => (data.fatal ? resume(Effect.fail(new Error(data.details))) : undefined));
        player.loadSource(src);
        player.attachMedia(video);
      });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      yield* Effect.callback<void, Error>((resume) => {
        video.addEventListener("loadedmetadata", () => resume(Effect.void), { once: true });
        video.addEventListener("error", () => resume(Effect.fail(new Error("media error"))), { once: true });
        video.src = src;
      });
    } else {
      return yield* Effect.fail(new Error("no HLS support"));
    }

    void video.play().catch(() => undefined);
  });


export const AttachHls = Mount.make("AttachHls", { args: { src: Schema.NullOr(Schema.String) } }, (video: HTMLVideoElement, { src }) =>
  (src === null ? Effect.never : loadHls(video, src)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
    Effect.andThen((ok) => (ok ? Effect.never : Effect.succeed(false))),
  ),
);

const ScrollTreeNode = Command.make("ScrollTreeNode", { args: { id: Schema.Finite } }, ({ id }) =>
  afterRender.pipe(
    Effect.andThen(
      Effect.sync(() => {
        const el = document.getElementById(treeNodeId(id));
        el?.scrollIntoView({ block: "center" });
        el?.focus({ preventScroll: true });
      }),
    ),
    Effect.as(Component.noop),
  ),
);

const STICK_TO_BOTTOM_PX = 160;
let previousScrollHeight = 0;

const ScrollThread = Command.make("ScrollThread", { args: { force: Schema.Boolean } }, ({ force }) =>
  afterRender.pipe(
    Effect.andThen(
      Effect.sync(() => {
        const el = document.getElementById(THREAD_ID);

        if (!el) return;

        if (force || previousScrollHeight - el.scrollTop - el.clientHeight < STICK_TO_BOTTOM_PX) el.scrollTop = el.scrollHeight;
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

    return $.evolve({ draft: "", error: null, sending: true, stopArmed: false }).run(
      sendFrame({ type: "send", text: trimmed, folder: targetFolder(model) }),
      ScrollThread.make({ force: true }),
      ArmStop.make(),
      FocusComposer.make({ when: "keep", wasFocused: model.composerFocused }),
    );
  });

const lost = AppDef.update(($) => {
  const attempts = $.model.attempts + 1;

  return $.evolve({ connection: Connection.Lost(), attempts, partial: null, sending: false, stopping: false }).run(
    RetryConnect.make({ attempts }),
    CheckMe.make(),
  );
});

export const update = AppDef.update({
  GotMe: ($, { me }) =>
    me.signedIn
      ? $.evolve({ session: Session.SignedIn(), connection: Connection.Connecting() })
      : $.evolve({ session: Session.SignedOut({ configured: me.configured }), connection: Connection.Idle(), agent: null, partial: null }),
  FailedMe: ($) => $.evolve({ session: Session.Failed() }),
  ClickedRetryMe: ($) => $.evolve({ session: Session.Loading() }).run(FetchMe.make()),
  KeptSession: ($) => $.model,
  ConnectedSocket: ($) =>
    $.evolve({ connection: Connection.Connected(), attempts: 0, error: null }).run(FocusComposer.make({ when: "idle", wasFocused: $.model.composerFocused })),
  FailedSocket: ($) => $.combine(lost),
  ClosedSocket: ($) => (Connection.guards.Connected($.model.connection) ? $.combine(lost) : $.model),
  RetriedConnect: ($, { attempts }) =>
    Connection.guards.Lost($.model.connection) && attempts === $.model.attempts ? $.evolve({ connection: Connection.Connecting() }) : $.model,
  ReceivedState: ($, { state }) =>
    $.evolve({
      agent: state,
      sending: (s) => s && !state.busy,
      stopping: (s) => s && state.busy,
      wait: (w) => (state.busy || $.model.sending ? w : null),
    }),
  ReceivedHistory: ($, { messages }) => $.evolve({ history: messages, partial: null, synced: true }).run(ScrollThread.make({ force: true })),
  ReceivedMessage: ($, { message: m, at }) =>
    $.evolve({
      history: (h) => [...h, m],
      partial: null,
      sending: false,
      clock: (c) => (m.role === "assistant" ? onMessage(c, $.model.history.length, at) : c),
    }).run(ScrollThread.make({ force: false })),
  Ticked: ($, { at }) => $.evolve({ wait: (w) => (isLocked($.model) ? { since: w?.since ?? at, now: at } : null) }),
  ReceivedPartial: ($, { content, at }) =>
    $.evolve({ partial: content, clock: (c) => (content ? onPartial(c, content, at) : c) }).run(ScrollThread.make({ force: false })),
  ReceivedError: ($, { message: error }) => $.evolve({ error, sending: false, wait: (w) => (isBusy($.model) ? w : null) }),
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
      : $.evolve({ stopping: true }).run(sendFrame({ type: "stop" }), FocusComposer.make({ when: "keep", wasFocused: $.model.composerFocused })),
  ArmedStop: ($) => $.evolve({ stopArmed: true }),
  SentFrame: ($) => $.model,
  FailedFrame: ($, { error, unsent }) =>
    $.evolve({ error, sending: false, stopping: false, draft: (d) => (d === "" && unsent !== null ? unsent : d) }),
  ToggledStep: ($, { key }) => $.evolve({ expanded: (ks) => (ks.includes(key) ? ks.filter((k) => k !== key) : [...ks, key]) }),
  ReceivedLibrary: ($, { library }) => $.evolve({ library }),
  ReceivedPlan: ($, { record }) => $.evolve({ plans: (ps) => ({ ...ps, [record.plan.id]: record }) }),
  ReceivedRule: ($, { rule }) => $.evolve({ rules: (rs) => ({ ...rs, [rule.id]: rule }) }),
  ReceivedRuleDeleted: ($, { id }) => $.evolve({ rules: (rs) => Object.fromEntries(Object.entries(rs).filter(([key]) => key !== id)) }),
  ReceivedRules: ($, { rules }) => $.evolve({ rules: Object.fromEntries(rules.map((r) => [r.id, r])) }),
  ClickedRule: ($, { rule, action, preview }) => $.run(sendFrame({ type: "rule", rule, action, preview })),
  ClickedApply: ($, { plan, exclude }) => $.run(sendFrame({ type: "apply", plan, exclude })),
  ClickedDiscard: ($, { plan }) => $.run(sendFrame({ type: "discard", plan })),
  ClickedStopRun: ($, { plan }) => $.run(sendFrame({ type: "stopRun", plan })),
  ClickedRetryRun: ($, { plan }) => $.run(sendFrame({ type: "retry", plan })),
  ClickedUndoRun: ($, { plan }) => $.run(sendFrame({ type: "undo", plan })),
  ClickedNewThread: ($) => $.run(sendFrame({ type: "newThread" })),
  ToggledTree: ($) => $.evolve({ treeOpen: (open) => !open }),
  ClosedTree: ($) => $.evolve({ treeOpen: false }),
  ToggledTreeNode: ($, { id }) =>
    $.evolve({ treeExpanded: (ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]), treeFocus: id }),
  RevealedFile: ($, { id }) => $.evolve({ treeOpen: true, treeFocus: id }).run(ScrollTreeNode.make({ id })),
  OpenedPlayer: ($, { id, name }) =>
    $.evolve({ player: { id, name, src: null, failed: false } }).run(FetchStream.make({ id }), FocusDialog.make({ focus: PLAYER_CLOSE_ID })),
  GotStream: ($, { id, src }) => ($.model.player?.id === id ? $.evolve({ player: (p) => (p ? { ...p, src } : p) }) : $.model),
  FailedStream: ($, { id }) => ($.model.player?.id === id ? $.evolve({ player: (p) => (p ? { ...p, failed: true } : p) }) : $.model),
  ClickedLinks: ($, { id }) => $.evolve({ links: (ls) => ({ ...ls, [id]: { state: "loading" as const } }) }).run(FetchLinks.make({ id })),
  GotLinks: ($, { id, links }) => $.evolve({ links: (ls) => ({ ...ls, [id]: { state: "done" as const, links } }) }),
  FailedLinks: ($, { id, message }) => $.evolve({ links: (ls) => ({ ...ls, [id]: { state: "failed" as const, message } }) }),
  ClickedCopyLinks: ($, { id }) => {
    const entry = $.model.links[id];

    return entry?.state === "done" ? $.run(CopyText.make({ text: entry.links.join("\n") })) : $.model;
  },
  ClosedPlayer: ($) => $.evolve({ player: null }).run(FocusDialog.make({ focus: null })),
  FailedAvatar: ($) => $.evolve({ avatarFailed: true }),
  ClickedSignOut: ($) => $.run(SignOut.make()),
  ClickedDeleteData: ($) => $.evolve({ confirmingDelete: true }).run(FocusDialog.make({ focus: DELETE_CANCEL_ID })),
  CancelledDelete: ($) => $.evolve({ confirmingDelete: false }).run(FocusDialog.make({ focus: null })),
  ConfirmedDelete: ($) => $.evolve({ confirmingDelete: false }).run(FocusDialog.make({ focus: null }), DeleteData.make()),
  ClickedFeedback: ($, { kind, text, draft }) =>
    $.evolve({ feedback: { kind, text, status: "editing" as const, error: null, draft } }).run(FocusDialog.make({ focus: FEEDBACK_TEXT_ID })),
  ChoseFeedbackKind: ($, { kind }) => $.evolve({ feedback: (f) => (f && f.status === "editing" ? { ...f, kind } : f) }),
  UpdatedFeedback: ($, { text }) => $.evolve({ feedback: (f) => (f && f.status === "editing" ? { ...f, text, error: null } : f) }),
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

    return showing ? next.run(FocusDialog.make({ focus: FEEDBACK_CLOSE_ID })) : next;
  },
  ClickedSendDraft: ($, { key, kind, text }) => {
    const trimmed = feedbackText(text);
    const state = $.model.drafts[key]?.state;

    if (trimmed === null || state === "sending" || state === "sent") return $.model;

    return $.evolve({ drafts: (ds) => ({ ...ds, [key]: { state: "sending" as const } }) }).run(SendDraft.make({ key, feedback: { kind, text: trimmed } }));
  },
  SentDraft: ($, { key }) => $.evolve({ drafts: (ds) => ({ ...ds, [key]: { state: "sent" as const } }) }),
  FailedDraft: ($, { key, message }) => $.evolve({ drafts: (ds) => ({ ...ds, [key]: { state: "failed" as const, message } }) }),
  FailedFeedback: ($, { error, draft }) =>
    $.evolve({
      feedback: (f) => (f && f.status === "sending" && f.draft === draft ? { ...f, status: "editing" as const, error } : f),
      drafts: (ds) => (draft === null ? ds : { ...ds, [draft]: { state: "failed" as const, message: error } }),
    }),
  ClosedFeedback: ($) => $.evolve({ feedback: null }).run(FocusDialog.make({ focus: null })),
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
  (Connection.guards.Connecting(model.connection) || Connection.guards.Connected(model.connection)) && Subscription.make("agentFrames", agentFrames),
  isLocked(model) && Subscription.make("waitTicks", Stream.tick(Duration.seconds(1)).pipe(Stream.map(() => Message.Ticked({ at: Date.now() })))),
]);
