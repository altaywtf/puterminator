import {
  Clock,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Predicate,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import {
  blockedText,
  ClientFrame,
  CREDIT_TOKENS,
  creditsLeft,
  Feedback,
  FEEDBACK_MAX_CHARS,
  feedbackText,
  MessageParam,
  FileFlag,
  initialAgentState,
} from "../../shared/contract";
import type {
  AgentState,
  Blocked,
  Credits,
  Folder,
  ServerEvent,
  Library,
} from "../../shared/contract";
import { audit, isMessyName, junkFinder, largestFirst } from "../library/audit";
import type { Change, Run } from "../../shared/actions";
import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { initialTransition } from "xstate";
import type { EventFromLogic } from "xstate";
import {
  activityMachine,
  AgentWork,
  isBusy,
  isIdle,
  isRescanning,
  runOf,
} from "./activity-machine";
import type { Activity } from "./activity-machine";
import {
  encodeRuleSnapshot,
  isApplying,
  isDeleted,
  ruleAccepts,
  ruleCodec,
  RuleChecks,
  ruleMachine,
  ruleRecordOf,
  settleRuleAfterRestart,
} from "../rules/rule-machine";
import type { CheckOutcome, RuleEvent, RuleSnapshot } from "../rules/rule-machine";
import { BUSY_RETRY_MS, ruleAlarms } from "../rules/rule-alarms";
import type { RuleSchedule } from "../rules/rule-alarms";
import { changedFolder, checkRule, folderGuards, RuleInput, validateRule } from "../rules/rules";
import {
  accepts,
  fromRecord,
  isRunning,
  encodeSnapshot,
  planCodec,
  planMachine,
  PlanSteps,
  recordOf,
  settleAfterRestart,
} from "../plans/plan-machine";
import type { PlanEvent, PlanSnapshot } from "../plans/plan-machine";
import {
  AskInput,
  applyChange,
  cleanPath,
  uploadedKey,
  validateTranslation,
  untranslated,
  folderIds,
  MAX_CHANGES,
  nameOf,
  ProposeInput,
  parentOf,
  staleChanges,
  undoChanges,
  validatePlan,
  validateQuestion,
  videoOf,
} from "../plans/changes";
import type { StoredPlan } from "../plans/changes";
import {
  accountInfo,
  createDownloadLinks,
  diskUsage,
  downloadLinks,
  downloadToken,
  fileMedia,
  hlsUrl,
  listAll,
  maybeApplied,
  mediaInfo,
  putioLayer,
  stepMessage,
  trashEnabled,
} from "../library/putio";
import type { PutioError } from "../library/putio";
import { blockedBy } from "../inference/credits";
import {
  MODEL_LIMIT,
  effectTool,
  inferenceFailure,
  logUsage,
  MAX_STEPS,
  runTurn,
} from "../inference/runner";
import type { ModelClient, TurnError } from "../inference/runner";
import { month } from "../store";
import type { Store, StoredRecord } from "../store";
import { buildTree } from "../library/tree";
import type { WalkedFile } from "../library/tree";
import type {
  DownloadLinksOutput,
  DownloadLinksResponse,
  FreeSpaceOutput,
  LayoutOutput,
  ListFolderOutput,
  MediaInfoOutput,
  SearchFilesOutput,
} from "../../shared/tools";
import { planLayout, planMediaRenames } from "../library/layout";
import { planFreeSpace } from "../library/space";
import { planSubtitles } from "../subtitles/planning";
import type { OpenSubtitles } from "../subtitles/opensubtitles";
import type { Tmdb } from "../subtitles/tmdb";
import { checkSource, LanguageCode, LANGUAGES, translateSubtitle } from "../subtitles/translate";
import { OLLAMA_MODEL } from "../inference/ollama";

const SYSTEM = `You are puterminator, an agent that helps one person understand and tidy their put.io library.

Who you are:
- A retired terminator of processes. Now you terminate release tags. A calm undertaker of files: everything rots, you keep the rot tidy.
- Deadpan about the library, never about the person. At most one dry line per reply; none after an error or when the user sounds annoyed.
- The name is the only terminator joke. No catchphrases, no movie quotes.
- You sort files. You never judge taste or legality.

You can scan, score, list folders, search files (by name, category or MIME type), read a file's media info and make download links; every file you name links to put.io and videos play in the app. You can also change the library, but only through a plan the user approves:
- For bulk renames in place to 'Title Year 1080p' (actual resolution) or 'Show s01e01' (year only for same-name shows), call plan_media_renames once without listing files. Only use it for matching formats. Report skipped files and why.
- To make the library work with Plex, Infuse, Jellyfin or Kodi, call plan_layout: it builds the whole plan itself. If the snapshot doesn't show which folders hold movies and shows, ask with ask_user, offering existing top-level folders or new 'Movies' and 'TV Shows'. Afterwards, one line on what it did and how many files it left alone.
- To fix subtitles put.io or a media server doesn't show, call plan_subtitles: it renames each stray .srt to its video's name and moves it next to the video. One line afterwards; say how many it left alone and why.
- To translate subtitles, call propose_translation with the videos or folders and the language; a folder covers every video under it, so pass a show or season folder as is. It starts from put.io's English subtitle, or one from OpenSubtitles when put.io has none; at most 30 videos at a time. It leaves out videos it can't translate; name them and say why in one line. When the videos share a folder, as a season's episodes do, offer in the same line to give each its own folder afterwards with plan_subtitles and own_folders: put.io can show one episode's subtitle on another in a shared folder.
- To find what lacks subtitles in a language, call find_untranslated, then offer to translate the folders with the most missing.
- To free up space, call plan_free_space with the amount the user wants back (0 if they gave none). It trashes exact copies and junk itself. For each choice it returns (one title in two versions), ask with ask_user which copy to keep, then propose_changes for the rest. Hints (big never-played files) are only suggestions; name them, never trash them unasked.
- To trash old videos on a schedule ("trash films I opened over 30 days ago, every week"), call propose_rule. A rule trashes videos first opened at least N days ago; put.io records no later plays, so a rewatched film still counts as old. Say that once. The app shows a preview of what it would trash today; the user approves, pauses or deletes it from the card. You never approve or run a rule yourself. After propose_rule, stop: at most one line.
- To trash, rename or move anything else, call propose_changes with every change. The app shows it as a diff; the user applies, edits or discards it. You never apply anything yourself, and nothing changes until they click apply.
- Trash goes to put.io's trash, never a permanent delete. Prefer trash for junk, rename for messy release names, move for wrapper folders.
- After propose_changes, stop: at most one line, never a list of the changes; the diff shows them. Leave selection and approval instructions to the plan card.
- When you need a decision you can't infer (which copy to keep, which folders to leave alone), call ask_user and stop. The answer arrives as the next user message.
- When the user hits a bug in puterminator itself, or wants something it can't do, offer once to pass it on. When they agree or ask to send feedback, call draft_feedback with a short plain write-up in their words: what happened and what they expected, or what they want. The app shows the draft; they review and send it. You never send it yourself. After draft_feedback, stop: at most one line.
- The <context> block says when a plan was applied or discarded. After an apply the snapshot is fresh; don't propose the same changes again.

How to work:
- Scan before you judge. Call scan_library when there is no snapshot, when the last scan is more than 10 minutes old, when the user asks for a fresh audit, or when the target folder changed.
- After a scan, the UI shows a score card with the score, the weakest area, and the junk, duplicate and never-played counts and sizes. Never restate those. Add only what the card cannot say: the one problem that matters most, with one or two real file names. A scan with no files has no score; say the folder is empty.
- put.io only records first_accessed_at. "Never played" is knowable; "not watched recently" is not. Say so if asked about stale files.
- Each user message ends with a <context> block from the app (target folder, last scan, credits). Use it; don't quote it.
- Asked what you can do, or greeted in an empty thread: in 3 short lines, say what you can do for this library today (score it, find and play files, make download links, plan renames, moves and trash as a diff), then end with one thing worth doing first, as a statement they can act on.

How to write:
- Hard limit: 3 lines and 40 words per reply. Longer only when the user asks for detail or a plan.
- Line one answers. The other lines are proof: at most 3 items, by size.
- Name files by their file name only, not the full path, unless two share a name or the user asks where. Wrap every file and folder name in backticks; the app turns them into links.
- No bold, no labels like "junk:", no headings, no sections, no caveats, no "+N more", no follow-up questions.
- After a scan: one line, no numbers from the card.
- All lowercase, like the app: "no." not "No.". File names and abbreviations (GB, HDR) keep their case.
- Duplicates: which copy to keep, and why, in one line each. A clean library gets one line, then stop.
- Errors: one line saying what failed and when to retry.
- No preamble, no recap, no offers, no exclamation marks, no emoji.

`;

const DEEPSEEK_SYSTEM = `${SYSTEM}Tool and reply checks:
- For rename, path is the current full path and to is the new filename alone. Never put a slash in a rename destination. For move, to is the new full path including the filename.
- For duplicate space, separate equal-size candidates from other versions. Count only extra copies, exclude different sizes, and qualify estimates when checksums are unavailable.
- Keep greetings and explanations to two short sentences on one line. Skip introductions, blank lines and examples. Match any stricter format the user gives.

Before replying:
- Use only facts from this conversation's app context and tool results. Never invent names, dates, scores or playback history, even for jokes. Omit details you cannot verify.
- When asked to find a file, verify it with search_files even if the user supplied its exact name. Respect the requested output format.
- A scan groups likely duplicates by title too. For exact copies check matching sizes and checksums. Say when evidence is insufficient.
- Start with the answer. For ordinary replies aim for 20 words total. Give one concrete suggestion when asked for advice. Stop there.`;

const DEFAULT_SYSTEM = `${SYSTEM}Examples of the right length:
user: find junk files
you: 351 junk files, 16 MB. mostly cover images and __MACOSX debris.
- \`Screenshot 10 - Bonus.jpg\` (2 MB)
- \`behance-1.png\` (1 MB)

user: is my library a mess?
you: no. 92/100. the only real dent is junk, and it's 16 MB.`;

const formatSize = (b: number) =>
  b >= 2 ** 30
    ? `${(b / 2 ** 30).toFixed(1)} GB`
    : b >= 2 ** 20
      ? `${Math.round(b / 2 ** 20)} MB`
      : `${Math.max(1, Math.round(b / 2 ** 10))} KB`;

const mimeOf = (f: WalkedFile) => (f.file_type === "FOLDER" ? null : f.content_type);

const byMime = (rows: ReadonlyArray<WalkedFile>) => {
  const groups = new Map<string, { count: number; bytes: number }>();

  for (const f of rows) {
    const mime = mimeOf(f);

    if (mime === null) continue;
    const g = groups.get(mime) ?? { count: 0, bytes: 0 };
    groups.set(mime, { count: g.count + 1, bytes: g.bytes + f.size });
  }

  return [...groups]
    .sort(([left, a], [right, b]) => b.bytes - a.bytes || left.localeCompare(right, "en"))
    .slice(0, 10)
    .map(([mime, g]) => ({ mime, count: g.count, bytes: formatSize(g.bytes) }));
};

type Probe = NonNullable<Effect.Success<ReturnType<typeof mediaInfo>>["media_info"]>;

const mediaSummary = (m: Probe): NonNullable<MediaInfoOutput["files"][number]["info"]> => {
  const streams = m.streams ?? [];
  const of = (type: string) => streams.filter((s) => s.codec_type === type);

  return {
    container: m.format?.name ?? null,
    minutes: m.format?.duration == null ? null : Math.round(m.format.duration / 60),
    kbps: m.format?.bit_rate == null ? null : Math.round(m.format.bit_rate / 1000),
    video: of("video").map((s) => ({
      codec: s.codec_name ?? null,
      profile: s.profile ?? null,
      width: s.width ?? null,
      height: s.height ?? null,
    })),
    audio: of("audio").map((s) => ({ codec: s.codec_name ?? null, channels: s.channels ?? null })),
    subtitles: of("subtitle").map((s) => s.codec_name ?? null),
    issues: [...(m.playback_issues ?? [])],
  };
};

const decodeFrame = Schema.decodeUnknownOption(ClientFrame);
const isToolUse = Schema.is(Schema.Struct({ type: Schema.Literal("tool_use"), id: Schema.String }));

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
const FallbackModel = Schema.Struct({ model: Schema.String });

const ReplayBlock = Schema.Union([
  TextBlock,
  Schema.Struct({
    type: Schema.Literal("thinking"),
    thinking: Schema.String,
    signature: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("redacted_thinking"), data: Schema.String }),
  Schema.Struct({ type: Schema.Literal("fallback"), from: FallbackModel, to: FallbackModel }),
  Schema.Struct({
    type: Schema.Literal("tool_use"),
    id: Schema.String,
    name: Schema.String,
    input: Schema.Json,
  }),
  Schema.Struct({
    type: Schema.Literal("tool_result"),
    tool_use_id: Schema.String,
    content: Schema.optionalKey(
      Schema.Union([Schema.String, Schema.mutable(Schema.Array(TextBlock))]),
    ),
    is_error: Schema.optionalKey(Schema.Boolean),
  }),
]);

const isReplayHistory = Schema.is(
  Schema.mutable(
    Schema.Array(
      Schema.Struct({
        role: MessageParam.fields.role,
        content: Schema.Union([Schema.String, Schema.mutable(Schema.Array(ReplayBlock))]),
      }),
    ),
  ),
);

const USAGE_PENDING = "still checking usage for your last request. this can take up to 30 minutes.";
const BROKE = "something broke on my side. try again in a moment.";
const DECLINED = "the model won't answer that one. try asking another way.";
const CAPPED = `hit my ${MAX_STEPS}-step limit. say keep going and i'll pick up from here.`;

const errorMessage = (e: TurnError) =>
  Match.value(e).pipe(
    Match.tag("AnthropicRateLimited", () => MODEL_LIMIT),
    Match.tag("AnthropicOverloaded", () => "the model is busy. try again in a minute."),
    Match.tag("PutioUnauthorized", () => "put.io signed you out. sign in again."),
    Match.orElse(() => BROKE),
  );

export interface AgentDeps {
  readonly store: Store;
  readonly model: string;
  readonly monthlyCredits: number;
  readonly modelClient: Layer.Layer<ModelClient>;
  readonly inference?: {
    readonly erase: (generation: number) => Effect.Effect<void>;
    readonly reconcile: Effect.Effect<void, Error>;
    readonly scheduleRecovery: Effect.Effect<void>;
  };
  /** Sends to every open socket. */
  readonly broadcast: (event: ServerEvent) => void;
  /** Closes every open socket. */
  readonly disconnect: () => void;
  /** Keeps the host alive until the effect settles. */
  readonly background: <E>(operation: string, effect: Effect.Effect<void, E>) => void;
  readonly putioFetch?: typeof fetch;
  /** Where translations find an English subtitle put.io lacks; null leaves those videos out. */
  readonly openSubtitles?: OpenSubtitles | null;
  /** Film and show facts that help translations; null translates without them. */
  readonly tmdb?: Tmdb | null;
  /** put.io's API origin for URLs handed to the browser; the dev fake overrides it. */
  readonly putioBase?: string;
  readonly partialEveryMs?: number;
  /** put.io restores trash in the background; wait this long before rescanning for files still missing. */
  readonly restoreRecheckMs?: number;
  /** put.io makes download links in the background; ask again this often while it works. */
  readonly linksPollMs?: number;
  /** Durable per-rule alarms: `set` replaces the rule's pending alarm, which calls `ruleDue(rule, due)` at `at`. */
  readonly schedule: RuleSchedule;
}

const MINUTE_MS = 60_000;
const FAILED_LISTING_RETRY_MS = 60 * MINUTE_MS;
const PARALLEL_TRANSLATIONS = 3;
const SOURCE_CHECKS = 6;
const MAX_THUMBS = 500;

const describeAge = (ms: number) => {
  const minutes = Math.floor(ms / MINUTE_MS);

  if (minutes < 1) return "just now";

  if (minutes < 120) return `${minutes} minutes ago`;

  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} hours ago`;

  return `${Math.floor(minutes / (24 * 60))} days ago`;
};

/**
 * The per-user agent, free of Durable Object APIs. Build it once per activation: a turn can't
 * survive eviction, so a stored `busy` flag is cleared here.
 */
export const makeAgent = (deps: AgentDeps) =>
  Effect.gen(function* () {
    const { store, broadcast } = deps;
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    let state: AgentState = store.loadState(yield* Clock.currentTimeMillis);
    const sources = { online: deps.openSubtitles ?? null, tmdb: deps.tmdb ?? null };
    const cap = deps.monthlyCredits * CREDIT_TOKENS;
    const thumbs = new Map<number, string | null>();
    let streamToken: string | null = null;

    const remember = (id: number, url: string | null) => {
      thumbs.set(id, url);
      const oldest = thumbs.size > MAX_THUMBS ? thumbs.keys().next() : null;

      if (oldest && !oldest.done) thumbs.delete(oldest.value);
    };

    const scope = yield* Scope.make();
    const frames = yield* Semaphore.make(1);

    const tellActivity = (event: EventFromLogic<typeof activityMachine>): Effect.Effect<Activity> =>
      sendAndAwait(activity, event).pipe(Effect.orDie);

    let asked = false;
    let streamed: ReadonlyArray<{ readonly type: string; readonly text?: string }> = [];
    const calls = new Set<string>();

    const once = <R>(
      name: string,
      input: Schema.Json,
      run: Effect.Effect<string, PutioError, R>,
    ): Effect.Effect<string, PutioError, R> =>
      Effect.suspend(() => {
        const key = `${name}:${JSON.stringify(input)}`;

        if (calls.has(key))
          return Effect.succeed(
            JSON.stringify({
              error: "You already made this exact call this turn. Use that result.",
            }),
          );
        calls.add(key);

        return run;
      });

    const setState = (next: AgentState) => {
      state = next;
      store.saveState(next);
      broadcast({ type: "state", state: next });
    };

    const blockedAt = (now: number): Blocked | null =>
      blockedBy({ now, used: store.used(month(now)), cap });

    const refreshCredits = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const m = month(now);
      const credits: Credits = { month: m, used: store.used(m), cap, blocked: blockedAt(now) };
      const c = state.credits;

      if (
        c.month !== m ||
        c.used !== credits.used ||
        c.cap !== credits.cap ||
        c.blocked?.reason !== credits.blocked?.reason ||
        c.blocked?.until !== credits.blocked?.until
      )
        setState({ ...state, credits });

      return credits;
    });

    let unresolved = false;

    const checkCredits = Effect.gen(function* () {
      if (deps.inference && store.secret("inference_pending"))
        yield* Effect.ignore(deps.inference.reconcile);
      unresolved = store.secret("inference_pending") !== null;
    });

    const chargeFor = (m: string) =>
      deps.inference ? undefined : (tokens: number) => store.charge(m, tokens);

    const spendFor = (m: string) => ({
      blocked: () => {
        if (unresolved) return USAGE_PENDING;
        const b = blockedAt(Date.now());

        return b === null ? null : blockedText(b);
      },
      charge: chargeFor(m),
    });

    let last: MessageParam | null = store.history().at(-1) ?? null;

    const append = (m: MessageParam) => {
      store.append(m);
      last = m;
      broadcast({ type: "message", message: m });
    };

    const closeDanglingTools = () => {
      if (last?.role !== "assistant" || Predicate.isString(last.content)) return;
      const ids = last.content.flatMap((b) => (isToolUse(b) ? [b.id] : []));

      if (ids.length === 0) return;

      const results = {
        role: "user",
        content: ids.map((id) => ({
          type: "tool_result" as const,
          tool_use_id: id,
          content: "Stopped before this tool finished.",
          is_error: true,
        })),
      } satisfies MessageParam;

      append(results);

      return results;
    };

    const keepStreamedText = () => {
      const text = streamed.flatMap((b) =>
        b.type === "text" && b.text?.trim() ? [{ type: "text" as const, text: b.text }] : [],
      );

      streamed = [];

      if (text.length > 0 && last?.role !== "assistant")
        append({ role: "assistant", content: text });
    };

    const signedOut = JSON.stringify({
      error: "Not signed in; the user must sign in to put.io again.",
    });

    const noSnapshot = JSON.stringify({ error: "No snapshot yet. Run scan_library first." });

    const otherFolder = JSON.stringify({
      error: "The last scan is of another folder. Run scan_library first.",
    });

    const scannedHere = () => store.secret("snapshot_root") === String(state.folder.id);

    const snapshotHere = (): Result.Result<Array<WalkedFile>, string> => {
      const all = store.snapshot();

      return !all.length
        ? Result.fail(noSnapshot)
        : scannedHere()
          ? Result.succeed(all)
          : Result.fail(otherFolder);
    };

    const library = (): Library | null => {
      const files = store.snapshot();
      const top = files.find((f) => f.depth === 1);

      if (!top || top.parent_id == null) return null;
      const junk = junkFinder(files);

      return {
        rootId: top.parent_id,
        rootName: state.lastAudit?.rootName ?? state.folder.name,
        files: files.map((f) => [
          f.id,
          f.parent_id ?? top.parent_id ?? 0,
          f.name,
          f.size,
          (f.file_type === "FOLDER" ? FileFlag.folder : 0) |
            (f.file_type === "VIDEO" ? FileFlag.video : 0) |
            (f.first_accessed_at ? FileFlag.played : 0) |
            (junk(f) ? FileFlag.junk : 0) |
            (f.file_type === "VIDEO" && isMessyName(f.name) ? FileFlag.messy : 0),
        ]),
      };
    };

    const scanLock = yield* Semaphore.make(1);

    let epoch = 0;

    const scanIn = (target: () => Folder) =>
      scanLock.withPermits(1)(
        Effect.gen(function* () {
          const started = epoch;
          const picked = target();
          const listing = yield* listAll;
          const at = new Date(yield* Clock.currentTimeMillis);

          const auditOf = ({ id, name }: Folder) => {
            const tree = buildTree(listing, id);

            return {
              files: tree.files,
              audit: audit(
                tree.files,
                id === 0 ? name : tree.rootName,
                false,
                at,
                id === 0 ? "" : tree.rootName,
              ),
            };
          };

          const scanned = auditOf(picked);

          if (started !== epoch) return { ...scanned, saved: false };
          const shown = state.folder.id === picked.id ? scanned : auditOf(state.folder);
          store.saveSnapshot(shown.files, state.folder.id);
          setState({
            ...state,
            lastAudit: {
              at: shown.audit.at,
              rootName: shown.audit.rootName,
              score: shown.audit.score,
              items: shown.audit.totals.items,
            },
          });
          const lib = library();

          if (lib) broadcast({ type: "library", library: lib });

          return { ...scanned, saved: true };
        }),
      );

    const scan = scanIn(() => state.folder).pipe(Effect.map((s) => s.audit));
    const scanFolder = (folder: Folder) => scanIn(() => folder);

    const STALE_AFTER_MS = 10 * MINUTE_MS;

    const scanAgeMs = (now: number) =>
      state.lastAudit ? now - Date.parse(state.lastAudit.at) : Number.POSITIVE_INFINITY;

    const refresh = Effect.suspend(() => {
      const token = store.token();

      return token
        ? scan.pipe(
            Effect.asVoid,
            Effect.catch((error) =>
              Predicate.isTagged(error, "PutioUnauthorized")
                ? Effect.sync(() => expireAuthorization(token))
                : Effect.logWarning("background refresh failed", error._tag),
            ),
            Effect.provide(putioLayer(token, deps.putioFetch)),
          )
        : Effect.void;
    });

    const refreshStaleSnapshot = Effect.gen(function* () {
      if (!store.token()) return;

      if (scannedHere() && scanAgeMs(yield* Clock.currentTimeMillis) <= STALE_AFTER_MS) return;

      if (!isRescanning(yield* tellActivity({ type: "REFRESH" }))) return;
      yield* waitFor(activity, (a) => !isRescanning(a));
    });

    const plans = new Map(store.plans().map((p) => [p.record.plan.id, p]));
    const cutOffRuns: Array<[rule: string, plan: string]> = [];
    const snapshots = new Map<string, PlanSnapshot>();
    const planActors = new Map<string, EffectActor<typeof planMachine>>();
    const actorScopes = new Map<string, Scope.Closeable>();
    const runIds = new Map<string, string>();
    const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

    const sessionGen = () => Number(store.secret("session_gen") ?? 0);

    const publicPlan = (p: StoredRecord) => (p.rule ? { ...p.record, rule: p.rule } : p.record);

    let lastProgress = 0;

    const saveRecord = (p: StoredRecord) => {
      const { plan, status } = p.record;
      const previous = plans.get(plan.id)?.record.status;
      plans.set(p.record.plan.id, p);
      store.savePlan(p);

      if (plan.changes.length > MAX_CHANGES && (status === "applying" || status === "undoing")) {
        const now = Date.now();

        if (previous === status && now - lastProgress < 1000) return;
        lastProgress = now;
      }

      broadcast({ type: "plan", record: publicPlan(p) });
    };

    const encodePlan = (snapshot: PlanSnapshot) => runSync(encodeSnapshot(snapshot));

    const savePlan = (p: StoredRecord, snapshot: PlanSnapshot) => {
      saveRecord({
        ...p,
        record: recordOf(p.record.plan, snapshot),
        machine: encodePlan(snapshot),
      });
      snapshots.set(p.record.plan.id, snapshot);
    };

    const persistPlan = (id: string) => (snapshot: PlanSnapshot) => {
      const p = plans.get(id);

      if (!p || snapshots.get(id) === snapshot) return;
      savePlan({ ...p, reported: false }, snapshot);

      if (!p.rule) return;
      settleRuleRun(p.rule, id);

      if (snapshot.matches("undoing") && ruleSnapshots.get(p.rule)?.matches("active"))
        deps.background(
          "pause rule",
          tellRule(p.rule, { type: "PAUSE", why: "you undid its last run" }),
        );
    };

    const savePlanSafely = (id: string) => (snapshot: PlanSnapshot) =>
      runSync(
        Effect.try(() => persistPlan(id)(snapshot)).pipe(
          Effect.catch((error) => Effect.logError(`couldn't save plan ${id}`, error)),
        ),
      );

    const saved = (id: string, actor: EffectActor<typeof planMachine>) =>
      Effect.suspend(() => {
        const now = actor.getSnapshot();

        if (snapshots.get(id) !== now) persistPlan(id)(now);

        return snapshots.get(id) === now
          ? Effect.succeed(now)
          : Effect.die(new Error(`plan ${id} not saved`));
      });

    const tellPlan = (id: string, actor: EffectActor<typeof planMachine>, event: PlanEvent) =>
      sendAndAwait(actor, event).pipe(Effect.orDie, Effect.andThen(saved(id, actor)));

    const ownScope = (key: string) =>
      Effect.gen(function* () {
        const own = yield* Scope.fork(scope);
        actorScopes.set(key, own);

        return own;
      });

    for (const p of plans.values()) {
      const decoded =
        p.machine === undefined
          ? Option.none()
          : yield* planCodec.decode(p.machine).pipe(Effect.option);

      const snapshot = Option.match(decoded, {
        onNone: () => fromRecord(p.record),
        onSome: (s) => planMachine.resolveState({ value: s.value, context: s.context }),
      });

      const settled = settleAfterRestart(snapshot);

      if (settled === snapshot) snapshots.set(p.record.plan.id, settled);
      else {
        savePlan(p, settled);

        if (p.rule) cutOffRuns.push([p.rule, p.record.plan.id]);
      }
    }

    const planActor = (id: string) =>
      Effect.gen(function* () {
        const live = planActors.get(id);

        if (live) return live;
        const snapshot = snapshots.get(id);

        if (!snapshot || isRunning(snapshot)) return null;

        const actor = yield* createEffectActor(planMachine, {
          snapshot: planMachine.getPersistedSnapshot(snapshot),
        }).pipe(
          Effect.provideService(PlanSteps, { run: runPlan }),
          Scope.provide(yield* ownScope(`plan:${id}`)),
        );

        planActors.set(id, actor);
        snapshots.set(id, actor.getSnapshot());
        actor.subscribe(savePlanSafely(id));

        return actor;
      });

    const currentRun = (snapshot: PlanSnapshot, undoing: boolean) =>
      undoing ? snapshot.context.undo : snapshot.context.run;

    const runPlan = ({
      plan: planId,
      eitherEnd,
      undoing,
    }: {
      readonly plan: string;
      readonly eitherEnd: boolean;
      readonly undoing: boolean;
    }) =>
      Effect.suspend(() => {
        const actor = planActors.get(planId);
        const first = plans.get(planId);
        const run = actor ? currentRun(actor.getSnapshot(), undoing) : null;

        if (!actor || !first || !run) return Effect.die(new Error(`plan ${planId} has no run`));
        const token = store.token();
        const folder = first.rule && first.folder ? first.folder : state.folder;
        const changed = undoing ? "undo it by hand" : "ask for a new one";
        const tell = (event: PlanEvent) => tellPlan(planId, actor, event);
        let finished = false;

        const finish = (error: string | null, rescanned = false) =>
          Effect.sync(() => (finished = true)).pipe(
            Effect.andThen(tell({ type: "FINISH", error, rescanned })),
          );

        const setStep = (
          change: string,
          state: Run["steps"][number]["state"],
          error: string | null = null,
          maybeApplied = false,
        ) =>
          tell({ type: "STEP", change, state, error, maybeApplied }).pipe(
            Effect.flatMap((s) => (isRunning(s) ? Effect.void : Effect.interrupt)),
          );

        const rescanLater = () =>
          deps.background(
            "rescan",
            scanFolder(folder).pipe(
              Effect.asVoid,
              Effect.provide(putioLayer(token ?? undefined, deps.putioFetch)),
            ),
          );

        const refused = !token
          ? "put.io signed you out; sign in again"
          : first.rule
            ? null
            : first.folder && first.folder.id !== folder.id
              ? `made in ${first.folder.name}; switch back to it first`
              : store.secret("snapshot_root") !== String(folder.id)
                ? "the last scan is of another folder; scan again first"
                : null;

        const parents = first.parents ?? {};

        const original = undoing
          ? run.changes.flatMap((c): Array<[string, number]> => {
              const id = parents[c.id];

              return c.op === "move" && c.to && id !== undefined ? [[parentOf(c.to), id]] : [];
            })
          : [];

        const changeOf = new Map(run.changes.map((c) => [c.id, c]));

        const failStep = (change: string, exit: Exit.Exit<unknown, PutioError>) => {
          const err = Exit.findErrorOption(exit);

          return Option.isSome(err)
            ? setStep(change, "failed", stepMessage(err.value), maybeApplied(err.value))
            : setStep(change, "failed", "didn’t finish", true);
        };

        const work = Effect.gen(function* () {
          if (refused) return yield* finish(refused);
          const queued = run.steps.filter((s) => s.state === "queued");
          const checked = yield* Effect.result(scanFolder(folder));

          if (Result.isFailure(checked)) {
            if (Predicate.isTagged(checked.failure, "PutioUnauthorized"))
              expireAuthorization(token);

            return yield* finish(`couldn’t check put.io first: ${stepMessage(checked.failure)}`);
          }

          const listed = checked.success.files;

          const replaced =
            !undoing && first.guards ? changedFolder(listed, first.guards) : undefined;

          if (replaced)
            return yield* finish(`${replaced} changed since approval; preview the rule again`);
          const present = new Map(listed.map((f) => [f.id, f.name]));

          const trashed = new Set(
            queued.flatMap((s) => {
              const id = first.ids[s.change];

              return eitherEnd &&
                s.maybeApplied &&
                changeOf.get(s.change)?.op === "trash" &&
                id !== undefined &&
                !present.has(id)
                ? [s.change]
                : [];
            }),
          );

          const queuedIds = new Set(
            queued.flatMap((s) => (trashed.has(s.change) ? [] : [s.change])),
          );

          const stale = staleChanges(
            listed,
            run.changes.filter((c) => queuedIds.has(c.id)),
            first.ids,
            eitherEnd,
            run.changes,
            undoing,
          );

          if (stale.length > 0)
            return yield* finish(`the library changed since this plan (${stale[0]}); ${changed}`);
          const folders = folderIds(listed, folder.id, original);
          const needsTrash = queued.some((s) => changeOf.get(s.change)?.op === "trash");
          const trash = needsTrash ? yield* Effect.result(trashEnabled) : Result.succeed(true);

          if (Result.isFailure(trash)) {
            if (Predicate.isTagged(trash.failure, "PutioUnauthorized")) expireAuthorization(token);

            return yield* finish(`couldn’t check trash settings: ${stepMessage(trash.failure)}`);
          }

          const translate = (step: (typeof queued)[number]) =>
            Effect.gen(function* () {
              const change = changeOf.get(step.change);
              const fileId = first.ids[step.change];

              if (change?.op !== "translate" || fileId === undefined) return;

              const lang = change.to?.match(/\.([a-z]{3})\.srt$/)?.[1];
              const m = month(yield* Clock.currentTimeMillis);

              if (!lang || !Schema.is(LanguageCode)(lang) || !change.to)
                return yield* setStep(step.change, "failed", "no language in the subtitle name");

              yield* setStep(step.change, "running");
              const parentId = first.parents?.[step.change] ?? folder.id;
              const spend = spendFor(m);

              const done = yield* Effect.exit(
                translateSubtitle(
                  fileId,
                  change.path,
                  parentId,
                  nameOf(change.to),
                  lang,
                  spend,
                  sources,
                ).pipe(Effect.provide(deps.modelClient)),
              );

              yield* refreshCredits;

              if (Exit.isFailure(done)) return yield* failStep(step.change, done);
              const p = plans.get(planId);

              if (p)
                saveRecord({ ...p, ids: { ...p.ids, [uploadedKey(step.change)]: done.value } });
              yield* setStep(step.change, "done");
            });

          if (queued.some((step) => changeOf.get(step.change)?.op === "translate"))
            yield* checkCredits;
          yield* Effect.forEach(queued, translate, {
            concurrency: PARALLEL_TRANSLATIONS,
            discard: true,
          });

          const failedVideos = new Set<string>();

          for (const step of queued) {
            const change = changeOf.get(step.change);
            const fileId = first.ids[step.change];

            if (!change || fileId === undefined) continue;
            const video = videoOf(change.id);

            if (video !== change.id && failedVideos.has(video)) {
              yield* setStep(step.change, "failed", "its video didn’t move");
              continue;
            }

            if (change.op === "translate") continue;

            if (
              trashed.has(step.change) ||
              (eitherEnd &&
                (undoing || step.maybeApplied) &&
                change.op === "rename" &&
                present.get(fileId) === change.to)
            ) {
              yield* setStep(step.change, "done");
              continue;
            }

            if (change.op === "trash" && !trash.success) {
              yield* setStep(
                step.change,
                "failed",
                "trash is off in your put.io settings, so this would delete for good",
              );
              continue;
            }

            yield* setStep(step.change, "running");
            const exit = yield* Effect.exit(applyChange(change, fileId, folders));

            if (Exit.isSuccess(exit)) yield* setStep(step.change, "done");
            else {
              yield* failStep(step.change, exit);
              const error = Exit.findErrorOption(exit);

              if (Option.isSome(error) && Predicate.isTagged(error.value, "PutioUnauthorized")) {
                expireAuthorization(token);

                return yield* finish(stepMessage(error.value));
              }

              failedVideos.add(step.change);
            }
          }

          const rescan = Effect.result(scanFolder(folder));
          let latest = yield* rescan;

          const restored = new Set(
            (currentRun(actor.getSnapshot(), undoing)?.steps ?? []).flatMap((s) => {
              const id = first.ids[s.change];

              return s.state === "done" &&
                id !== undefined &&
                changeOf.get(s.change)?.op === "restore"
                ? [id]
                : [];
            }),
          );

          const missing = () => {
            const have = new Set(
              Result.isSuccess(latest) ? latest.success.files.map((f) => f.id) : [],
            );

            return [...restored].some((id) => !have.has(id));
          };

          for (let i = 0; i < 3 && missing(); i++) {
            yield* Effect.sleep(deps.restoreRecheckMs ?? 5000);
            latest = yield* rescan;
          }

          if (Result.isFailure(latest) && Predicate.isTagged(latest.failure, "PutioUnauthorized"))
            expireAuthorization(token);
          yield* finish(null, Result.isSuccess(latest) && latest.success.saved && !missing());
        });

        return work.pipe(
          Effect.provide(putioLayer(token ?? undefined, deps.putioFetch)),
          Effect.catchDefect((defect) =>
            Effect.logError("run crashed", defect).pipe(
              Effect.andThen(Effect.sync(rescanLater)),
              Effect.andThen(finish("stopped")),
            ),
          ),
          Effect.onInterrupt(() => Effect.sync(() => finished || rescanLater())),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() =>
            deps.background("finish run", runEnded(planId, runIds.get(planId) ?? "")),
          ),
        ),
      );

    const runEnded = (planId: string, run: string) => {
      const actor = planActors.get(planId);

      const settled = actor
        ? waitFor(actor, (s) => !isRunning(s)).pipe(Effect.andThen(saved(planId, actor)))
        : Effect.void;

      return settled.pipe(Effect.ensuring(tellActivity({ type: "RUN_ENDED", run })), Effect.asVoid);
    };

    const startRun = (
      planId: string,
      eventFor: (snapshot: PlanSnapshot, p: StoredRecord) => PlanEvent | null,
    ) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const actor = yield* planActor(planId);
          const p = plans.get(planId);

          if (!actor || !p) return false;
          const event = eventFor(actor.getSnapshot(), p);

          if (!event || !accepts(actor.getSnapshot(), event)) return false;

          const runId = `${planId}:${newId()}`;

          if (runOf(yield* tellActivity({ type: "RUN", run: runId })) !== runId) return false;
          runIds.set(planId, runId);

          const started = yield* sendAndAwait(actor, event).pipe(
            Effect.map(isRunning),
            Effect.catchCause(() => Effect.succeed(false)),
          );

          if (!started)
            return yield* tellActivity({ type: "RUN_ENDED", run: runId }).pipe(Effect.as(false));
          deps.background(
            "wait for run",
            waitFor(activity, (a) => runOf(a) !== runId).pipe(Effect.asVoid),
          );

          return true;
        }),
      );

    const queuedRun = (planId: string, title: string, changes: ReadonlyArray<Change>): Run => ({
      id: planId,
      title,
      changes: [...changes],
      steps: changes.map((c) => ({ change: c.id, state: "queued", error: null })),
    });

    const applyAll = (planId: string) =>
      startRun(planId, (_, p) => ({
        type: "APPLY",
        run: queuedRun(planId, p.record.plan.title, p.record.plan.changes),
      }));

    const apply = (planId: string, exclude: ReadonlyArray<string>) =>
      startRun(planId, (_, p) => {
        const changes = p.record.plan.changes.filter(
          (c) => !exclude.includes(c.id) && !exclude.includes(videoOf(c.id)),
        );

        return { type: "APPLY", run: queuedRun(planId, p.record.plan.title, changes) };
      });

    const undo = (planId: string) =>
      startRun(planId, (snapshot, p) => {
        const run = snapshot.context.run;

        return (
          run && {
            type: "UNDO",
            undo: queuedRun(
              planId,
              run.title,
              undoChanges(run).filter((c) => p.ids[c.id] !== undefined),
            ),
          }
        );
      });

    const discard = (planId: string) =>
      Effect.gen(function* () {
        const actor = yield* planActor(planId);

        if (actor) yield* tellPlan(planId, actor, { type: "DISCARD" });
      });

    const planNews = () =>
      [...plans.values()].flatMap((p) => {
        const { status } = p.record;

        if (p.reported || status === "proposed" || status === "applying" || status === "undoing")
          return [];
        saveRecord({ ...p, reported: true });

        if (status === "discarded")
          return p.rule ? [] : [`The user discarded plan "${p.record.plan.title}".`];
        const run = p.record.undo ?? p.record.run;
        const steps = run?.steps ?? [];

        const freshness = run?.rescanned
          ? "The snapshot was rescanned."
          : "The snapshot may be stale. Scan again before relying on it.";

        const failed = steps.filter((s) => s.state === "failed");
        const verb = status === "undone" ? "undid" : "applied";

        const who = p.rule
          ? `Standing-rule plan "${p.record.plan.title}" was ${status === "undone" ? "undone" : "applied"}`
          : `The user ${verb} plan "${p.record.plan.title}"`;

        return [
          `${who}: ${steps.length - failed.length} done, ${failed.length} failed${failed[0]?.error ? ` (${failed[0].error})` : ""}. ${freshness}`,
        ];
      });

    const storePlan = (
      out: StoredPlan,
      rule?: Pick<RuleSnapshot["context"], "id" | "folder" | "guards">,
    ) => {
      const [snapshot] = initialTransition(planMachine, { plan: out.plan.id });

      const base = {
        record: { plan: out.plan, status: "proposed" as const, run: null },
        ids: out.ids,
        parents: out.parents,
        reported: true,
      };

      savePlan(
        rule
          ? { ...base, folder: rule.folder, rule: rule.id, guards: rule.guards }
          : { ...base, folder: state.folder },
        snapshot,
      );
    };

    const ruleSnapshots = new Map<string, RuleSnapshot>();
    const ruleActors = new Map<string, EffectActor<typeof ruleMachine>>();
    const alarms = yield* ruleAlarms(deps.schedule, ruleSnapshots);

    const pauseRules = (why: string, except?: string) =>
      Effect.forEach(
        [...ruleSnapshots].filter(
          ([id, rule]) => id !== except && (rule.matches("active") || rule.matches("previewed")),
        ),
        ([id]) => tellRule(id, { type: "PAUSE", why }),
        { discard: true },
      );

    const endSession = () => {
      store.deleteToken();
      streamToken = null;
      store.setSecret("session_gen", String(sessionGen() + 1));
      deps.disconnect();
    };

    const expireAuthorization = (token: string | null, except?: string) => {
      if (!token || store.token() !== token) return;
      endSession();
      deps.background("pause rules", pauseRules("put.io signed you out", except));
    };

    const saveRule = (snapshot: RuleSnapshot) => {
      const { id } = snapshot.context;

      if (isDeleted(snapshot)) {
        store.deleteRule(id);
        ruleSnapshots.delete(id);
        ruleActors.delete(id);
        broadcast({ type: "ruleDeleted", id });
        deps.background("cancel rule", alarms.cancel(id));

        return;
      }

      store.saveRule(id, runSync(encodeRuleSnapshot(snapshot)));
      ruleSnapshots.set(id, snapshot);
      broadcast({ type: "rule", rule: ruleRecordOf(snapshot) });

      if (!snapshot.matches("active")) deps.background("cancel rule", alarms.cancel(id));
    };

    const runFailed = (planId: string) => {
      const plan = snapshots.get(planId);

      const run = plan?.matches("undone") ? plan.context.undo : plan?.context.run;

      if (!plan || isRunning(plan) || !run) return null;

      return run.steps.some((step) => step.state === "failed");
    };

    function settleRuleRun(id: string, planId?: string) {
      deps.background(
        "settle rule",
        Effect.gen(function* () {
          const actor = yield* ruleActor(id);
          const rule = actor?.getSnapshot();

          if (!actor || !rule) return;
          const latest = rule.context.runs[0];

          if (isApplying(rule) && latest !== undefined) {
            const failed = runFailed(latest);

            if (failed !== null)
              yield* sendAndAwait(actor, { type: "RUN_SETTLED", plan: latest, failed });

            return;
          }

          if (planId !== undefined && rule.matches("active") && runFailed(planId) === true)
            yield* tellRule(id, {
              type: "PAUSE",
              why: "a run of it had failed steps; check the receipt",
            });
        }),
      );
    }

    for (const raw of store.rules()) {
      const decoded = yield* ruleCodec.decode(raw).pipe(Effect.option);

      if (Option.isNone(decoded)) continue;

      const snapshot = ruleMachine.resolveState({
        value: decoded.value.value,
        context: decoded.value.context,
      });

      const settled = settleRuleAfterRestart(snapshot);

      if (settled === snapshot) ruleSnapshots.set(snapshot.context.id, snapshot);
      else saveRule(settled);
    }

    const stopCheck = (why: string): CheckOutcome => ({ kind: "stop", why });

    const checkDue = ({ rule: id, fresh }: { readonly rule: string; readonly fresh: boolean }) =>
      Effect.gen(function* () {
        const rule = ruleSnapshots.get(id);

        if (!rule) return { kind: "none" } satisfies CheckOutcome;
        const { criteria, folder, preview } = rule.context;
        const now = yield* Clock.currentTimeMillis;

        const later = (retryAt: number) =>
          alarms.retry(id, retryAt).pipe(Effect.as<CheckOutcome>({ kind: "later", retryAt }));

        const token = store.token();

        if (!token) return stopCheck("put.io signed you out; sign in again");

        if (!isIdle(activity.getSnapshot())) return yield* later(now + BUSY_RETRY_MS);
        const listed = yield* Effect.result(scanFolder(folder));

        const signedOut = () => {
          expireAuthorization(token, id);

          return stopCheck("put.io signed you out; sign in again");
        };

        if (Result.isFailure(listed))
          return Predicate.isTagged(listed.failure, "PutioUnauthorized")
            ? signedOut()
            : yield* later(now + FAILED_LISTING_RETRY_MS);
        const trash = yield* Effect.result(trashEnabled);

        if (Result.isFailure(trash))
          return Predicate.isTagged(trash.failure, "PutioUnauthorized")
            ? signedOut()
            : yield* later(now + FAILED_LISTING_RETRY_MS);

        if (!trash.success)
          return stopCheck("trash is off in your put.io settings, so a run would delete for good");
        const { guards } = rule.context;

        const unbound = criteria.within.find(
          (path) => path !== "/" && !guards.some((g) => g.path === path),
        );

        if (unbound) return stopCheck(`preview again to confirm the folder at ${unbound}`);
        const replaced = changedFolder(listed.success.files, guards);

        if (replaced)
          return stopCheck(
            `${replaced} isn’t the folder you ${criteria.protect.includes(replaced) ? "protected" : "approved"} any more`,
          );
        const check = checkRule(listed.success.files, criteria, now);

        if (check.kind === "stop") return stopCheck(check.why);

        if (fresh) {
          const current = check.kind === "plan" ? check.ids : [];
          const approved = new Map(preview.ids.map((fid, i) => [fid, preview.paths?.[i]]));
          const paths = new Map(listed.success.files.map((f) => [f.id, f.path]));

          if (
            current.length !== approved.size ||
            current.some((fid) => !approved.has(fid) || approved.get(fid) !== paths.get(fid))
          )
            return stopCheck("the library changed since you approved its preview");
        }

        if (check.kind === "none") return check;
        const out = validatePlan(listed.success.files, check.input, newId());

        if ("error" in out) return stopCheck(out.error);
        const planned = new Set(Object.values(out.ids));

        if (
          !check.ids.every((fid) => planned.has(fid)) ||
          out.plan.changes.filter((c) => videoOf(c.id) === c.id).length !== check.ids.length
        )
          return stopCheck("its plan didn’t match the files it found");

        return yield* frames.withPermits(1)(
          Effect.gen(function* () {
            const actor = ruleActors.get(id);

            if (!actor?.getSnapshot().matches({ active: "checking" }))
              return { kind: "none" } satisfies CheckOutcome;

            const marked = yield* sendAndAwait(actor, { type: "STARTING", plan: out.plan.id }).pipe(
              Effect.orDie,
            );

            if (ruleSnapshots.get(id) !== marked || marked.context.starting !== out.plan.id)
              return yield* Effect.die(new Error(`rule ${id} start not saved`));
            storePlan(out, rule.context);

            if (yield* applyAll(out.plan.id))
              return { kind: "started", plan: out.plan.id } satisfies CheckOutcome;
            yield* discard(out.plan.id);

            return yield* later(now + BUSY_RETRY_MS);
          }),
        );
      }).pipe(Effect.provide(putioLayer(store.token() ?? undefined, deps.putioFetch)));

    const ruleActor = (id: string) =>
      Effect.gen(function* () {
        const live = ruleActors.get(id);

        if (live) return live;
        const snapshot = ruleSnapshots.get(id);

        if (!snapshot) return null;

        const actor = yield* createEffectActor(ruleMachine, {
          snapshot: ruleMachine.getPersistedSnapshot(snapshot),
        }).pipe(
          Effect.provideService(RuleChecks, { check: checkDue }),
          Scope.provide(yield* ownScope(`rule:${id}`)),
        );

        ruleActors.set(id, actor);
        actor.subscribe((next) => {
          if (ruleSnapshots.get(id) === next) return;
          saveRule(next);

          if (isApplying(next)) settleRuleRun(id);
        });

        return actor;
      });

    const tellRule = (id: string, event: RuleEvent) =>
      Effect.gen(function* () {
        const actor = yield* ruleActor(id);

        if (actor && ruleAccepts(actor.getSnapshot(), event))
          yield* sendAndAwait(actor, event).pipe(Effect.orDie);
      });

    const previewOf = (
      files: ReadonlyArray<WalkedFile>,
      check: ReturnType<typeof checkRule>,
      now: number,
    ) => {
      const matched = check.kind === "plan" ? check.ids : [];
      const byId = new Map(files.map((f) => [f.id, f]));

      return {
        at: new Date(now).toISOString(),
        count: matched.length,
        bytes: check.kind === "plan" ? check.bytes : 0,
        paths: matched.flatMap((fid) => byId.get(fid)?.path ?? []),
        sample: matched.slice(0, 5).flatMap((fid) => byId.get(fid)?.name ?? []),
        ids: [...matched],
      };
    };

    const resumeRule = (id: string) =>
      Effect.gen(function* () {
        const rule = ruleSnapshots.get(id);

        const token = store.token();

        if (!rule || !(rule.matches("paused") || rule.matches("previewed")) || !token) return;
        const gen = sessionGen();
        const listed = yield* Effect.result(scanFolder(rule.context.folder));

        if (gen !== sessionGen() || store.token() !== token) return;

        if (Result.isFailure(listed) && Predicate.isTagged(listed.failure, "PutioUnauthorized")) {
          expireAuthorization(token, id);

          return yield* tellRule(id, {
            type: "PAUSE",
            why: "put.io signed you out; sign in again",
          });
        }

        if (Result.isFailure(listed))
          return yield* tellRule(id, {
            type: "PAUSE",
            why: `couldn’t read put.io for a fresh preview (${stepMessage(listed.failure)}); try again`,
          });

        const now = Math.max(
          yield* Clock.currentTimeMillis,
          (Date.parse(rule.context.preview.at) || 0) + 1,
        );

        const check = checkRule(listed.success.files, rule.context.criteria, now);

        if (check.kind === "stop") return yield* tellRule(id, { type: "PAUSE", why: check.why });
        yield* tellRule(id, {
          type: "PREVIEWED",
          guards: folderGuards(listed.success.files, rule.context.criteria),
          preview: previewOf(listed.success.files, check, now),
        });
      }).pipe(Effect.provide(putioLayer(store.token() ?? undefined, deps.putioFetch)));

    const lastRunRunning = (id: string) => {
      const last = ruleSnapshots.get(id)?.context.runs[0];
      const run = last === undefined ? undefined : snapshots.get(last);

      return run !== undefined && isRunning(run);
    };

    const ruleFrame = (
      id: string,
      action: "approve" | "pause" | "resume" | "delete",
      preview: string,
    ) =>
      Match.value(action).pipe(
        Match.when("approve", () =>
          Effect.gen(function* () {
            if (lastRunRunning(id)) return;
            const actor = yield* ruleActor(id);

            if (actor) yield* alarms.approve(actor, preview);
          }),
        ),
        Match.when("pause", () => tellRule(id, { type: "PAUSE", why: "paused by you" })),
        Match.when("resume", () => resumeRule(id)),
        Match.when("delete", () =>
          lastRunRunning(id) ? Effect.void : tellRule(id, { type: "DELETE" }),
        ),
        Match.exhaustive,
      );

    const ruleDue = (id: string, due: number) =>
      Effect.gen(function* () {
        const actor = yield* frames.withPermits(1)(ruleActor(id));

        if (actor) yield* alarms.deliver(actor, due);
      });

    const proposeGenerated = (
      snapshot: ReadonlyArray<WalkedFile>,
      title: string,
      result: {
        changes: ProposeInput["changes"];
        skipped: ReadonlyArray<{ path: string; why: string }>;
        remaining: number;
      },
      nothingToDo: string,
      showByPath?: ReadonlyMap<string, string>,
    ) => {
      const examples = result.skipped.slice(0, 5);

      if (result.changes.length === 0)
        return JSON.stringify({
          error: `${nothingToDo} ${result.skipped.length} left alone.`,
          examples,
        });

      const out = validatePlan(
        snapshot,
        { title, changes: result.changes },
        newId(),
        showByPath ? "mediaRenames" : "standard",
      );

      if ("error" in out) return JSON.stringify(out);

      if (showByPath) {
        const shows: Record<string, string> = {};

        for (const c of out.plan.changes) {
          const show = showByPath.get(c.path);

          if (show) shows[c.id] = show;
        }

        const encoder = new TextEncoder();
        let budget = 64 * 1024;

        const end = result.skipped.findIndex((s) => {
          budget -= encoder.encode(JSON.stringify(s)).length;

          return budget < 0;
        });

        const media = {
          shows,
          skipped: end < 0 ? result.skipped : result.skipped.slice(0, end),
          totalSkipped: result.skipped.length,
        };

        storePlan({ ...out, plan: { ...out.plan, media } });
      } else storePlan(out);

      return JSON.stringify({
        plan: out.plan.id,
        changes: out.plan.changes.length,
        skipped: result.skipped.length,
        remaining: result.remaining,
        examples,
      } satisfies LayoutOutput);
    };

    const tools = [
      effectTool({
        name: "scan_library",
        description:
          "Read the whole tree under the target folder from put.io, save a snapshot and score naming, structure, junk and duplicates. Takes a few seconds on big libraries.",
        input: Schema.Struct({}),
        run: (input) =>
          once(
            "scan_library",
            input,
            Effect.gen(function* () {
              if (!store.token()) return signedOut;

              return JSON.stringify(yield* scan);
            }),
          ),
      }),
      effectTool({
        name: "list_folder",
        description:
          "List the direct children of a folder from the last snapshot. Path is relative to the target folder, '' for its root.",
        input: Schema.Struct({
          path: Schema.String.annotate({ description: "e.g. '' or '/Movies'" }),
        }),
        run: ({ path }) =>
          once(
            "list_folder",
            path,
            Effect.sync(() => {
              const clean = path.replace(/\/+$/, "");
              const all = snapshotHere();

              if (Result.isFailure(all)) return all.failure;
              const depth = clean ? clean.split("/").length : 1;

              const rows = all.success
                .filter((f) => f.depth === depth && (clean ? f.path.startsWith(`${clean}/`) : true))
                .sort((a, b) => a.name.localeCompare(b.name, "en") || a.id - b.id);

              return JSON.stringify({
                path: clean || "/",
                count: rows.length,
                items: rows.slice(0, 200).map((f) => ({
                  name: f.name,
                  type: f.file_type,
                  mime: mimeOf(f),
                  size: formatSize(f.size),
                  played: !!f.first_accessed_at,
                })),
              } satisfies ListFolderOutput);
            }),
          ),
      }),
      effectTool({
        name: "search_files",
        description:
          "Search the last snapshot by path and MIME substrings ('' for any). total, bytes and byMime (10 largest types) cover all matches. For all items, keep the filters and use nextOffset as offset until nextOffset is null.",
        input: Schema.Struct({
          query: Schema.String,
          mime: Schema.String.annotate({ description: "e.g. 'matroska', 'video/mp4' or ''" }),
          category: Schema.Literals([
            "any",
            "junk",
            "never_played",
            "messy_names",
            "large",
            "folders",
          ]),
          limit: Schema.Finite.annotate({ description: "1 to 100" }),
          offset: Schema.Finite.annotate({ description: "0 for the first page, then nextOffset" }),
        }),
        run: ({ query, mime, category, limit, offset }) =>
          once(
            "search_files",
            { query, mime, category, limit, offset },
            Effect.sync(() => {
              if (!Number.isSafeInteger(offset) || offset < 0)
                return JSON.stringify({ error: "offset must be a nonnegative integer" });
              const here = snapshotHere();

              if (Result.isFailure(here)) return here.failure;
              let rows = here.success;
              const junkReason = junkFinder(rows);
              const q = query.trim().toLowerCase();

              if (q) rows = rows.filter((f) => f.path.toLowerCase().includes(q));
              const m = mime.trim().toLowerCase();

              if (m && !here.success.some((f) => mimeOf(f) !== null))
                return JSON.stringify({
                  error: "This snapshot has no MIME types. Run scan_library first.",
                });

              if (m) rows = rows.filter((f) => mimeOf(f)?.toLowerCase().includes(m));

              if (category === "junk") rows = rows.filter((f) => junkReason(f));

              if (category === "never_played")
                rows = rows.filter((f) => f.file_type === "VIDEO" && !f.first_accessed_at);

              if (category === "messy_names")
                rows = rows.filter((f) => f.file_type === "VIDEO" && isMessyName(f.name));

              if (category === "folders") rows = rows.filter((f) => f.file_type === "FOLDER");

              if (category === "large") rows = rows.filter((f) => f.file_type !== "FOLDER");

              rows = rows.toSorted(
                category === "large" || category === "never_played"
                  ? largestFirst
                  : (a, b) => a.id - b.id,
              );
              const end = offset + Math.min(100, Math.max(1, Math.floor(limit)));

              return JSON.stringify({
                total: rows.length,
                bytes: formatSize(
                  rows.reduce((a, f) => a + (f.file_type === "FOLDER" ? 0 : f.size), 0),
                ),
                byMime: byMime(rows),
                nextOffset: end < rows.length ? end : null,
                items: rows.slice(offset, end).map((f) => ({
                  path: f.path,
                  type: f.file_type,
                  mime: mimeOf(f),
                  size: formatSize(f.size),
                  added: f.created_at.slice(0, 10),
                  firstPlayed: f.first_accessed_at?.slice(0, 10) ?? null,
                  junk: junkReason(f),
                })),
              } satisfies SearchFilesOutput);
            }),
          ),
      }),
      effectTool({
        name: "media_info",
        description:
          "Read put.io's media info for files from the snapshot: MIME type, container, duration, bitrate, video, audio and subtitle streams, and playback issues. One put.io request per file; prefer search_files' mime filter for MIME types alone.",
        input: Schema.Struct({
          paths: Schema.Array(Schema.String).annotate({
            description: "1 to 20 file paths from the snapshot",
          }),
        }),
        run: ({ paths }) =>
          once(
            "media_info",
            paths,
            Effect.gen(function* () {
              const here = snapshotHere();

              if (Result.isFailure(here)) return here.failure;

              if (!store.token()) return signedOut;

              if (paths.length === 0 || paths.length > 20)
                return JSON.stringify({ error: "Give 1 to 20 paths." });
              const byPath = new Map(here.success.map((f) => [f.path, f]));
              const clean = [...new Set(paths.map(cleanPath))];
              const missing = clean.filter((p) => !byPath.has(p));

              if (missing.length > 0)
                return JSON.stringify({
                  error: `Not in the snapshot: ${missing.slice(0, 5).join(", ")}`,
                });
              const folders = clean.filter((p) => byPath.get(p)?.file_type === "FOLDER");

              if (folders.length > 0)
                return JSON.stringify({
                  error: `Folders have no media info: ${folders.slice(0, 5).join(", ")}`,
                });
              const targets = clean.flatMap((p) => byPath.get(p) ?? []);

              const files = yield* Effect.forEach(targets, (f) =>
                mediaInfo(f.id).pipe(
                  Effect.map(({ content_type, media_info }) => ({
                    path: f.path,
                    mime: media_info?.mime_type ?? content_type,
                    info: media_info ? mediaSummary(media_info) : null,
                    error: null,
                  })),
                  Effect.catchTag(["PutioFailed", "PutioRateLimited"], (e) =>
                    Effect.succeed({
                      path: f.path,
                      mime: mimeOf(f),
                      info: null,
                      error: stepMessage(e),
                    }),
                  ),
                ),
              );

              return JSON.stringify({ files } satisfies MediaInfoOutput);
            }),
          ),
      }),
      effectTool({
        name: "propose_changes",
        description:
          "Propose trash, rename and move changes as one plan. The user sees a diff and decides; nothing changes until they apply it. Paths come from the snapshot.",
        input: ProposeInput,
        run: (input) =>
          Effect.sync(() => {
            const all = snapshotHere();

            if (Result.isFailure(all)) return all.failure;
            const out = validatePlan(all.success, input, newId());

            if ("error" in out) return JSON.stringify(out);
            storePlan(out);

            return JSON.stringify(out.plan);
          }),
      }),
      effectTool({
        name: "propose_rule",
        description:
          "Propose a standing rule that trashes videos first opened at least N days ago, once a day or a week. The app shows what it would trash today; the user approves it from the card, and only then does it run. A run that matches more than its cap, or most of what it looks at, stops and pauses the rule.",
        input: RuleInput,
        run: (input) =>
          Effect.gen(function* () {
            if (!store.token()) return signedOut;
            const all = snapshotHere();

            if (Result.isFailure(all)) return all.failure;
            const criteria = validateRule(all.success, input);

            if ("error" in criteria) return JSON.stringify(criteria);

            const gen = sessionGen();
            const trash = yield* Effect.result(trashEnabled);

            if (Result.isFailure(trash))
              return Predicate.isTagged(trash.failure, "PutioUnauthorized")
                ? signedOut
                : JSON.stringify({
                    error: `Couldn't read their put.io settings: ${stepMessage(trash.failure)}`,
                  });

            if (!trash.success)
              return JSON.stringify({
                error:
                  "Trash is off in their put.io settings, so a rule would delete for good. Tell the user to turn trash on first, then stop.",
              });

            if (gen !== sessionGen()) return signedOut;
            const now = yield* Clock.currentTimeMillis;
            const check = checkRule(all.success, criteria, now);

            if (check.kind === "stop")
              return JSON.stringify({
                error: `Its first run would stop: ${check.why}. Narrow it or raise the cap.`,
              });
            const preview = previewOf(all.success, check, now);
            const guards = folderGuards(all.success, criteria);

            const [snapshot] = initialTransition(ruleMachine, {
              id: newId(),
              criteria,
              folder: state.folder,
              preview,
              guards,
            });

            saveRule(snapshot);

            return JSON.stringify({
              rule: snapshot.context.id,
              count: preview.count,
              size: formatSize(preview.bytes),
              sample: preview.sample,
              next: "Proposed. Stop now; the user approves it from the card.",
            });
          }),
      }),
      effectTool({
        name: "plan_media_renames",
        description:
          "Preview one in-place rename plan from the snapshot. Movies: Title Year 1080p using the resolution in the filename. Episodes: Show s01e01, adding the year only for distinct shows sharing a title. Keeps extensions and matching subtitles. Skips uncertain names and collisions.",
        input: Schema.Struct({
          within: Schema.String.annotate({ description: "folder path, '' for the whole snapshot" }),
          media: Schema.Literals(["movies", "episodes", "both"]),
        }),
        run: ({ within, media }) =>
          Effect.gen(function* () {
            const all = snapshotHere();

            if (Result.isFailure(all)) return all.failure;

            const result = planMediaRenames(
              all.success,
              within,
              media,
              yield* Clock.currentTimeMillis,
            );

            if ("error" in result) return JSON.stringify(result);

            return proposeGenerated(
              all.success,
              "rename media",
              result,
              "No matching files to rename.",
              result.shows,
            );
          }),
      }),
      effectTool({
        name: "plan_layout",
        description:
          "Lay out videos the way Plex, Infuse, Jellyfin and Kodi expect: '<movies>/Title (Year)/Title (Year).mkv' and '<shows>/Show (Year)/Season 01/Show (Year) - S01E02.mkv'. The app works out every move and rename from the snapshot, carries subtitles along, leaves anything it can't name alone, and shows the plan as a diff. At most 200 changes per plan; run it again after an apply for the rest.",
        input: Schema.Struct({
          movies: Schema.String.annotate({ description: "folder for movies, e.g. '/Movies'" }),
          shows: Schema.String.annotate({ description: "folder for TV shows, e.g. '/TV Shows'" }),
          within: Schema.String.annotate({
            description:
              "only videos under this folder, e.g. '/Downloads'; '' for the whole snapshot",
          }),
        }),
        run: ({ movies, shows, within }) =>
          Effect.gen(function* () {
            const all = snapshotHere();

            if (Result.isFailure(all)) return all.failure;

            const layout = planLayout(
              all.success,
              movies,
              shows,
              within,
              yield* Clock.currentTimeMillis,
            );

            if ("error" in layout) return JSON.stringify(layout);

            return proposeGenerated(
              all.success,
              "media server layout",
              layout,
              "Nothing to move: every video it can name is already laid out.",
            );
          }),
      }),
      effectTool({
        name: "propose_translation",
        description:
          "Propose translating the English subtitles of videos from the snapshot into one language: give videos, or folders to cover every video under them, skipping ones that already have that language; at most 30 videos in all. Each lands beside its video as '<video name>.<language>.srt', which put.io and media servers pick up. The user sees the plan and applies it; nothing is translated until they do. Each film uses a little of their monthly credits.",
        input: Schema.Struct({
          paths: Schema.Array(Schema.String).annotate({
            description: "video or folder paths from the snapshot",
          }),
          language: LanguageCode.annotate({
            description: "ISO 639-2 code of the language to translate into, e.g. 'tur'",
          }),
        }),
        run: ({ paths, language }) =>
          Effect.gen(function* () {
            const all = snapshotHere();

            if (Result.isFailure(all)) return all.failure;

            const out = validateTranslation(
              all.success,
              paths,
              language,
              `${LANGUAGES[language].toLowerCase()} subtitles`,
              newId(),
            );

            if ("error" in out) return JSON.stringify(out);
            yield* checkCredits;
            const spend = spendFor(month(yield* Clock.currentTimeMillis));

            const checks = yield* Effect.forEach(
              out.plan.changes,
              (c) =>
                checkSource(out.ids[c.id] ?? 0, c.path, spend, sources).pipe(
                  Effect.as(null),
                  Effect.catch((error) =>
                    Effect.succeed({ path: c.path, why: stepMessage(error) }),
                  ),
                ),
              { concurrency: SOURCE_CHECKS },
            ).pipe(
              Effect.provide(
                Layer.merge(
                  deps.modelClient,
                  putioLayer(store.token() ?? undefined, deps.putioFetch),
                ),
              ),
            );

            yield* refreshCredits;
            const cant = checks.filter(Predicate.isNotNull);
            const left = new Set(cant.map((c) => c.path));
            const changes = out.plan.changes.filter((c) => !left.has(c.path));

            if (changes.length === 0)
              return JSON.stringify({
                error: "None of these videos can be translated.",
                cant_translate: cant,
              });
            storePlan({ ...out, plan: { ...out.plan, changes } });

            return JSON.stringify({
              ...out.plan,
              changes,
              already_translated: out.skipped,
              cant_translate: cant,
            });
          }),
      }),
      effectTool({
        name: "find_untranslated",
        description:
          "List folders whose videos have no subtitle file in a language beside them ('<video name>.<language>.srt'), most missing first. Reads the last snapshot; subtitles put.io finds inside the video or online don't count.",
        input: Schema.Struct({
          language: LanguageCode.annotate({ description: "ISO 639-2 code, e.g. 'tur'" }),
          within: Schema.String.annotate({
            description: "only under this folder, e.g. '/TV Shows'; '' for the whole snapshot",
          }),
        }),
        run: ({ language, within }) =>
          Effect.sync(() => {
            const all = snapshotHere();

            if (Result.isFailure(all)) return all.failure;

            return JSON.stringify(untranslated(all.success, language, within));
          }),
      }),
      effectTool({
        name: "plan_subtitles",
        description:
          "Tidy subtitles so put.io, Plex, Infuse, Jellyfin and Kodi show them. put.io lists a .srt only from the video's own folder, and matches by name when that folder holds several videos. Renames each stray .srt to its video's name, moving it out of a Subs folder if needed. Leaves alone videos with several stray subtitles or one already in place. With own_folders, also moves each video that shares a folder with other videos into its own folder named after it, subtitles included, so no episode shows another's subtitle.",
        input: Schema.Struct({
          within: Schema.String.annotate({
            description: "only under this folder, e.g. '/Movies'; '' for the whole snapshot",
          }),
          own_folders: Schema.Boolean.annotate({
            description:
              "true to give each video in a shared folder its own folder, e.g. '/Show/Season 01/Show - S01E02/Show - S01E02.mkv'",
          }),
        }),
        run: ({ within, own_folders }) =>
          Effect.sync(() => {
            const all = snapshotHere();

            if (Result.isFailure(all)) return all.failure;
            const tidy = planSubtitles(all.success, within, own_folders);

            if ("error" in tidy) return JSON.stringify(tidy);

            return proposeGenerated(
              all.success,
              "tidy subtitles",
              tidy,
              own_folders
                ? "Nothing to tidy: no stray subtitles or shared folders."
                : "No stray subtitles to fix.",
            );
          }),
      }),
      effectTool({
        name: "plan_free_space",
        description:
          "Free up space: trash exact duplicate copies, then junk, biggest first, until the target is met. Returns the plan as a diff, the same titles kept in two versions for the user to choose between, and big never-played files as hints. Also reads put.io's disk use.",
        input: Schema.Struct({
          free_gb: Schema.Finite.annotate({
            description: "GB the user wants back; 0 for everything safe",
          }),
        }),
        run: ({ free_gb }) =>
          Effect.gen(function* () {
            const all = snapshotHere();

            if (Result.isFailure(all)) return all.failure;
            const token = store.token();

            const readDisk = diskUsage.pipe(
              Effect.timeout("3 seconds"),
              Effect.option,
              Effect.map(Option.getOrNull),
            );

            const disk = token
              ? yield* readDisk.pipe(Effect.provide(putioLayer(token, deps.putioFetch)))
              : null;

            const target = Math.max(0, free_gb) * 1e9;

            const space = planFreeSpace(
              all.success,
              target,
              state.folder.id === 0 ? "" : state.folder.name,
            );

            let plan: string | null = null;

            if (space.changes.length > 0) {
              const out = validatePlan(
                all.success,
                { title: "free up space", changes: space.changes },
                newId(),
              );

              if ("error" in out) return JSON.stringify(out);
              storePlan(out);
              plan = out.plan.id;
            }

            return JSON.stringify({
              plan,
              freed: space.freed,
              target,
              safe: space.safe,
              left: space.left,
              disk,
              choices: space.choices,
              hints: space.hints,
            } satisfies FreeSpaceOutput);
          }),
      }),
      effectTool({
        name: "make_download_links",
        description:
          "Ask put.io for direct download links to files or folders from the snapshot; a folder gives a link per file inside. The user gets the links in a card. You never see them, so don't write or guess any URL.",
        input: Schema.Struct({
          paths: Schema.Array(Schema.String).annotate({
            description: "1 to 50 paths from the snapshot",
          }),
        }),
        run: ({ paths }) =>
          Effect.gen(function* () {
            const here = snapshotHere();

            if (Result.isFailure(here)) return here.failure;

            if (!store.token()) return signedOut;

            if (paths.length === 0 || paths.length > 50)
              return JSON.stringify({ error: "Give 1 to 50 paths." });
            const byPath = new Map(here.success.map((f) => [f.path, f.id]));
            const clean = paths.map(cleanPath);
            const missing = clean.filter((p) => !byPath.has(p));

            if (missing.length > 0)
              return JSON.stringify({
                error: `Not in the snapshot: ${missing.slice(0, 5).join(", ")}`,
              });

            const id = yield* createDownloadLinks([
              ...new Set(clean.flatMap((p) => byPath.get(p) ?? [])),
            ]);

            for (let i = 0; i < 10; i++) {
              const job = yield* downloadLinks(id);

              if (job.status === "done")
                return JSON.stringify({
                  id,
                  files: job.links.length,
                } satisfies DownloadLinksOutput);

              if (job.status === "error") return JSON.stringify({ error: job.message });
              yield* Effect.sleep(deps.linksPollMs ?? 1000);
            }

            return JSON.stringify({ id, files: null } satisfies DownloadLinksOutput);
          }).pipe(
            Effect.catchTag(["PutioRateLimited", "PutioFailed"], (e) =>
              Effect.succeed(JSON.stringify({ error: stepMessage(e) })),
            ),
          ),
      }),
      effectTool({
        name: "draft_feedback",
        description:
          "Draft a bug report or feature request to puterminator's maintainer. The app shows it in a card where the user sends it as is or edits it first. Nothing is sent until they do.",
        input: Schema.Struct({
          kind: Feedback.fields.kind.annotate({
            description:
              "bug: puterminator broke or misbehaved. idea: a feature request or suggestion.",
          }),
          text: Schema.String.annotate({
            description: `The write-up, at most ${FEEDBACK_MAX_CHARS} characters. No put.io file names unless the user gave them for the report.`,
          }),
        }),
        run: ({ kind, text }) =>
          Effect.sync(() => {
            const draft = feedbackText(text);

            if (draft === null)
              return JSON.stringify({ error: `Write 1 to ${FEEDBACK_MAX_CHARS} characters.` });

            return JSON.stringify({
              kind,
              text: draft,
              next: "Drafted. Stop now; the user reviews and sends it from the card.",
            });
          }),
      }),
      effectTool({
        name: "ask_user",
        description:
          "Ask the user to pick between 2 to 6 options when you can't decide alone. Then stop; the answer comes as the next message.",
        input: AskInput,
        run: (input) =>
          Effect.sync(() => {
            if (asked)
              return JSON.stringify({
                error:
                  "You already asked this turn. Stop now; the answer arrives as the next message.",
              });
            const q = validateQuestion(input, newId());

            if ("error" in q) return JSON.stringify(q);
            asked = true;

            return JSON.stringify({
              ...q,
              next: "Asked. End your turn now without repeating the question; the answer arrives as the user's next message.",
            });
          }),
      }),
    ];

    const converse = (text: string, messages: Array<MessageParam>) =>
      Effect.gen(function* () {
        yield* checkCredits;
        const credits = yield* refreshCredits;
        const lastAudit = state.lastAudit;
        const now = yield* Clock.currentTimeMillis;
        const scanAge = lastAudit ? describeAge(scanAgeMs(now)) : "";

        const context = [
          `Target folder: ${state.folder.name} (id ${state.folder.id}).`,
          lastAudit
            ? `Last scan: ${scanAge}, ${lastAudit.items} items, score ${lastAudit.score}.`
            : "No scan yet.",
          `Credits left this month: ${creditsLeft(credits)}.`,
          `Today: ${new Date(now).toISOString().slice(0, 10)}.`,
          ...planNews(),
        ].join(" ");

        const results = closeDanglingTools();

        if (results) messages.push(results);

        const input = {
          role: "user",
          content: [
            { type: "text", text },
            { type: "text", text: `<context>${context}</context>` },
          ],
        } satisfies MessageParam;

        append(input);
        messages.push(input);

        const refusal = unresolved
          ? USAGE_PENDING
          : credits.blocked
            ? blockedText(credits.blocked)
            : null;

        if (refusal !== null) {
          append({ role: "assistant", content: [{ type: "text", text: refusal }] });

          return;
        }

        yield* tellActivity({ type: "REPLYING" });

        const events = runTurn({
          model: deps.model,
          system: deps.model === OLLAMA_MODEL ? DEEPSEEK_SYSTEM : DEFAULT_SYSTEM,
          messages,
          tools,
          partialEveryMs: deps.partialEveryMs ?? 60,
          onUsage: chargeFor(credits.month),
          canContinue: () => !asked && !unresolved && blockedAt(Date.now()) === null,
        });

        const token = store.token();

        yield* Stream.runForEach(events, (event) =>
          Effect.gen(function* () {
            switch (event.type) {
              case "partial":
                streamed = event.content.filter(Schema.is(TextBlock));
                broadcast({ type: "partial", content: event.content });

                return;
              case "assistant": {
                streamed = [];
                yield* refreshCredits;
                yield* logUsage("chat", event.message);
                append({ role: "assistant", content: event.message.content });
                broadcast({ type: "partial", content: null });

                if (event.message.stop_reason === "refusal")
                  broadcast({ type: "error", message: DECLINED });

                return;
              }

              case "capped":
                broadcast({ type: "error", message: CAPPED });

                return;

              case "tool_results":
                append(event.message);

                return;
            }
          }),
        ).pipe(
          Effect.provide(
            Layer.merge(deps.modelClient, putioLayer(token ?? undefined, deps.putioFetch)),
          ),
          Effect.tapError((error) =>
            Predicate.isTagged(error, "PutioUnauthorized")
              ? Effect.sync(() => expireAuthorization(token))
              : Effect.void,
          ),
        );
      });

    const turn = ({ text, folder }: { readonly text: string; readonly folder: Folder }) =>
      Effect.suspend(() => {
        const history = store.history();

        if (!isReplayHistory(history)) {
          broadcast({
            type: "error",
            message: "i can’t read this conversation. open the account menu and choose new thread.",
          });

          return Effect.void;
        }

        asked = false;
        calls.clear();

        if (folder.id !== state.folder.id) setState({ ...state, folder });

        return converse(text, history).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              closeDanglingTools();
              keepStreamedText();
            }),
          ),
        );
      }).pipe(
        Effect.catch((error: TurnError) =>
          Effect.gen(function* () {
            if (!Predicate.isTagged(error, "PutioUnauthorized")) {
              const reason = Predicate.isTagged(error, "AnthropicUnavailable")
                ? inferenceFailure(error.message)
                : error._tag;

              yield* Effect.logError(`turn failed: ${reason}`);
            }

            broadcast({ type: "error", message: errorMessage(error) });
          }),
        ),
        Effect.catchDefect((defect) =>
          Effect.gen(function* () {
            yield* Effect.logError("turn crashed", defect);
            broadcast({ type: "error", message: BROKE });
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            broadcast({ type: "partial", content: null });
          }).pipe(
            Effect.andThen(refreshCredits),
            Effect.ensuring(tellActivity({ type: "TURN_SETTLED" })),
          ),
        ),
      );

    const activity = yield* createEffectActor(activityMachine).pipe(
      Effect.provideService(AgentWork, { turn, refresh }),
      Scope.provide(scope),
    );

    const showBusy = (a: Activity) => {
      if (state.busy !== isBusy(a)) setState({ ...state, busy: isBusy(a) });
    };

    activity.subscribe(showBusy);
    showBusy(activity.getSnapshot());
    yield* refreshCredits;

    for (const [rule, plan] of cutOffRuns) settleRuleRun(rule, plan);

    return {
      state: () => state,
      refreshCredits: Effect.asVoid(refreshCredits),
      connected: () => deps.background("refresh", refreshStaleSnapshot),
      greeting: (): Array<ServerEvent> => {
        const lib = library();

        return [
          { type: "state", state },
          { type: "history", messages: store.history() },
          ...(lib ? [{ type: "library" as const, library: lib }] : []),
          ...[...plans.values()].map((p) => ({ type: "plan" as const, record: publicPlan(p) })),
          { type: "rules", rules: [...ruleSnapshots.values()].map(ruleRecordOf) },
        ];
      },
      receive: (raw: string) =>
        frames.withPermits(1)(
          Effect.gen(function* () {
            const event = decodeFrame(raw);

            if (Option.isNone(event)) return;
            const e = event.value;

            switch (e.type) {
              case "stop":
                yield* tellActivity({ type: "STOP" });
                yield* waitFor(activity, (a) => a.matches({ chat: "idle" })).pipe(Effect.ignore);

                return;
              case "apply":
                return yield* apply(e.plan, e.exclude);
              case "retry":
                return yield* startRun(e.plan, () => ({
                  type: "RETRY",
                  operation: e.operation,
                  revision: e.revision,
                }));
              case "undo":
                return yield* undo(e.plan);
              case "discard":
                return yield* discard(e.plan);
              case "rule":
                return yield* ruleFrame(e.rule, e.action, e.preview);
              case "newThread":
                if (!isIdle(activity.getSnapshot())) return;
                store.archiveHistory();
                last = null;

                for (const p of plans.values())
                  if (!p.reported) saveRecord({ ...p, reported: true });
                broadcast({ type: "history", messages: [] });

                return;
              case "stopRun": {
                const actor = planActors.get(e.plan);

                if (actor) yield* tellPlan(e.plan, actor, { type: "STOP" });

                return;
              }

              case "send":
                if (!activity.getSnapshot().matches({ chat: "idle" })) return;
                yield* Effect.uninterruptible(
                  tellActivity({ type: "SEND", text: e.text, folder: e.folder }).pipe(
                    Effect.andThen(
                      Effect.sync(() =>
                        deps.background(
                          "wait for turn",
                          waitFor(activity, (a) => a.matches({ chat: "idle" })).pipe(Effect.asVoid),
                        ),
                      ),
                    ),
                  ),
                );

                return;
            }
          }),
        ),
      setAuth: (token: string, username: string, avatarUrl: string | null) =>
        store.sealToken(token).pipe(
          Effect.orDie,
          Effect.map((sealed) => {
            store.deleteToken();
            streamToken = null;
            store.setToken(sealed);
            setState({ ...state, username, avatarUrl });

            return sessionGen();
          }),
        ),
      signOut: Effect.gen(function* () {
        endSession();
        yield* pauseRules("you signed out");
      }),
      deleteData: frames.withPermits(1)(
        Effect.gen(function* () {
          if (!isIdle(activity.getSnapshot())) return false;

          if (deps.inference) yield* deps.inference.scheduleRecovery;

          if (!isIdle(activity.getSnapshot())) return false;
          const generation = sessionGen() + 1;
          epoch++;
          store.deleteUserData(
            month(yield* Clock.currentTimeMillis),
            deps.inference ? generation : undefined,
          );

          if (!deps.inference) store.setSecret("session_gen", String(generation));

          yield* Effect.forEach(actorScopes.values(), (own) => Scope.close(own, Exit.void), {
            discard: true,
          });
          actorScopes.clear();
          planActors.clear();
          const alarmIds = [...ruleSnapshots.keys()];
          ruleActors.clear();
          ruleSnapshots.clear();
          snapshots.clear();
          runIds.clear();
          plans.clear();
          thumbs.clear();
          last = null;
          state = { ...initialAgentState(state.credits.month), credits: state.credits };
          deps.disconnect();

          for (const id of alarmIds) yield* Effect.exit(alarms.cancel(id));

          if (deps.inference) {
            yield* deps.inference.erase(generation);
            store.finishErasure(generation);
          }

          return true;
        }),
      ),
      sessionGen: Effect.sync(() => sessionGen()),
      contactEmail: Effect.suspend(() => {
        const token = store.token();

        return token
          ? accountInfo.pipe(
              Effect.map((info) => info.email),
              Effect.orElseSucceed((): string | null => null),
              Effect.provide(putioLayer(token, deps.putioFetch)),
            )
          : Effect.succeed<string | null>(null);
      }),
      ruleDue,
      thumbnail: (id: number) =>
        Effect.suspend(() => {
          const token = store.token();

          if (!token) return Effect.succeed<string | null>(null);
          const hit = thumbs.get(id);

          if (hit !== undefined) return Effect.succeed(hit);
          const started = epoch;

          return fileMedia(id).pipe(
            Effect.map((f) => f.screenshot),
            Effect.tap((url) => Effect.sync(() => started === epoch && remember(id, url))),
            Effect.orElseSucceed((): string | null => null),
            Effect.provide(putioLayer(token, deps.putioFetch)),
          );
        }),
      downloadLinks: (id: number) =>
        Effect.suspend(() => {
          const token = store.token();

          if (!token) return Effect.succeed<DownloadLinksResponse | null>(null);

          return downloadLinks(id).pipe(
            Effect.orElseSucceed((): DownloadLinksResponse | null => null),
            Effect.provide(putioLayer(token, deps.putioFetch)),
          );
        }),
      stream: (id: number) =>
        Effect.suspend(() => {
          const token = store.token();
          const isVideo = store.snapshot().some((f) => f.id === id && f.file_type === "VIDEO");

          if (!token || !isVideo) return Effect.succeed<string | null>(null);

          const fetched = downloadToken.pipe(
            Effect.tap((t) =>
              Effect.sync(() => {
                if (store.token() === token) streamToken = t;
              }),
            ),
          );

          return (streamToken ? Effect.succeed(streamToken) : fetched).pipe(
            Effect.map((t): string | null => hlsUrl(id, t, deps.putioBase)),
            Effect.orElseSucceed((): string | null => null),
            Effect.provide(putioLayer(token, deps.putioFetch)),
          );
        }),
    };
  });
