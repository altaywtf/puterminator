import type { ProposeInput } from "../plans/changes";
import { Cause, Effect, Exit, Predicate, Redacted, Schema } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { CREDIT_TOKENS, FileFlag } from "../../shared/contract";
import type { ClientEvent, MessageParam, ServerEvent } from "../../shared/contract";
import { makeAgent } from "./conversation";
import type { AgentDeps } from "./conversation";
import { makeOpenSubtitles } from "../subtitles/opensubtitles";
import { makeTmdb } from "../subtitles/tmdb";
import { modelLayer } from "../inference/runner";
import { router } from "../inference/router";
import { makeStore, month } from "../store";
import type { StoredRecord } from "../store";
import { makeFakeAnthropic, refusalTurn, textTurn, toolUseTurn } from "../testing/fake-anthropic";
import type { Reply } from "../testing/fake-anthropic";
import { makeFakeOpenSubtitles } from "../testing/fake-opensubtitles";
import type { FakeOpenSubtitlesOptions } from "../testing/fake-opensubtitles";
import { file, makeFakePutio } from "../testing/fake-putio";
import type { FakePutioOptions } from "../testing/fake-putio";
import { makeFakeTmdb } from "../testing/fake-tmdb";
import { testCipher } from "../testing/cipher";
import { memorySql } from "../testing/sqlite";

const decodeOutput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const decodeAudit = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      totals: Schema.Struct({ items: Schema.Finite }),
      junk: Schema.Struct({ count: Schema.Finite }),
    }),
  ),
);

const library = [
  file(1, 0, "Movies", "FOLDER"),
  file(2, 1, "Haze.1995.1080p.BluRay.x264-GRP.mkv", "VIDEO", 2 ** 30),
  file(3, 1, "www.Ripgrove.to.exe", "TEXT", 100),
  file(4, 0, "Alvex (1979).mkv", "VIDEO", 2 ** 30),
];

const frame = (event: ClientEvent) => JSON.stringify(event);
const send = (text: string) => frame({ type: "send", text, folder: { id: 0, name: "Your Files" } });

type SetupOptions = Partial<Omit<FakePutioOptions, "pageSize">> & {
  routed?: boolean;
  holdReceipt?: () => Promise<void>;
  cap?: number;
  history?: Array<MessageParam>;
  seed?: (store: ReturnType<typeof makeStore>) => void;
  online?: FakeOpenSubtitlesOptions;
  tmdb?: Parameters<typeof makeFakeTmdb>[0];
  failSchedule?: boolean;
  holdCancel?: () => Promise<void>;
};

const setup = async (replies: Array<Reply>, opts: SetupOptions = {}) => {
  const {
    routed,
    holdReceipt,
    cap,
    history,
    seed,
    files,
    online,
    tmdb,
    failSchedule,
    holdCancel,
    ...putioOptions
  } = opts;

  const sql = memorySql();
  const store = makeStore(sql, testCipher());

  for (const m of history ?? []) store.append(m);
  seed?.(store);
  const anthropic = makeFakeAnthropic(replies);
  const putio = makeFakePutio({ files: files ?? library, pageSize: 2, ...putioOptions });
  const opensubtitles = makeFakeOpenSubtitles(online ?? { subtitles: [] });
  const movieDb = makeFakeTmdb(tmdb ?? {});
  const events: Array<ServerEvent> = [];
  const turns: Array<Promise<Exit.Exit<void, unknown>>> = [];
  const jobs = new Map<string, number>();
  const wakes = new Map<string, number>();
  let disconnects = 0;

  const transport =
    routed &&
    router({
      store,
      cap: cap ?? 1_000_000,
      send: async (_key, body) => anthropic.fetch("https://fixture.invalid", { body }),
      receipt: async () => null,
      lookup: async (id) => {
        await holdReceipt?.();

        return Response.json({
          data: {
            id,
            is_byok: true,
            total_cost: 0,
            upstream_inference_cost: 0.002,
            cancelled: false,
            finish_reason: "stop",
          },
        });
      },
      cancel: async () => {},
      background: (job) => turns.push(Effect.runPromiseExit(Effect.promise(() => job))),
    });

  const deps: AgentDeps = {
    store,
    model: "deepseek-v4.1-flash:1214",
    monthlyCredits: (cap ?? 1_000_000) / CREDIT_TOKENS,
    modelClient: modelLayer(transport ? transport.fetch : anthropic.fetch),
    ...(transport && {
      inference: {
        reconcile: transport.reconcile,
        erase: () => Effect.void,
        scheduleRecovery: Effect.void,
      },
    }),
    putioFetch: putio.fetch,
    openSubtitles: online
      ? makeOpenSubtitles(
          { apiKey: Redacted.make("os-key"), username: "altay", password: Redacted.make("pw") },
          opensubtitles.fetch,
        )
      : null,
    tmdb: tmdb ? makeTmdb(Redacted.make("tmdb-token"), movieDb.fetch) : null,
    broadcast: (e) => events.push(e),
    disconnect: () => disconnects++,
    background: (_operation, effect) => turns.push(Effect.runPromiseExit(effect)),
    partialEveryMs: 0,
    restoreRecheckMs: 0,
    schedule: {
      set: (rule, at, due) =>
        failSchedule
          ? Effect.die(new Error("alarm storage failed"))
          : Effect.sync(() => void (jobs.set(rule, due), wakes.set(rule, at))),
      cancel: (rule) =>
        Effect.gen(function* () {
          if (holdCancel) yield* Effect.promise(holdCancel);
          jobs.delete(rule);
          wakes.delete(rule);
        }),
    },
  };

  const settle = async (): Promise<void> => {
    const seen = turns.length;

    for (const exit of await Promise.all(turns)) {
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
        throw Cause.squash(exit.cause);
    }

    if (turns.length !== seen) await settle();
  };

  const boot = async () => {
    const agent = await Effect.runPromise(makeAgent(deps));

    const receive = async (event: string | ClientEvent) => {
      await Effect.runPromise(agent.receive(Predicate.isString(event) ? event : frame(event)));
      await settle();
    };

    return { agent, receive };
  };

  const { agent, receive } = await boot();
  await Effect.runPromise(agent.setAuth("putio-token", "altay", null));

  const toolOutput = (id: string) => {
    const result = store
      .history()
      .flatMap((m) => (Predicate.isString(m.content) ? [] : m.content))
      .find((b) => b.type === "tool_result" && b.tool_use_id === id);

    return result?.type === "tool_result" ? String(result.content) : "";
  };

  return {
    sql,
    store,
    agent,
    anthropic,
    putio,
    opensubtitles,
    movieDb,
    events,
    settle,
    receive,
    restart: boot,
    toolOutput,
    jobs,
    wakes,
    disconnects: () => disconnects,
  };
};

const tool = (id: string, name: string, input = "{}", usage = { input: 10, output: 5 }): Reply => ({
  kind: "sse",
  events: toolUseTurn({ id, name, inputJsonChunks: [input] }, usage),
});

const say = (text: string, usage = { input: 10, output: 5 }): Reply => ({
  kind: "sse",
  events: textTurn(text, usage),
});

describe("a turn", () => {
  it("accepts a keepalive before the first model frame", async () => {
    const t = await setup([
      { kind: "sse", events: [{ type: "ping" }, ...textTurn("ok", { input: 10, output: 5 })] },
    ]);

    await t.receive(send("hello"));
    expect(t.store.history().at(-1)).toMatchObject({
      role: "assistant",
      content: [{ text: "ok" }],
    });
  });

  it("leaves invalid history untouched and recovers through new thread", async () => {
    const history: Array<MessageParam> = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "unsigned" },
          { type: "tool_use", id: "unfinished", name: "scan_library", input: {} },
        ],
      },
    ];

    const t = await setup([say("fresh.")], { history });
    await t.receive(send("next"));
    expect(t.store.history()).toEqual(history);
    expect(t.events.filter((e) => e.type === "message")).toEqual([]);
    expect(t.anthropic.requests).toHaveLength(0);
    expect(t.events.filter((e) => e.type === "error").map((e) => e.message)).toEqual([
      expect.stringMatching(/account menu.*new thread/),
    ]);

    await t.receive({ type: "newThread" });
    await t.receive(send("fresh start"));
    expect(t.anthropic.requests).toHaveLength(1);
    expect(t.anthropic.requests[0]?.body.messages).toEqual(t.store.history().slice(0, 1));
    expect(t.store.history()).toMatchObject([
      { role: "user", content: [{ text: "fresh start" }, { type: "text" }] },
      { role: "assistant", content: [{ text: "fresh." }] },
    ]);
  });

  it("replays signed, redacted and fallback blocks without dropping opaque fields", async () => {
    const history: Array<MessageParam> = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "summary", signature: "signed", extra: { keep: true } },
          { type: "redacted_thinking", data: "encrypted" },
          {
            type: "fallback",
            from: { model: "a" },
            to: { model: "b" },
            trigger: { reason: "busy" },
          },
        ],
      },
    ];

    const t = await setup([say("ok")], { history });

    await t.receive(send("next"));
    expect(t.anthropic.requests[0]?.body.messages[0]).toEqual(history[0]);
  });

  it("runs a tool call to end_turn: history in order, strict tools, weighted credits, the library frame", async () => {
    const t = await setup([
      {
        kind: "sse",
        events: toolUseTurn(
          { id: "toolu_1", name: "scan_library", inputJsonChunks: ["{", "}"] },
          { input: 120, output: 40 },
        ),
      },
      say("Score 40. Junk in /Movies.", { input: 300, output: 12 }),
    ]);

    await t.receive(send("Audit my library"));

    const history = t.store.history();
    expect(
      history.map((m) => [
        m.role,
        Predicate.isString(m.content) ? "text" : m.content.map((b) => b.type).join("+"),
      ]),
    ).toEqual([
      ["user", "text+text"],
      ["assistant", "thinking+tool_use"],
      ["user", "tool_result"],
      ["assistant", "text"],
    ]);
    expect(history[1]?.content[0]).toMatchObject({ signature: "c2lnLTE=" });
    const audit = decodeAudit(t.toolOutput("toolu_1"));
    expect(audit.totals.items).toBe(4);
    expect(audit.junk.count).toBeGreaterThan(0);

    expect(t.anthropic.requests).toHaveLength(2);
    expect(t.anthropic.requests[1]?.body.messages).toEqual(history.slice(0, 3));
    const first = t.anthropic.requests[0];
    expect(first?.headers.get("anthropic-beta") ?? "").not.toContain("server-side-fallback");
    expect(first?.body.tools?.map((x) => [x.name, x.strict])).toEqual([
      ["scan_library", true],
      ["list_folder", true],
      ["search_files", true],
      ["media_info", true],
      ["propose_changes", true],
      ["propose_rule", true],
      ["plan_media_renames", true],
      ["plan_layout", true],
      ["propose_translation", true],
      ["find_untranslated", true],
      ["plan_subtitles", true],
      ["plan_free_space", true],
      ["make_download_links", true],
      ["draft_feedback", true],
      ["ask_user", true],
    ]);
    expect(JSON.stringify(first?.body.tools)).not.toMatch(/minimum|maximum/);
    const firstContent = first?.body.messages[0]?.content;

    const contextBlock =
      firstContent !== undefined && !Predicate.isString(firstContent) ? firstContent[1] : undefined;

    expect(contextBlock?.text).toMatch(
      /^<context>Target folder: Your Files \(id 0\)\. No scan yet\./,
    );

    const m = month(Date.now());
    const weightedTokens = 120 + 40 * 5 + (300 + 12 * 5);
    expect(t.store.used(m)).toBe(weightedTokens);
    expect(t.agent.state().credits).toEqual({
      month: m,
      used: weightedTokens,
      cap: 1_000_000,
      blocked: null,
    });

    expect(t.agent.state().busy).toBe(false);
    expect(t.agent.state().lastAudit?.items).toBe(4);
    expect(t.store.snapshot()).toHaveLength(4);
    const lib = t.events.find((e) => e.type === "library");
    expect(lib?.type === "library" && lib.library.files.length).toBe(4);
    expect(lib?.type === "library" && lib.library.rootId).toBe(0);

    const flags = new Map(
      lib?.type === "library" ? lib.library.files.map((f) => [f[0], f[4]]) : [],
    );

    expect([flags.get(1), flags.get(2), flags.get(3)]).toEqual([
      FileFlag.folder,
      FileFlag.video | FileFlag.messy,
      FileFlag.junk,
    ]);
    expect(t.agent.greeting().map((e) => e.type)).toEqual(["state", "history", "library", "rules"]);

    const sent = t.events.flatMap((e) => (e.type === "message" ? [e.message] : []));
    expect(sent).toEqual(history);
    expect(t.events.some((e) => e.type === "partial" && e.content !== null)).toBe(true);
    expect(t.events.at(-1)).toMatchObject({ type: "state", state: { busy: false } });
    expect(
      t.events.filter((e) => e.type === "state").map((e) => e.type === "state" && e.state.busy),
    ).toContain(true);
  });

  it("never shows busy for a turn stopped during receipt recovery", async () => {
    let release = () => {};

    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const t = await setup([say("hi.")], {
      routed: true,
      seed: (store) =>
        store.reserveInference(
          JSON.stringify({ month: month(Date.now()), key: "prior", generation: "gen-prior" }),
        ),
      holdReceipt: () => held,
    });

    await Effect.runPromise(t.agent.receive(send("hello")));
    await t.receive({ type: "stop" });
    release();
    await t.settle();
    expect([
      t.anthropic.requests.length,
      t.events.some((e) => e.type === "state" && e.state.busy),
    ]).toEqual([0, false]);
  });

  it("stop aborts the Anthropic stream, clears busy and sends no error", async () => {
    const t = await setup([{ kind: "hang" }]);
    await Effect.runPromise(t.agent.receive(send("Audit my library")));
    await t.anthropic.hanging;
    expect(t.agent.state().busy).toBe(true);
    await t.receive({ type: "stop" });
    expect(t.anthropic.wasAborted()).toBe(true);
    expect(t.agent.state().busy).toBe(false);
    expect(t.events.some((e) => e.type === "error")).toBe(false);
    expect(t.store.history().map((m) => m.role)).toEqual(["user"]);
  });

  it("keeps a new sign-in when a previous session's scan returns unauthorized", async () => {
    let release = () => {};

    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });

    const t = await setup([tool("toolu_old", "scan_library")], {
      holdFirstListing: slow,
      unauthorized: true,
    });

    await Effect.runPromise(t.agent.receive(send("scan")));
    await vi.waitFor(() =>
      expect(t.putio.log.some((r) => r.url.pathname === "/v2/files/list")).toBe(true),
    );
    await Effect.runPromise(t.agent.setAuth("replacement", "altay", null));
    release();
    await t.settle();
    expect(t.store.token() === "replacement").toBe(true);
    expect(t.disconnects()).toBe(0);
  });

  it("ends the turn when put.io rejects the token, closing the unanswered tool_use", async () => {
    const t = await setup([tool("toolu_9", "scan_library", "{}", { input: 10, output: 2 })], {
      unauthorized: true,
    });

    await t.receive(send("Audit my library"));
    expect(t.anthropic.requests).toHaveLength(1);
    const history = t.store.history();
    expect(history.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(history[2]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "toolu_9",
        content: "Stopped before this tool finished.",
        is_error: true,
      },
    ]);
    expect(t.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", message: "put.io signed you out. sign in again." },
    ]);
    expect(t.store.token()).toBeNull();
    expect(t.agent.state().busy).toBe(false);
  });

  it("closes a tool_use left unanswered by an earlier activation before the next user message", async () => {
    const t = await setup([say("Hi.", { input: 5, output: 1 })], {
      history: [
        { role: "user", content: [{ type: "text", text: "Audit my library" }] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_old", name: "scan_library", input: {} }],
        },
      ],
    });

    await t.receive(send("hi"));
    const sent = t.anthropic.requests[0]?.body.messages ?? [];
    expect(
      sent.map((m) => [m.role, Predicate.isString(m.content) ? [] : m.content.map((b) => b.type)]),
    ).toEqual([
      ["user", ["text"]],
      ["assistant", ["tool_use"]],
      ["user", ["tool_result"]],
      ["user", ["text", "text"]],
    ]);
    expect(sent[2]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "toolu_old",
        content: "Stopped before this tool finished.",
        is_error: true,
      },
    ]);
  });

  it("takes the next message right after a stop", async () => {
    const t = await setup([{ kind: "hang" }, say("here.")]);
    await Effect.runPromise(t.agent.receive(send("first")));
    await t.anthropic.hanging;
    await Effect.runPromise(t.agent.receive(frame({ type: "stop" })));
    await t.receive(send("second"));
    expect(t.anthropic.requests).toHaveLength(2);
  });

  it("charges a stopped turn the usage its message_start reported", async () => {
    const t = await setup([{ kind: "hang" }]);
    await Effect.runPromise(t.agent.receive(send("Audit my library")));
    await t.anthropic.hanging;
    await vi.waitFor(() => expect(t.store.used(month(Date.now()))).toBeGreaterThan(0));
    await t.receive({ type: "stop" });
    expect(t.store.used(month(Date.now()))).toBe(1 + 1 * 5);
    expect(t.agent.state().credits.used).toBe(6);
  });

  it("makes no follow-up request once a turn spends the month's credits", async () => {
    const t = await setup(
      [tool("toolu_1", "scan_library", "{}", { input: 200, output: 5 }), say("done.")],
      { cap: 100 },
    );

    await t.receive(send("Audit my library"));
    expect(t.anthropic.requests).toHaveLength(1);
    expect(t.agent.state().busy).toBe(false);
  });

  it("answers from the app without calling Claude once the month's credits are spent", async () => {
    const t = await setup([], { cap: 0 });
    await t.receive(send("hi"));
    expect(t.anthropic.requests).toHaveLength(0);
    expect(t.store.history().map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("settles a prior hold before it can block the next turn on the same activation", async () => {
    const t = await setup([{ kind: "error", status: 429, message: "slow down" }], { routed: true });
    const m = month(Date.now());
    t.store.reserveInference(JSON.stringify({ month: m, key: "prior", generation: "gen-prior" }));
    await t.receive(send("hi"));
    expect(t.store.used(m)).toBe(1000);
    expect(t.anthropic.requests).toHaveLength(1);
  });

  it.each([
    [400, "You have reached your specified workspace API usage limits.", /try again later/],
    [402, "Insufficient credits", /try again later/],
    [429, "weekly usage limit reached", /try again later/],
    [429, "slow down", /try again later/],
  ] as const)(
    "explains routed provider rejection %i and releases its hold",
    async (status, message, expected) => {
      const t = await setup([{ kind: "error", status, message }], { routed: true });
      await t.receive(send("hi"));
      expect(t.events.filter((e) => e.type === "error").map((e) => e.message)).toEqual([
        expect.stringMatching(expected),
      ]);
      expect(t.anthropic.requests).toHaveLength(1);
      expect(t.store.secret("inference_pending")).toBeNull();
      expect(t.store.used(month(Date.now()))).toBe(0);
      expect(t.agent.state().credits.blocked).toBeNull();
    },
  );

  it("charges a stopped turn for the text it streamed, before the stop returns", async () => {
    const t = await setup([{ kind: "hang", text: "x".repeat(400) }]);
    await Effect.runPromise(t.agent.receive(send("Audit my library")));
    await t.anthropic.hanging;
    await vi.waitFor(() =>
      expect(
        t.events.some(
          (e) => e.type === "partial" && JSON.stringify(e.content).includes("x".repeat(400)),
        ),
      ).toBe(true),
    );
    await t.receive({ type: "stop" });
    expect(t.store.used(month(Date.now()))).toBeGreaterThanOrEqual(1 + (400 / 4) * 5);
  });

  it("keeps the text a stopped reply streamed, as the assistant's answer", async () => {
    const t = await setup([{ kind: "hang", text: "half an answer" }]);
    await Effect.runPromise(t.agent.receive(send("Audit my library")));
    await t.anthropic.hanging;
    await vi.waitFor(() =>
      expect(
        t.events.some(
          (e) => e.type === "partial" && JSON.stringify(e.content).includes("half an answer"),
        ),
      ).toBe(true),
    );
    await t.receive({ type: "stop" });
    expect(t.store.history().at(-1)).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "half an answer" }],
    });
  });

  it("tells the user when the model declines", async () => {
    const t = await setup([{ kind: "sse", events: refusalTurn({ input: 10, output: 1 }) }]);
    await t.receive(send("hi"));
    expect(t.anthropic.requests).toHaveLength(1);
    expect(t.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", message: "the model won't answer that one. try asking another way." },
    ]);
  });

  it("finishes both tools on step eight and sends their signed history only on continuation", async () => {
    const last = toolUseTurn(
      { id: "left", name: "list_folder", inputJsonChunks: ['{"path":"/left"}'] },
      { input: 10, output: 5 },
    );

    last.splice(
      -2,
      0,
      {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "right", name: "list_folder", input: {} },
      },
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"path":"/right"}' },
      },
      { type: "content_block_stop", index: 2 },
    );

    const t = await setup([
      tool("scan", "scan_library"),
      ...Array.from({ length: 6 }, (_, i) =>
        tool(`toolu_${i}`, "list_folder", JSON.stringify({ path: `/${i}` })),
      ),
      { kind: "sse", events: last },
      say("done"),
    ]);

    await t.receive(send("look around"));
    expect(t.anthropic.requests).toHaveLength(8);
    expect(decodeOutput(t.toolOutput("left")).path).toBe("/left");
    expect(decodeOutput(t.toolOutput("right")).path).toBe("/right");
    expect(t.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", message: "hit my 8-step limit. say keep going and i'll pick up from here." },
    ]);
    const history = t.store.history();
    expect(history.at(-2)?.content[0]).toMatchObject({ type: "thinking", signature: "c2lnLTE=" });
    await t.receive(send("keep going"));
    expect(t.anthropic.requests[8]?.body.messages.slice(0, -1)).toEqual(history);
  });

  it("counts prior usage against the same monthly cap after sign-in", async () => {
    const cap = 600 * CREDIT_TOKENS;
    const t = await setup([], { cap, seed: (store) => store.charge(month(Date.now()), cap) });
    await t.receive(send("hi"));
    expect(t.agent.state().credits).toMatchObject({ cap, used: cap, blocked: { reason: "out" } });
    expect(t.anthropic.requests).toHaveLength(0);
  });

  it("clears a busy flag left by an evicted turn and drops frames that fail to decode", async () => {
    const sql = memorySql();
    const store = makeStore(sql, testCipher());
    store.saveState({ ...store.loadState(Date.now()), busy: true, username: "altay" });

    const agent = await Effect.runPromise(
      makeAgent({
        store,
        model: "m",
        monthlyCredits: 1,
        modelClient: modelLayer(makeFakeAnthropic([]).fetch),
        broadcast: () => {},
        disconnect: () => {},
        background: () => {
          throw new Error("no turn may start");
        },
        schedule: { set: () => Effect.void, cancel: () => Effect.void },
      }),
    );

    expect(makeStore(sql, testCipher()).loadState(Date.now())).toMatchObject({
      busy: false,
      username: "altay",
    });

    for (const bad of [
      "nope",
      '{"type":"send","text":"","folder":{"id":0,"name":"x"}}',
      '{"type":"delete"}',
    ]) {
      await Effect.runPromise(agent.receive(bad));
    }

    expect(agent.greeting().map((e) => e.type)).toEqual(["state", "history", "rules"]);
  });
});

describe("previews", () => {
  it("signs streams with the download token, never the OAuth token, and only for snapshot videos", async () => {
    const t = await setup([tool("toolu_1", "scan_library"), say("done")]);

    await t.receive(send("Audit my library"));

    const hls = await Effect.runPromise(t.agent.stream(4));
    expect(hls).toMatch(/\/v2\/files\/4\/hls\/media\.m3u8\?.*oauth_token=dl-token/);
    expect(hls).not.toContain("putio-token");
    const folderId = 1;
    const unscannedId = 999;
    expect(await Effect.runPromise(t.agent.stream(folderId))).toBeNull();
    expect(await Effect.runPromise(t.agent.stream(unscannedId))).toBeNull();
    expect(await Effect.runPromise(t.agent.thumbnail(4))).toBe("https://img.put.io/s/4.jpg");
    expect(await Effect.runPromise(t.agent.thumbnail(unscannedId))).toBeNull();
  });
  it("reuses the download token, and asks put.io again after a new sign-in in case it was reset", async () => {
    const t = await setup([tool("toolu_1", "scan_library"), say("done")]);

    await t.receive(send("Audit my library"));

    const tokenFetches = () =>
      t.putio.log.filter((r) => r.url.searchParams.get("download_token") === "1").length;

    await Effect.runPromise(t.agent.stream(4));
    await Effect.runPromise(t.agent.stream(4));
    expect(tokenFetches()).toBe(1);
    await Effect.runPromise(t.agent.setAuth("putio-token-2", "altay", null));
    await Effect.runPromise(t.agent.stream(4));
    expect(tokenFetches()).toBe(2);
  });
});

describe("feedback sender", () => {
  it("reads the put.io email for a reply-to, and drops one that could break the header", async () => {
    expect(await Effect.runPromise((await setup([])).agent.contactEmail)).toBe("altay@example.com");
    expect(
      await Effect.runPromise(
        (await setup([], { mail: "a@b.co\r\nBcc: x@y.z" })).agent.contactEmail,
      ),
    ).toBeNull();
    expect(
      await Effect.runPromise((await setup([], { mail: null })).agent.contactEmail),
    ).toBeNull();
  });
});

describe("plans", () => {
  const haze = "/Movies/Haze.1995.1080p.BluRay.x264-GRP.mkv";

  const WRITES = new Set([
    "/v2/files/delete",
    "/v2/files/rename",
    "/v2/files/move",
    "/v2/files/create-folder",
    "/v2/trash/restore",
  ]);

  const writes = (t: Awaited<ReturnType<typeof setup>>) =>
    t.putio.log
      .filter((r) => WRITES.has(r.url.pathname))
      .map((r) => [r.url.pathname, Object.fromEntries(r.body)]);

  const proposal = JSON.stringify({
    title: "clean up Movies",
    changes: [
      { op: "trash", path: "/Movies/www.Ripgrove.to.exe", to: null },
      { op: "rename", path: haze, to: "Haze (1995).mkv" },
      { op: "move", path: "/Alvex (1979).mkv", to: "/Movies/Alvex (1979)/Alvex (1979).mkv" },
    ],
  });

  const proposeTurn = (input = proposal): Array<Reply> => [
    tool("toolu_p", "scan_library"),
    tool("toolu_q", "propose_changes", input),
    say("plan's up."),
  ];

  const planOf = (t: Awaited<ReturnType<typeof setup>>) => {
    const last = t.events.filter((e) => e.type === "plan").at(-1);

    if (last?.type !== "plan") throw new Error("no plan event");

    return last.record;
  };

  const recordOf = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
    t.events
      .flatMap((e) => (e.type === "plan" && e.record.plan.id === id ? [e.record] : []))
      .at(-1);

  it("stores a proposal and writes nothing until the user applies it", async () => {
    const t = await setup(proposeTurn());
    await t.receive(send("clean up"));
    const record = planOf(t);
    expect(record.status).toBe("proposed");
    expect(record.plan.changes.map((c) => [c.op, c.path, c.to])).toEqual([
      ["trash", "/Movies/www.Ripgrove.to.exe", null],
      ["rename", haze, "Haze (1995).mkv"],
      ["move", "/Alvex (1979).mkv", "/Movies/Alvex (1979)/Alvex (1979).mkv"],
    ]);
    expect(writes(t)).toEqual([]);
  });

  it("applies only what the user kept, in order, creating the missing folder", async () => {
    const t = await setup(proposeTurn());
    await t.receive(send("clean up"));
    const { plan } = planOf(t);
    await t.receive({ type: "apply", plan: plan.id, exclude: ["c2"] });
    const folderId: unknown = expect.any(String);
    expect(writes(t)).toEqual([
      ["/v2/files/delete", { file_ids: "3" }],
      ["/v2/files/create-folder", { name: "Alvex (1979)", parent_id: "1" }],
      ["/v2/files/move", { file_ids: "4", parent_id: folderId }],
    ]);
    const record = planOf(t);
    expect(record.status).toBe("done");
    expect(record.run?.steps.map((s) => [s.change, s.state])).toEqual([
      ["c1", "done"],
      ["c3", "done"],
    ]);
  });

  it("refuses to trash when put.io's trash is off, since delete would be permanent", async () => {
    const t = await setup(proposeTurn(), { trashEnabled: false });
    await t.receive(send("clean up"));
    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: [] });
    expect(writes(t).map(([p]) => p)).not.toContain("/v2/files/delete");
    expect(planOf(t).run?.steps.find((s) => s.change === "c1")).toMatchObject({ state: "failed" });
  });

  it("keeps going past a failed change, and retry runs only the failures", async () => {
    const t = await setup(proposeTurn(), { failWrites: [2] });
    await t.receive(send("clean up"));
    const id = planOf(t).plan.id;
    await t.receive({ type: "apply", plan: id, exclude: [] });
    expect(planOf(t).run?.steps.map((s) => s.state)).toEqual(["done", "failed", "done"]);
    const before = writes(t).length;
    await t.receive({ type: "retry", plan: id, operation: "apply", revision: 0 });
    expect(writes(t).slice(before)).toEqual([
      ["/v2/files/rename", { file_id: "2", name: "Haze (1995).mkv" }],
    ]);
  });

  it("rejects a replayed retry after restart and an apply retry after a failed undo", async () => {
    const failWrites = [2];
    const t = await setup(proposeTurn(), { failWrites });
    await t.receive(send("clean up"));
    const plan = planOf(t).plan.id;
    await t.receive({ type: "apply", plan, exclude: [] });
    const retry = { type: "retry", plan, operation: "apply", revision: 0 } as const;
    await t.receive(retry);
    const cold = await t.restart();
    const before = writes(t).length;
    await cold.receive(retry);
    expect(writes(t)).toHaveLength(before);
    failWrites.push(4);
    await cold.receive({ type: "undo", plan });
    expect(planOf(t).undo?.steps.some((s) => s.state === "failed")).toBe(true);
    const after = writes(t).length;
    await cold.receive({ ...retry, revision: 1 });
    expect(writes(t)).toHaveLength(after);
    failWrites.length = 0;
    await cold.receive({ ...retry, operation: "undo", revision: 1 });
    expect(writes(t)).toHaveLength(after + 1);
  });

  it("stops a partial undo on expiry and retries only unfinished writes after signing in", async () => {
    const unauthorizedWrites: Array<number> = [];
    const t = await setup(proposeTurn(), { unauthorizedWrites });
    await t.receive(send("clean up"));
    const plan = planOf(t).plan.id;
    await t.receive({ type: "apply", plan, exclude: [] });
    unauthorizedWrites.push(2);
    const before = writes(t).length;
    await t.receive({ type: "undo", plan });
    const undo = planOf(t).undo;
    expect(undo?.steps.map((s) => s.state)).toEqual(["done", "failed", "failed"]);
    expect(undo?.steps[1]?.maybeApplied).not.toBe(true);
    expect(writes(t).slice(before)).toHaveLength(2);
    expect(t.store.token() === null).toBe(true);
    unauthorizedWrites.length = 0;
    const cold = await t.restart();
    await Effect.runPromise(cold.agent.setAuth("replacement", "altay", null));
    await cold.receive({ type: "retry", operation: "undo", revision: 0, plan });
    expect(planOf(t).undo?.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(
      writes(t)
        .slice(before)
        .filter(([path]) => path === "/v2/trash/restore"),
    ).toHaveLength(1);
  });

  it("reports a failed post-write scan after restart without losing the successful write", async () => {
    const t = await setup([...proposeTurn(), say("ok")], { unauthorizedAfter: 2 });
    await t.receive(send("clean up"));
    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: ["c2", "c3"] });
    expect(planOf(t).run?.steps.map((s) => s.state)).toEqual(["done"]);
    const cold = await t.restart();
    await cold.receive(send("what changed?"));

    const context = JSON.stringify(
      t.store
        .history()
        .filter((m) => m.role === "user")
        .at(-1)?.content,
    );

    expect(context).toContain("1 done, 0 failed");
    expect(context).toContain("snapshot may be stale");
  });

  it("undoes the done steps last first, once: restore from trash, rename and move back", async () => {
    const t = await setup(proposeTurn(), { failWrites: [2] });
    await t.receive(send("clean up"));
    const id = planOf(t).plan.id;
    await t.receive({ type: "apply", plan: id, exclude: [] });
    const before = writes(t).length;
    await t.receive({ type: "undo", plan: id });
    await t.receive({ type: "undo", plan: id });
    expect(writes(t).slice(before)).toEqual([
      ["/v2/files/move", { file_ids: "4", parent_id: "0" }],
      ["/v2/trash/restore", { file_ids: "3" }],
    ]);
    const record = planOf(t);
    expect(record.status).toBe("undone");
    expect(record.run?.steps.map((s) => s.state)).toEqual(["done", "failed", "done"]);
  });

  it("rescans until put.io's background restore shows the file again", async () => {
    const trash = JSON.stringify({
      title: "junk",
      changes: [{ op: "trash", path: "/Movies/www.Ripgrove.to.exe", to: null }],
    });

    const t = await setup(proposeTurn(trash), { restoreLagListings: 2 });
    await t.receive(send("trash it"));
    const id = planOf(t).plan.id;
    await t.receive({ type: "apply", plan: id, exclude: [] });
    const before = t.putio.log.length;
    await t.receive({ type: "undo", plan: id });
    expect(
      t.putio.log.slice(before).filter((r) => r.url.pathname === "/v2/files/list"),
    ).toHaveLength(4);
    expect(t.store.snapshot().some((f) => f.id === 3)).toBe(true);
  });

  it("takes a renamed or moved video's subtitles along, and nothing else", async () => {
    const t = await setup(
      proposeTurn(
        JSON.stringify({
          title: "names",
          changes: [
            { op: "rename", path: haze, to: "Haze (1995).mkv" },
            { op: "move", path: "/Alvex (1979).mkv", to: "/Movies/Alvex (1979).mkv" },
          ],
        }),
      ),
      {
        files: [
          ...library,
          file(5, 1, "Haze.1995.1080p.BluRay.x264-GRP.eng.srt", "TEXT", 100),
          file(6, 1, "Haze.1995.1080p.BluRay.x264-GRP-forced.en.ass", "TEXT", 100),
          file(7, 1, "Haze.1995.1080p.BluRay.x264-GRP.nfo", "TEXT", 100),
          file(8, 0, "Alvex (1979).srt", "TEXT", 100),
        ],
      },
    );

    await t.receive(send("rename"));
    expect(planOf(t).plan.changes.map((c) => [c.op, c.path, c.to])).toEqual([
      ["rename", haze, "Haze (1995).mkv"],
      ["rename", "/Movies/Haze.1995.1080p.BluRay.x264-GRP.eng.srt", "Haze (1995).eng.srt"],
      [
        "rename",
        "/Movies/Haze.1995.1080p.BluRay.x264-GRP-forced.en.ass",
        "Haze (1995)-forced.en.ass",
      ],
      ["move", "/Alvex (1979).mkv", "/Movies/Alvex (1979).mkv"],
      ["move", "/Alvex (1979).srt", "/Movies/Alvex (1979).srt"],
    ]);
  });

  it("undoes a rename back to the old name", async () => {
    const rename = JSON.stringify({
      title: "names",
      changes: [{ op: "rename", path: haze, to: "Haze (1995).mkv" }],
    });

    const t = await setup(proposeTurn(rename));
    await t.receive(send("rename"));
    const id = planOf(t).plan.id;
    await t.receive({ type: "apply", plan: id, exclude: [] });
    await t.receive({ type: "undo", plan: id });
    expect(writes(t)).toEqual([
      ["/v2/files/rename", { file_id: "2", name: "Haze (1995).mkv" }],
      ["/v2/files/rename", { file_id: "2", name: "Haze.1995.1080p.BluRay.x264-GRP.mkv" }],
    ]);
  });

  const applied = async (input: string, opts: Parameters<typeof setup>[1] = {}) => {
    const t = await setup(proposeTurn(input), opts);
    await t.receive(send("go"));
    const id = planOf(t).plan.id;
    await t.receive({ type: "apply", plan: id, exclude: [] });

    return { t, id };
  };

  it("moves into a folder the same plan renamed, without making a second one", async () => {
    const { t } = await applied(
      JSON.stringify({
        title: "films",
        changes: [
          { op: "rename", path: "/Movies", to: "Films" },
          { op: "move", path: "/Alvex (1979).mkv", to: "/Films/Alvex (1979).mkv" },
        ],
      }),
    );

    expect(writes(t)).toEqual([
      ["/v2/files/rename", { file_id: "1", name: "Films" }],
      ["/v2/files/move", { file_ids: "4", parent_id: "1" }],
    ]);
  });

  it("undoes into the folders files came from, even after those folders moved", async () => {
    const { t, id } = await applied(
      JSON.stringify({
        title: "archive",
        changes: [
          { op: "move", path: "/Movies", to: "/Old/Movies" },
          { op: "move", path: haze, to: "/Haze.mkv" },
        ],
      }),
    );

    const before = writes(t).length;
    await t.receive({ type: "undo", plan: id });
    expect(writes(t).slice(before)).toEqual([
      ["/v2/files/move", { file_ids: "2", parent_id: "1" }],
      ["/v2/files/rename", { file_id: "2", name: "Haze.1995.1080p.BluRay.x264-GRP.mkv" }],
      ["/v2/files/move", { file_ids: "1", parent_id: "0" }],
    ]);
  });

  it("undoes renames and trash inside a folder the same plan then moved", async () => {
    const { t, id } = await applied(
      JSON.stringify({
        title: "tidy",
        changes: [
          { op: "trash", path: "/Movies/www.Ripgrove.to.exe", to: null },
          { op: "rename", path: haze, to: "Haze (1995).mkv" },
          { op: "move", path: "/Movies", to: "/Films/Movies" },
        ],
      }),
    );

    const before = writes(t).length;
    await t.receive({ type: "undo", plan: id });
    expect(planOf(t).undo?.steps.map((s) => [s.state, s.error])).toEqual([
      ["done", null],
      ["done", null],
      ["done", null],
    ]);
    expect(writes(t).slice(before)).toEqual([
      ["/v2/files/move", { file_ids: "1", parent_id: "0" }],
      ["/v2/files/rename", { file_id: "2", name: "Haze.1995.1080p.BluRay.x264-GRP.mkv" }],
      ["/v2/trash/restore", { file_ids: "3" }],
    ]);
  });

  it("undo skips an unconfirmed rename when the original name is already present", async () => {
    const { t, id } = await applied(proposal, { dropWrites: [2] });
    expect(planOf(t).run?.steps[1]).toMatchObject({ state: "failed", maybeApplied: true });
    const before = writes(t).length;
    await t.receive({ type: "undo", plan: id });
    expect(
      writes(t)
        .slice(before)
        .some(([path]) => path === "/v2/files/rename"),
    ).toBe(false);
    expect(planOf(t).undo?.steps.every((s) => s.state === "done")).toBe(true);
  });

  it("recognizes a landed rename on retry and keeps it in undo", async () => {
    const failWrites: Array<number> = [];
    const { t, id } = await applied(proposal, { loseWriteAnswers: [2], failWrites });
    expect(planOf(t).run?.steps[1]).toMatchObject({
      change: "c2",
      state: "failed",
      maybeApplied: true,
    });
    failWrites.push(2);
    const before = writes(t);
    await t.receive({ type: "retry", plan: id, operation: "apply", revision: 0 });
    expect(planOf(t).run?.steps[1]).toMatchObject({ state: "done" });
    expect(writes(t)).toEqual(before);
    await t.receive({ type: "undo", plan: id });
    expect(writes(t).at(-2)).toEqual([
      "/v2/files/rename",
      { file_id: "2", name: "Haze.1995.1080p.BluRay.x264-GRP.mkv" },
    ]);
  });

  it("on retry, counts a trash whose answer was lost and whose file is gone as done, and runs the rest", async () => {
    const failWrites = [2];
    const { t, id } = await applied(proposal, { loseWriteAnswers: [3], failWrites });
    expect(planOf(t).run?.steps.map((s) => s.state)).toEqual(["failed", "failed", "done"]);
    failWrites.length = 0;
    const before = writes(t).length;
    await t.receive({ type: "retry", plan: id, operation: "apply", revision: 0 });
    expect(planOf(t).run?.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(writes(t).slice(before)).toEqual([
      ["/v2/files/rename", { file_id: "2", name: "Haze (1995).mkv" }],
    ]);
  });

  it("fails a run when the put.io sign-in is gone, instead of leaving it applying", async () => {
    const t = await setup(proposeTurn());
    await t.receive(send("go"));
    t.store.deleteToken();
    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: [] });
    expect(writes(t)).toEqual([]);
    expect(planOf(t).status).toBe("done");
    expect(planOf(t).run?.steps.map((s) => s.error)).toEqual(
      Array(3).fill("put.io signed you out; sign in again"),
    );
  });

  it("frees the run slot only after a run whose setup crashed is saved as finished", async () => {
    const t = await setup(proposeTurn());
    await t.receive(send("go"));
    vi.spyOn(t.store, "token").mockImplementationOnce(() => {
      throw new Error("SQLite is gone");
    });
    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: [] });
    expect([t.store.plans().map((p) => p.record.status), writes(t)]).toEqual([["done"], []]);
  });

  it("keeps a discard whose save failed retryable, so a second click sticks across a restart", async () => {
    const t = await setup(proposeTurn());
    await t.receive(send("go"));
    const id = planOf(t).plan.id;

    const gone = () => {
      throw new Error("SQLite is gone");
    };

    vi.spyOn(t.store, "savePlan").mockImplementationOnce(gone).mockImplementationOnce(gone);

    const first = await Effect.runPromiseExit(
      t.agent.receive(frame({ type: "discard", plan: id })),
    );

    await t.settle();
    expect([Exit.isFailure(first), t.store.plans().map((p) => p.record.status)]).toEqual([
      true,
      ["proposed"],
    ]);
    await t.receive({ type: "discard", plan: id });
    const restarted = await t.restart();
    expect(
      restarted.agent.greeting().flatMap((e) => (e.type === "plan" ? [e.record.status] : [])),
    ).toEqual(["discarded"]);
  });

  it("checks the folder a run started in, and keeps its scans out of the snapshot of the folder a turn switched to", async () => {
    let release = () => {};

    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });

    const rename = JSON.stringify({
      title: "tidy",
      changes: [{ op: "rename", path: haze, to: "Haze (1995).mkv" }],
    });

    const row = (id: number, parent: number, name: string, path: string, type: string) => ({
      id,
      parent_id: parent,
      name,
      path,
      depth: path.split("/").length - 1,
      size: 1,
      file_type: type,
      content_type: null,
      extension: null,
      crc32: null,
      created_at: "2026-01-01T00:00:00",
      first_accessed_at: null,
    });

    const seed = (store: ReturnType<typeof makeStore>) => {
      scanned("2026-01-01T00:00:00.000Z")(store);
      store.saveSnapshot(
        [
          row(1, 0, "Movies", "/Movies", "FOLDER"),
          row(2, 1, "Haze.1995.1080p.BluRay.x264-GRP.mkv", haze, "VIDEO"),
          row(4, 0, "Alvex (1979).mkv", "/Alvex (1979).mkv", "VIDEO"),
        ],
        0,
      );
    };

    const t = await setup(
      [
        tool("toolu_r", "propose_changes", rename),
        say("plan's up."),
        tool("toolu_m", "scan_library"),
        say("scanned."),
      ],
      { seed, holdFirstListing: slow },
    );

    t.agent.connected();
    await Effect.runPromise(t.agent.receive(send("rename it")));
    await vi.waitFor(() => expect(t.events.some((e) => e.type === "plan")).toBe(true));
    await vi.waitFor(() => expect(t.agent.state().busy).toBe(false));
    const id = planOf(t).plan.id;
    await Effect.runPromise(t.agent.receive(frame({ type: "apply", plan: id, exclude: [] })));
    await Effect.runPromise(
      t.agent.receive(
        frame({ type: "send", text: "scan movies", folder: { id: 1, name: "Movies" } }),
      ),
    );
    release();
    await t.settle();
    expect([
      recordOf(t, id)?.run?.steps.map((s) => [s.state, s.error]),
      writes(t),
      t.store.secret("snapshot_root"),
    ]).toEqual([
      [["done", null]],
      [["/v2/files/rename", { file_id: "2", name: "Haze (1995).mkv" }]],
      "1",
    ]);
    expect(t.store.snapshot().map((f) => f.name)).toContain("Haze (1995).mkv");
  });

  it("refuses to apply a plan in another target folder than the one it was made in", async () => {
    const t = await setup([...proposeTurn(), say("ok.")]);
    await t.receive(send("go"));
    await t.receive({ type: "send", text: "now Movies", folder: { id: 1, name: "Movies" } });
    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: [] });
    expect(writes(t)).toEqual([]);
    expect(
      planOf(t).run?.steps.every(
        (s) => s.state === "failed" && s.error === "made in Your Files; switch back to it first",
      ),
    ).toBe(true);
  });

  it("rejects a proposal against a scan of another folder", async () => {
    const t = await setup([
      ...proposeTurn(),
      tool("toolu_r", "propose_changes", proposal),
      say("rescanning."),
    ]);

    await t.receive(send("go"));
    await t.receive({ type: "send", text: "same in Movies", folder: { id: 1, name: "Movies" } });
    expect(t.events.filter((e) => e.type === "plan")).toHaveLength(1);
    expect(JSON.stringify(t.store.history().at(-2))).toContain(
      "The last scan is of another folder",
    );
  });

  it("follows folders the plan already renamed when a later change names their old path", async () => {
    const { t } = await applied(
      JSON.stringify({
        title: "nested",
        changes: [
          { op: "rename", path: "/A", to: "B" },
          { op: "rename", path: "/A/C", to: "D" },
          { op: "move", path: "/x.txt", to: "/B/C/x.txt" },
        ],
      }),
      {
        files: [
          file(10, 0, "A", "FOLDER"),
          file(11, 10, "C", "FOLDER"),
          file(12, 0, "x.txt", "TEXT", 10),
        ],
      },
    );

    const created = writes(t).find(([p]) => p === "/v2/files/create-folder");
    expect(created?.[1]).toEqual({ name: "C", parent_id: "10" });
    expect(writes(t).filter(([p]) => p === "/v2/files/move")).not.toContainEqual([
      "/v2/files/move",
      { file_ids: "12", parent_id: "11" },
    ]);
  });

  it("knows where a moved folder is when its rename fails", async () => {
    const { t } = await applied(
      JSON.stringify({
        title: "partial",
        changes: [
          { op: "move", path: "/A", to: "/B/C" },
          { op: "move", path: "/x.txt", to: "/A/x.txt" },
        ],
      }),
      {
        files: [
          file(10, 0, "A", "FOLDER"),
          file(13, 0, "B", "FOLDER"),
          file(12, 0, "x.txt", "TEXT", 10),
        ],
        failRenames: [10],
      },
    );

    expect(planOf(t).run?.steps.map((s) => s.state)).toEqual(["failed", "done"]);
    expect(writes(t).find(([p]) => p === "/v2/files/create-folder")?.[1]).toEqual({
      name: "A",
      parent_id: "0",
    });
  });

  it("rejects a plan whose subtitles would land on one path", async () => {
    const files = [
      file(20, 0, "A.mkv", "VIDEO", 2 ** 30),
      file(21, 0, "A.srt", "TEXT", 10),
      file(22, 0, "B.mp4", "VIDEO", 2 ** 30),
      file(23, 0, "B.srt", "TEXT", 10),
    ];

    const bad = JSON.stringify({
      title: "x",
      changes: [
        { op: "rename", path: "/A.mkv", to: "X.mkv" },
        { op: "rename", path: "/B.mp4", to: "X.mp4" },
      ],
    });

    const t = await setup(proposeTurn(bad), { files });
    await t.receive(send("go"));
    expect(t.events.filter((e) => e.type === "plan")).toHaveLength(0);
    expect(JSON.stringify(t.store.history())).toContain("/X.srt: two changes end there");
  });

  it("uses show years outside the requested folder without renaming outside it", async () => {
    const t = await setup(
      [
        tool("scan", "scan_library"),
        tool(
          "names",
          "plan_media_renames",
          JSON.stringify({ within: "/Anvor (1981)", media: "episodes" }),
        ),
        say("ready."),
      ],
      {
        files: [
          file(1, 0, "Anvor (1981)", "FOLDER"),
          file(2, 1, "Season 1", "FOLDER"),
          file(3, 2, "Anvor.S01E02.720p.mkv", "VIDEO", 2 ** 30),
          file(4, 0, "Anvor.2011.S01E03.mkv", "VIDEO", 2 ** 30),
          file(5, 1, "Haze.1995.1080p.mkv", "VIDEO", 2 ** 30),
        ],
      },
    );

    await t.receive(send("rename episodes in Anvor (1981)"));
    expect(planOf(t).plan.changes.map((c) => c.to)).toEqual(["Anvor 1981 s01e02.mkv"]);
  });

  it("previews a whole library once, keeps ambiguous names out, and undoes the approved renames", async () => {
    const episodes = Array.from({ length: 500 }, (_, i) =>
      file(i + 1, 0, `Sevenfold.S01E${i + 1}.WEB-DL.mkv`, "VIDEO", 2 ** 30),
    );

    const files = [
      ...episodes,
      file(501, 0, "Haze.1995.1080p.WEB-DL.MKV", "VIDEO", 2 ** 30),
      file(502, 0, "Haze.1995.1080p.WEB-DL.en.srt", "TEXT"),
      file(503, 0, "Anvor.1981.S01E01.mkv", "VIDEO", 2 ** 30),
      file(504, 0, "Anvor.2011.S01E01.mkv", "VIDEO", 2 ** 30),
      file(505, 0, "Anvor.S01E02.mkv", "VIDEO", 2 ** 30),
      file(506, 0, "Alvex.1979.mkv", "VIDEO", 2 ** 30),
      file(507, 0, "Dunmar.S01E01.720p.mkv", "VIDEO", 2 ** 30),
      file(508, 0, "Dunmar.S01E01.1080p.mkv", "VIDEO", 2 ** 30),
    ];

    const t = await setup(
      [
        tool("scan", "scan_library"),
        tool("names", "plan_media_renames", JSON.stringify({ within: "", media: "both" })),
        say("ready."),
      ],
      { files },
    );

    await t.receive(send("rename all movies and episodes"));
    expect(decodeOutput(t.toolOutput("names"))).toMatchObject({
      changes: 504,
      skipped: 4,
      remaining: 0,
    });
    expect(t.toolOutput("names")).not.toContain("Sevenfold");
    const { plan } = planOf(t);
    expect(t.store.plans()).toHaveLength(1);
    const media = t.store.plans()[0]?.record.plan.media;
    expect(media?.shows.c1).toBe("Sevenfold");
    expect(media?.totalSkipped).toBe(4);
    expect(media?.skipped.map((s) => s.path)).toContain("/Alvex.1979.mkv");
    expect(plan.changes.map((c) => c.to)).toEqual(
      expect.arrayContaining([
        "Sevenfold s01e01.mkv",
        "Sevenfold s01e500.mkv",
        "Haze 1995 1080p.MKV",
        "Haze 1995 1080p.en.srt",
        "Anvor 1981 s01e01.mkv",
        "Anvor 2011 s01e01.mkv",
      ]),
    );
    expect(writes(t)).toEqual([]);
    await t.receive({ type: "apply", plan: plan.id, exclude: [] });
    expect(planOf(t).status).toBe("done");
    expect(writes(t)).toHaveLength(504);
    await t.receive({ type: "undo", plan: plan.id });
    expect(planOf(t).status).toBe("undone");
    expect(
      t.store
        .snapshot()
        .map((f) => f.name)
        .sort(),
    ).toEqual(files.map((f) => f.name).sort());
  }, 30_000);

  it("plans a media server layout in code, keeps the change list out of the model's context, and applies it", async () => {
    const layoutInput = JSON.stringify({ movies: "/Movies", shows: "/TV Shows", within: "" });

    const t = await setup([
      tool("toolu_s", "scan_library"),
      tool("toolu_l", "plan_layout", layoutInput),
      say("plan's up."),
    ]);

    await t.receive(send("make it work with plex"));
    const record = planOf(t);

    expect(record.plan.changes.map((c) => [c.op, c.path, c.to])).toEqual([
      ["move", "/Alvex (1979).mkv", "/Movies/Alvex (1979)/Alvex (1979).mkv"],
      ["move", haze, "/Movies/Haze (1995)/Haze (1995).mkv"],
    ]);
    const sentToModel = JSON.stringify(t.anthropic.requests.at(-1)?.body.messages.at(-1));

    expect(sentToModel).toContain(`\\"changes\\":2`);
    expect(sentToModel).not.toContain("Haze (1995).mkv");
    await t.receive({ type: "apply", plan: record.plan.id, exclude: [] });
    expect(planOf(t).run?.steps.map((s) => s.state)).toEqual(["done", "done"]);
    expect(
      t.putio.log
        .filter((r) => r.url.pathname === "/v2/files/create-folder")
        .map((r) => r.body.get("name")),
    ).toEqual(["Alvex (1979)", "Haze (1995)"]);
  });

  const twoPlans = async (
    first: [string, string],
    second: [string, string],
    opts: Parameters<typeof setup>[1] = {},
  ) => {
    const rename = ([path, to]: [string, string]) =>
      JSON.stringify({ title: to, changes: [{ op: "rename", path, to }] });

    const t = await setup(
      [
        tool("toolu_s", "scan_library"),
        tool("toolu_a", "propose_changes", rename(first)),
        tool("toolu_b", "propose_changes", rename(second)),
        say("two plans."),
      ],
      opts,
    );

    await t.receive(send("go"));

    const [a, b] = t.events.flatMap((e) =>
      e.type === "plan" && e.record.status === "proposed" ? [e.record.plan.id] : [],
    );

    return { t, a: a ?? "", b: b ?? "" };
  };

  it("refuses to apply a plan the library has moved on from", async () => {
    const { t, a, b } = await twoPlans([haze, "Haze (1995).mkv"], [haze, "Haze.mkv"]);
    await t.receive({ type: "apply", plan: a, exclude: [] });
    const before = writes(t).length;

    await t.receive({ type: "apply", plan: b, exclude: [] });
    expect(writes(t).length).toBe(before);
    expect(recordOf(t, b)?.run?.steps[0]?.error).toMatch(/^the library changed since this plan/);
  });

  it("checks put.io itself before a run, so a rename made elsewhere since the scan stops it", async () => {
    const t = await setup(
      proposeTurn(
        JSON.stringify({
          title: "x",
          changes: [{ op: "rename", path: haze, to: "Haze (1995).mkv" }],
        }),
      ),
    );

    await t.receive(send("go"));
    await t.putio.fetch("https://api.put.io/v2/files/rename", {
      method: "POST",
      body: new URLSearchParams({ file_id: "2", name: "Haze.mkv" }),
    });
    const before = writes(t).length;

    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: [] });
    expect(writes(t).length).toBe(before);
    expect(planOf(t).run?.steps[0]?.error).toBe(
      `the library changed since this plan (${haze} moved or is gone); ask for a new one`,
    );
  });

  it("won't retry onto a name another plan took since", async () => {
    const { t, a, b } = await twoPlans(
      [haze, "Haze (1995).mkv"],
      ["/Movies/www.Ripgrove.to.exe", "Haze (1995).mkv"],
      { failWrites: [2] },
    );

    await t.receive({ type: "apply", plan: a, exclude: [] });
    await t.receive({ type: "apply", plan: b, exclude: [] });
    const before = writes(t).length;

    await t.receive({ type: "retry", plan: a, operation: "apply", revision: 0 });
    expect(writes(t).length).toBe(before);
    expect(recordOf(t, a)?.run?.steps[0]?.error).toBe(
      "the library changed since this plan (/Movies/Haze (1995).mkv is taken); ask for a new one",
    );
  });

  const oneAfterAnother = async (
    first: ProposeInput,
    second: ProposeInput,
    opts: Parameters<typeof setup>[1] = {},
  ) => {
    const t = await setup(
      [
        ...proposeTurn(JSON.stringify(first)),
        tool("toolu_b", "propose_changes", JSON.stringify(second)),
        say("plan's up."),
      ],
      opts,
    );

    await t.receive(send("first"));
    const firstId = planOf(t).plan.id;
    await t.receive({ type: "apply", plan: firstId, exclude: [] });
    await t.receive(send("second"));
    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: [] });

    return { t, first: firstId, before: writes(t).length };
  };

  it("won't undo onto a name another plan took since, and says to undo it by hand", async () => {
    const { t, first, before } = await oneAfterAnother(
      { title: "a", changes: [{ op: "rename", path: haze, to: "Haze (1995).mkv" }] },
      {
        title: "b",
        changes: [
          {
            op: "rename",
            path: "/Movies/www.Ripgrove.to.exe",
            to: "Haze.1995.1080p.BluRay.x264-GRP.mkv",
          },
        ],
      },
    );

    await t.receive({ type: "undo", plan: first });
    expect(writes(t).length).toBe(before);
    expect(planOf(t).undo?.steps.map((s) => [s.state, s.error])).toEqual([
      ["failed", `the library changed since this plan (${haze} is taken); undo it by hand`],
    ]);
  });

  it("won't undo a file another plan has moved on since", async () => {
    const { t, first, before } = await oneAfterAnother(
      { title: "a", changes: [{ op: "rename", path: haze, to: "Haze (1995).mkv" }] },
      {
        title: "b",
        changes: [{ op: "move", path: "/Movies/Haze (1995).mkv", to: "/Haze (1995).mkv" }],
      },
    );

    await t.receive({ type: "undo", plan: first });
    expect(writes(t).length).toBe(before);
    expect(planOf(t).undo?.steps[0]?.error).toBe(
      "the library changed since this plan (/Movies/Haze (1995).mkv moved or is gone); undo it by hand",
    );
  });

  it("won't retry a file another plan has moved since it failed", async () => {
    const { t, first, before } = await oneAfterAnother(
      { title: "a", changes: [{ op: "rename", path: haze, to: "Haze (1995).mkv" }] },
      {
        title: "b",
        changes: [{ op: "move", path: haze, to: "/Haze.1995.1080p.BluRay.x264-GRP.mkv" }],
      },
      { failRenames: [2] },
    );

    await t.receive({ type: "retry", plan: first, operation: "apply", revision: 0 });
    expect(writes(t).length).toBe(before);
    expect(recordOf(t, first)?.run?.steps[0]?.error).toBe(
      `the library changed since this plan (${haze} moved or is gone); ask for a new one`,
    );
  });

  it("leaves a subtitle where it is when its video's move fails", async () => {
    const { t } = await applied(
      JSON.stringify({
        title: "x",
        changes: [{ op: "move", path: haze, to: "/Haze/Haze (1995).mkv" }],
      }),
      {
        files: [...library, file(5, 1, "haze.1995.1080p.bluray.x264-grp.EN.srt", "TEXT", 100)],
        failWrites: [2],
      },
    );

    expect(planOf(t).run?.steps.map((s) => [s.change, s.state, s.error])).toEqual([
      ["c1", "failed", "put.io /files/move → 400"],
      ["c1s1", "failed", "its video didn’t move"],
    ]);
    expect(t.putio.log.some((r) => r.body.get("file_ids") === "5")).toBe(false);
  });

  const rejection = async (changes: Array<{ op: string; path: string; to: string | null }>) => {
    const t = await setup(proposeTurn(JSON.stringify({ title: "x", changes })));
    await t.receive(send("go"));
    expect(t.events.some((e) => e.type === "plan")).toBe(false);

    return t.toolOutput("toolu_q");
  };

  it("rejects a proposal naming files outside the snapshot, and stores nothing", async () => {
    expect(await rejection([{ op: "trash", path: "/nope.txt", to: null }])).toContain(
      "not in the snapshot",
    );
  });

  it("rejects changes that collide: into or inside a trashed folder, onto one path, onto an existing name in any case", async () => {
    expect(
      await rejection([
        { op: "trash", path: "/Movies", to: null },
        { op: "move", path: "/Alvex (1979).mkv", to: "/Movies/Alvex (1979).mkv" },
      ]),
    ).toContain("lands in /Movies, which this plan trashes");
    expect(
      await rejection([
        { op: "trash", path: "/Movies", to: null },
        { op: "trash", path: "/Movies/www.Ripgrove.to.exe", to: null },
      ]),
    ).toContain("inside /Movies, which this plan trashes");
    expect(
      await rejection([
        { op: "move", path: "/Alvex (1979).mkv", to: "/Movies/x.mkv" },
        { op: "move", path: haze, to: "/Movies/X.mkv" },
      ]),
    ).toContain("two changes end there");
    expect(await rejection([{ op: "rename", path: haze, to: "WWW.RIPGROVE.TO.EXE" }])).toContain(
      "already exists there",
    );
  });

  it("leaves another cut's subtitles alone, and keeps subtitles with their video when it's left out", async () => {
    const t = await setup(
      proposeTurn(
        JSON.stringify({
          title: "names",
          changes: [{ op: "rename", path: "/Movies/Haze.mkv", to: "Haze (1995).mkv" }],
        }),
      ),
      {
        files: [
          file(1, 0, "Movies", "FOLDER"),
          file(2, 1, "Haze.mkv", "VIDEO", 2 ** 30),
          file(3, 1, "Haze.Extended.mkv", "VIDEO", 2 ** 30),
          file(4, 1, "Haze.Extended.srt", "TEXT", 100),
          file(5, 1, "Haze.en.srt", "TEXT", 100),
        ],
      },
    );

    await t.receive(send("rename"));
    const { plan } = planOf(t);
    expect(plan.changes.map((c) => [c.id, c.path])).toEqual([
      ["c1", "/Movies/Haze.mkv"],
      ["c1s1", "/Movies/Haze.en.srt"],
    ]);
    await t.receive({ type: "apply", plan: plan.id, exclude: ["c1"] });
    expect(writes(t)).toEqual([]);
  });

  it("handles frames in the order they arrive: a stop right after apply takes effect, a send to another folder doesn't refuse the run", async () => {
    const stopped = await setup(proposeTurn());
    await stopped.receive(send("clean up"));
    const id = planOf(stopped).plan.id;
    await Promise.all([
      Effect.runPromise(stopped.agent.receive(frame({ type: "apply", plan: id, exclude: [] }))),
      Effect.runPromise(stopped.agent.receive(frame({ type: "stopRun", plan: id }))),
    ]);
    const atStop = writes(stopped).length;
    await stopped.settle();
    expect([
      planOf(stopped).status,
      planOf(stopped).run?.steps.some((s) => s.error === "stopped"),
      writes(stopped).length,
    ]).toEqual(["done", true, atStop]);

    const moved = await setup([...proposeTurn(), say("ok.")]);
    await moved.receive(send("clean up"));
    const plan = planOf(moved).plan.id;
    await Promise.all([
      Effect.runPromise(moved.agent.receive(frame({ type: "apply", plan, exclude: [] }))),
      Effect.runPromise(
        moved.agent.receive(
          frame({ type: "send", text: "thanks", folder: { id: 1, name: "Movies" } }),
        ),
      ),
    ]);
    await moved.settle();
    expect(recordOf(moved, plan)?.run?.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
  });

  it("rescans after a stopped run", async () => {
    const t = await setup(proposeTurn());
    await t.receive(send("go"));
    const id = planOf(t).plan.id;
    const lists = () => t.putio.log.filter((r) => r.url.pathname === "/v2/files/list").length;
    const before = lists();
    await Effect.runPromise(t.agent.receive(frame({ type: "apply", plan: id, exclude: [] })));
    await t.receive({ type: "stopRun", plan: id });
    expect(planOf(t).status).toBe("done");
    expect(lists()).toBeGreaterThan(before);
  });

  it("resumes plans saved before and after plans were machines: a finished one undoes, one cut off mid-run settles", async () => {
    for (const legacy of [true, false]) {
      const t = await setup(proposeTurn());
      await t.receive(send("clean up"));
      const id = planOf(t).plan.id;
      await t.receive({ type: "apply", plan: id, exclude: [] });
      const { machine, ...saved } = t.store.plans()[0] ?? expect.fail("no stored plan");

      const old: StoredRecord = legacy
        ? saved
        : { ...saved, machine: machine ?? expect.fail("no snapshot") };

      t.store.savePlan(old);

      const finished = await t.restart();
      expect(
        finished.agent.greeting().flatMap((e) => (e.type === "plan" ? [e.record.status] : [])),
      ).toEqual(["done"]);
      await finished.receive({ type: "undo", plan: id });
      expect([planOf(t).status, planOf(t).undo?.steps.map((s) => s.state)]).toEqual([
        "undone",
        ["done", "done", "done"],
      ]);

      const run = saved.record.run ?? expect.fail("no run");
      const cutOff = ["done", "running", "queued"] as const;

      const cut = {
        ...run,
        steps: run.steps.map((s, i) => ({ ...s, state: cutOff[i] ?? "queued", error: null })),
      };

      const record = { ...old.record, status: "applying" as const, run: cut };

      if (legacy) t.store.savePlan({ ...old, record });
      else {
        const snapshot = Schema.StructWithRest(Schema.Struct({ context: Schema.JsonObject }), [
          Schema.JsonObject,
        ]);

        const persisted = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.StructWithRest(Schema.Struct({ snapshot }), [Schema.JsonObject]),
          ),
        )(old.machine);

        const applying = {
          ...persisted,
          snapshot: {
            ...persisted.snapshot,
            value: "applying",
            context: { ...persisted.snapshot.context, run: cut },
          },
        };

        t.store.savePlan({ ...old, machine: JSON.stringify(applying) });
      }

      const before = writes(t).length;
      const evicted = await t.restart();
      await t.settle();
      expect(writes(t).length).toBe(before);

      const settled = evicted.agent
        .greeting()
        .flatMap((e) => (e.type === "plan" ? [e.record] : []))[0];

      expect([
        settled?.status,
        settled?.run?.steps.map((s) => [s.state, s.error, s.maybeApplied ?? false]),
      ]).toEqual([
        "done",
        [
          ["done", null, false],
          ["failed", "interrupted", true],
          ["failed", "interrupted", false],
        ],
      ]);
    }
  });

  it("keeps a plan the model was told about reported when a restart meets a stale frame for it", async () => {
    const t = await setup([...proposeTurn(), say("done.")]);
    await t.receive(send("clean up"));
    const id = planOf(t).plan.id;
    await t.receive({ type: "apply", plan: id, exclude: [] });
    await t.receive(send("thanks"));
    const restarted = await t.restart();
    await restarted.receive({ type: "discard", plan: id });
    expect(t.store.plans().map((p) => [p.record.status, p.reported])).toEqual([["done", true]]);
  });

  it("does not consume pending plan news when replay is invalid", async () => {
    const t = await setup(proposeTurn());
    await t.receive(send("clean up"));
    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: [] });
    t.store.append({ role: "assistant", content: [{ type: "thinking", thinking: "unsigned" }] });
    const restarted = await t.restart();
    expect(t.store.plans().map((p) => p.reported)).toEqual([false]);
    await restarted.receive(send("thanks"));
    expect(t.store.plans().map((p) => p.reported)).toEqual([false]);
  });

  it("tells the model in the next context what happened to the plan", async () => {
    const t = await setup([...proposeTurn(), say("done.")]);
    await t.receive(send("clean up"));
    await t.receive({ type: "apply", plan: planOf(t).plan.id, exclude: ["c3"] });
    await t.receive(send("thanks"));

    const lastUser = t.store
      .history()
      .filter((m) => m.role === "user")
      .at(-1);

    const context = JSON.stringify(lastUser?.content);
    expect(context).toContain("The snapshot was rescanned.");
    expect(context).toContain(String.raw`applied plan \"clean up Movies\": 2 done, 0 failed`);
  });

  it("ends the turn once a question is asked, and takes the answer next", async () => {
    const ask = JSON.stringify({
      prompt: "which copy?",
      multi: false,
      options: [
        { label: "a", detail: null },
        { label: "b", detail: null },
      ],
    });

    const t = await setup([tool("toolu_a1", "ask_user", ask), say("keeping a.")]);

    await t.receive(send("which one?"));
    expect(t.anthropic.requests).toHaveLength(1);
    expect(t.agent.state().busy).toBe(false);
    expect(t.toolOutput("toolu_a1")).toContain('"prompt":"which copy?"');
    await t.receive(send("a"));
    expect(t.anthropic.requests).toHaveLength(2);
    expect(t.store.history().at(-1)).toMatchObject({ role: "assistant" });
  });

  it("ignores apply for a discarded plan or an unknown id", async () => {
    const t = await setup(proposeTurn());
    await t.receive(send("clean up"));
    const id = planOf(t).plan.id;
    await Effect.runPromise(t.agent.receive(frame({ type: "discard", plan: id })));
    await Effect.runPromise(t.agent.receive(frame({ type: "apply", plan: id, exclude: [] })));
    await t.receive({ type: "apply", plan: "made-up", exclude: [] });
    expect(planOf(t).status).toBe("discarded");
    expect(writes(t)).toEqual([]);
  });
});

const scanned =
  (at: string, root = 0) =>
  (store: ReturnType<typeof makeStore>) => {
    store.saveSnapshot(
      [
        {
          id: 4,
          parent_id: 0,
          name: "Alvex (1979).mkv",
          path: "/Alvex (1979).mkv",
          depth: 1,
          size: 1,
          file_type: "VIDEO",
          content_type: "video/x-matroska",
          extension: "mkv",
          crc32: null,
          created_at: "2026-01-01T00:00:00",
          first_accessed_at: null,
        },
      ],
      root,
    );
    store.saveState({
      ...store.loadState(Date.now()),
      lastAudit: { at, rootName: "Your Files", score: 90, items: 1 },
    });
  };

describe("library freshness", () => {
  const listings = (t: Awaited<ReturnType<typeof setup>>) =>
    t.putio.log.filter((r) => r.url.pathname === "/v2/files/list").length;

  it("rescans in the background when a browser connects to a stale or foreign snapshot, and not when it's fresh", async () => {
    const stale = await setup([], { seed: scanned("2026-01-01T00:00:00.000Z") });
    stale.agent.connected();
    await stale.settle();
    expect(listings(stale)).toBe(1);
    expect(stale.agent.state().lastAudit?.items).toBe(4);

    const foreign = await setup([], { seed: scanned(new Date().toISOString(), 1) });
    foreign.agent.connected();
    await foreign.settle();
    expect(listings(foreign)).toBe(1);

    const fresh = await setup([], { seed: scanned(new Date().toISOString()) });
    fresh.agent.connected();
    await fresh.settle();
    expect(listings(fresh)).toBe(0);
  });

  it("never lets a slow background refresh overwrite a newer scan of another folder", async () => {
    let release = () => {};

    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });

    const t = await setup([tool("toolu_m", "scan_library"), say("scanned.")], {
      seed: scanned("2026-01-01T00:00:00.000Z"),
      holdFirstListing: slow,
    });

    t.agent.connected();
    await Effect.runPromise(
      t.agent.receive(
        frame({ type: "send", text: "scan movies", folder: { id: 1, name: "Movies" } }),
      ),
    );

    await vi.waitFor(() => expect(t.anthropic.requests).toHaveLength(1));
    release();
    await t.settle();
    expect(t.store.secret("snapshot_root")).toBe("1");
    expect(t.agent.state().lastAudit?.rootName).toBe("Movies");
  });

  it("never lets a slow background refresh overwrite a newer scan of the same folder", async () => {
    let release = () => {};

    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });

    const t = await setup([tool("toolu_n", "scan_library"), say("scanned.")], {
      seed: scanned("2026-01-01T00:00:00.000Z"),
      holdFirstListing: slow,
    });

    t.agent.connected();
    await t.putio.fetch("https://api.put.io/v2/files/rename", {
      method: "POST",
      body: new URLSearchParams({ file_id: "4", name: "Alvexes (1986).mkv" }),
    });
    await Effect.runPromise(t.agent.receive(send("rescan")));
    await vi.waitFor(() => expect(t.anthropic.requests).toHaveLength(1));
    release();
    await t.settle();
    expect(t.store.snapshot().map((f) => f.name)).toContain("Alvexes (1986).mkv");
  });

  it("tells the model how old the last scan is", async () => {
    const t = await setup([say("ok.")], {
      seed: scanned(new Date(Date.now() - 42 * 60_000).toISOString()),
    });

    await t.receive(send("hi"));
    expect(JSON.stringify(t.anthropic.requests[0]?.body.messages.at(-1))).toContain(
      "Last scan: 42 minutes ago, 1 items",
    );
  });
});

describe("translate subtitles", () => {
  const files = [file(1, 0, "Movies", "FOLDER"), file(2, 1, "Haze (1995).mkv", "VIDEO", 2 ** 30)];

  const english =
    "1\n00:00:01,000 --> 00:00:02,000\nHello.\n\n2\n00:00:03,000 --> 00:00:04,500\n<i>Run!</i>\n";

  const scan = tool("toolu_s", "scan_library");
  const done = say("plan's up.");

  const proposeTurns = [
    scan,
    tool(
      "toolu_t",
      "propose_translation",
      JSON.stringify({
        paths: ["/Movies/Haze (1995).mkv", "/movies/HAZE (1995).mkv"],
        language: "tur",
      }),
    ),
    done,
  ];

  const matches = (yes: boolean) => say(JSON.stringify({ matches: yes }), { input: 1, output: 1 });

  const proposeChecking = (...checks: ReadonlyArray<ReturnType<typeof matches>>) => [
    ...proposeTurns.slice(0, 2),
    ...checks,
    ...proposeTurns.slice(2),
  ];

  const proposeAndApply = async (t: Awaited<ReturnType<typeof setup>>) => {
    await t.receive(send("turkish subtitles for haze"));
    const planId = t.store.plans()[0]?.record.plan.id ?? "";
    const m = month(Date.now());
    const before = t.store.used(m);
    await t.receive({ type: "apply", plan: planId, exclude: [] });

    return { planId, charged: t.store.used(m) - before };
  };

  it("translates the English subtitle with DeepSeek, keeps every timing, uploads it beside the video, and undo trashes only that file", async () => {
    const t = await setup(
      [
        ...proposeChecking(matches(true)),
        matches(true),
        say(
          JSON.stringify({
            sentences: [
              { id: 0, english: "Hello.", text: "Merhaba.\n\nNasılsın?" },
              { id: 1, english: "<i>Run!</i>", text: "<i>Koş!</i>" },
            ],
          }),
          { input: 1000, output: 1000 },
        ),
      ],
      {
        files,
        subtitles: {
          2: [
            {
              key: "k1",
              language_code: "eng",
              source: "opensubtitles_rest",
              name: "English",
              srt: english,
            },
          ],
        },
      },
    );

    const { planId, charged } = await proposeAndApply(t);

    expect(t.putio.uploads).toEqual([
      {
        name: "Haze (1995).tur.srt",
        parentId: 1,
        text: "1\n00:00:01,000 --> 00:00:02,000\nMerhaba.\nNasılsın?\n\n2\n00:00:03,000 --> 00:00:04,500\n<i>Koş!</i>\n",
      },
    ]);
    expect(t.anthropic.requests.at(-1)?.body.model).toBe("deepseek-v4.1-flash:1214");
    expect(t.store.plans()[0]?.record.status).toBe("done");

    await t.receive({ type: "undo", plan: planId });

    const deleted = t.putio.log
      .filter((r) => r.url.pathname === "/v2/files/delete")
      .map((r) => r.body.get("file_ids"));

    const uploadedId = t.store.snapshot().find((f) => f.name === "Haze (1995).tur.srt")?.id;

    expect(deleted).toHaveLength(1);
    expect(deleted[0]).not.toBe("2");
    expect([uploadedId, charged]).toEqual([undefined, 1 + 1 * 5 + (1000 + 1000 * 5)]);
  });

  it("leaves credits available and skips the upload on a translation quota rejection", async () => {
    const t = await setup(
      [...proposeTurns, { kind: "error", status: 429, message: "weekly usage limit reached" }],
      {
        files,
        subtitles: {
          2: [{ key: "k1", language_code: "eng", source: "mkv", name: "English", srt: english }],
        },
      },
    );

    const { charged } = await proposeAndApply(t);
    expect(charged).toBe(0);
    expect(t.putio.uploads).toEqual([]);
    expect(t.store.plans()[0]?.record.run?.steps[0]?.error).toMatch(/try again later/);
    expect(t.agent.state().credits.blocked).toBeNull();
  });

  it("fails the step with the real reason when the model declines to translate", async () => {
    const t = await setup(
      [
        ...proposeChecking(matches(true)),
        matches(true),
        { kind: "sse", events: refusalTurn({ input: 1, output: 1 }) },
      ],
      {
        files,
        subtitles: {
          2: [
            {
              key: "k1",
              language_code: "eng",
              source: "opensubtitles_rest",
              name: "English",
              srt: english,
            },
          ],
        },
      },
    );

    await proposeAndApply(t);

    expect(t.putio.uploads).toEqual([]);
    expect(t.store.plans()[0]?.record.run?.steps.map((s) => [s.state, s.error])).toEqual([
      ["failed", "the model declined to translate this subtitle"],
    ]);
  });

  it("translates a sentence split across cues as one and spreads it back over those cues by length, re-asking for any sentence whose echoed English isn't its own", async () => {
    const split =
      "1\n00:00:01,000 --> 00:00:02,000\nThe\n\n2\n00:00:02,000 --> 00:00:04,000\ntools we use are good.\n\n3\n00:00:05,000 --> 00:00:06,000\n<i>Run!</i>\n";

    const reply = (sentences: ReadonlyArray<{ id: number; english: string; text: string }>) =>
      say(JSON.stringify({ sentences }));

    const t = await setup(
      [
        ...proposeTurns,
        reply([
          { id: 0, english: "Run!", text: "Koş!" },
          { id: 1, english: "<i>Run!</i>", text: "<i>Koş!</i>" },
        ]),
        reply([
          { id: 0, english: "The tools we use are good.", text: "Kullandığımız araçlar çok iyi." },
        ]),
      ],
      {
        files,
        subtitles: {
          2: [{ key: "k1", language_code: "eng", source: "mkv", name: "English", srt: split }],
        },
      },
    );

    await proposeAndApply(t);

    expect([
      t.anthropic.requests.at(-1)?.body.messages.at(-1)?.content,
      t.putio.uploads.map((u) => u.text),
    ]).toEqual([
      JSON.stringify({ before: [], sentences: [{ id: 0, text: "The tools we use are good." }] }),
      [
        "1\n00:00:01,000 --> 00:00:02,000\nKullandığımız\n\n2\n00:00:02,000 --> 00:00:04,000\naraçlar çok iyi.\n\n3\n00:00:05,000 --> 00:00:06,000\n<i>Koş!</i>\n",
      ],
    ]);
  });

  it("translates every episode under a season folder in one plan, leaving out ones that already have the language", async () => {
    const season = [
      file(30, 0, "Merovia", "FOLDER"),
      file(31, 30, "Season 2", "FOLDER"),
      file(32, 31, "Merovia S02E01.mkv", "VIDEO", 2 ** 30),
      file(33, 31, "Merovia S02E02.mkv", "VIDEO", 2 ** 30),
      file(34, 31, "Merovia S02E02.tur.srt", "TEXT", 100),
      file(35, 31, "Merovia S02E03.mkv", "VIDEO", 2 ** 30),
    ];

    const sub = [{ key: "k1", language_code: "eng", source: "mkv", name: "English", srt: english }];

    const translated = say(
      JSON.stringify({
        sentences: [
          { id: 0, english: "Hello.", text: "Merhaba." },
          { id: 1, english: "<i>Run!</i>", text: "<i>Koş!</i>" },
        ],
      }),
    );

    const t = await setup(
      [
        scan,
        tool(
          "toolu_t",
          "propose_translation",
          JSON.stringify({ paths: ["/Merovia/Season 2"], language: "tur" }),
        ),
        done,
        translated,
        translated,
      ],
      { files: season, subtitles: { 32: sub, 35: sub } },
    );

    await proposeAndApply(t);
    expect([
      decodeOutput(t.toolOutput("toolu_t")).already_translated,
      t.putio.uploads
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .map((u) => [u.name, u.parentId]),
      t.store.plans()[0]?.record.status,
    ]).toEqual([
      1,
      [
        ["Merovia S02E01.tur.srt", 31],
        ["Merovia S02E03.tur.srt", 31],
      ],
      "done",
    ]);
  });

  it("skips an OpenSubtitles match for another video and translates the next one", async () => {
    const drama = "1\n00:00:01,000 --> 00:00:02,000\nPut it down now!\n";

    const t = await setup(
      [
        ...proposeChecking(matches(false), matches(true)),
        matches(false),
        matches(true),
        say(
          JSON.stringify({
            sentences: [
              { id: 0, english: "Hello.", text: "Merhaba." },
              { id: 1, english: "<i>Run!</i>", text: "<i>Koş!</i>" },
            ],
          }),
        ),
      ],
      {
        files,
        subtitles: {
          2: [
            {
              key: "k1",
              language_code: "eng",
              source: "opensubtitles_rest",
              name: "English",
              srt: drama,
            },
            {
              key: "k2",
              language_code: "eng",
              source: "opensubtitles_rest",
              name: "English",
              srt: english,
            },
          ],
        },
      },
    );

    await proposeAndApply(t);

    expect([
      decodeOutput(t.anthropic.requests.at(-3)?.body.messages.at(-1)?.content),
      t.putio.uploads.map((u) => u.text),
    ]).toEqual([
      { video: "/Movies/Haze (1995).mkv", lines: ["Put it down now!"] },
      [
        "1\n00:00:01,000 --> 00:00:02,000\nMerhaba.\n\n2\n00:00:03,000 --> 00:00:04,500\n<i>Koş!</i>\n",
      ],
    ]);
  });

  it("leaves out, when proposing, videos whose English subtitle is missing or for another video, and says why", async () => {
    const three = [
      ...files,
      file(3, 1, "Alvex (1979).mkv", "VIDEO", 2 ** 30),
      file(4, 1, "Rondel (1998).mkv", "VIDEO", 2 ** 30),
    ];

    const propose = tool(
      "toolu_t",
      "propose_translation",
      JSON.stringify({ paths: ["/Movies"], language: "tur" }),
    );

    const t = await setup([scan, propose, matches(false), done], {
      files: three,
      subtitles: {
        2: [
          {
            key: "k1",
            language_code: "eng",
            source: "opensubtitles_rest",
            name: "English",
            srt: english,
          },
        ],
        3: [
          {
            key: "k2",
            language_code: "spa",
            source: "opensubtitles_rest",
            name: "Spanish",
            srt: english,
          },
        ],
        4: [{ key: "k3", language_code: "eng", source: "mkv", name: "English", srt: english }],
      },
    });

    await t.receive(send("turkish subtitles for my movies"));
    const out = decodeOutput(t.toolOutput("toolu_t"));

    expect([
      out.cant_translate,
      t.store.plans()[0]?.record.plan.changes.map((c) => c.path),
      t.putio.uploads,
    ]).toEqual([
      [
        { path: "/Movies/Alvex (1979).mkv", why: "put.io has no English subtitle for this video" },
        {
          path: "/Movies/Haze (1995).mkv",
          why: "put.io’s English subtitles are for a different video",
        },
      ],
      ["/Movies/Rondel (1998).mkv"],
      [],
    ]);
  });
});

describe("translate with a subtitle from OpenSubtitles", () => {
  const video = "Quiet.Harbor.S01E01.1080p.AMZN.WEB-DL.DD5.1.H.264-Kestrel.mkv";
  const files = [file(50, 0, "Quiet Harbor", "FOLDER"), file(51, 50, video, "VIDEO", 2 ** 30)];

  const srt = (end: string) =>
    `1\n00:00:01,000 --> 00:00:02,000\nHello.\n\n2\n01:44:00,000 --> ${end}\n<i>Run!</i>\n`;

  const fits = srt("01:45:00,000");
  const episode = { title: "Quiet Harbor", season: 1, episode: 1 };

  const subtitles = [
    {
      ...episode,
      fileId: 1,
      release: "Quiet.Harbor.S01E01.720p.HULU.WEBRip.DDP5.1.x264-Wren",
      srt: fits,
      downloads: 176_839,
    },
    {
      ...episode,
      fileId: 2,
      release: "Quiet.Harbor.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-Kestrel",
      srt: srt("01:55:00,000"),
      downloads: 10,
    },
    {
      ...episode,
      fileId: 3,
      release: "Quiet.Harbor.S01E01.720p.HDTV.x264-Moth",
      srt: fits,
      downloads: 49_850,
    },
    {
      ...episode,
      episode: 2,
      fileId: 4,
      release: "Quiet.Harbor.S01E02.1080p.AMZN.WEB-DL.DDP5.1.H.264-Kestrel",
      srt: fits,
      downloads: 9,
    },
  ];

  const propose = [
    tool("toolu_s", "scan_library"),
    tool(
      "toolu_t",
      "propose_translation",
      JSON.stringify({ paths: ["/Quiet Harbor"], language: "tur" }),
    ),
    say("plan's up."),
  ];

  const matches = say(JSON.stringify({ matches: true }), { input: 1, output: 1 });

  const translated = say(
    JSON.stringify({
      sentences: [
        { id: 0, english: "Hello.", text: "Merhaba." },
        { id: 1, english: "<i>Run!</i>", text: "<i>Koş!</i>" },
      ],
    }),
  );

  const proposeAndApply = async (t: Awaited<ReturnType<typeof setup>>) => {
    await t.receive(send("turkish subtitles for quiet harbor"));

    const proposed = {
      downloads: [...t.opensubtitles.downloads],
      plan: t.store.plans()[0]?.record.plan.changes.map((c) => c.path),
    };

    await t.receive({ type: "apply", plan: t.store.plans()[0]?.record.plan.id ?? "", exclude: [] });

    return proposed;
  };

  it("searches by show, season and episode when proposing, then downloads the closest release that fits the video's length and translates it", async () => {
    const t = await setup([...propose, matches, translated], { files, online: { subtitles } });

    const proposed = await proposeAndApply(t);

    expect([
      proposed,
      Object.fromEntries(t.opensubtitles.searches[0] ?? []),
      t.opensubtitles.downloads,
      t.putio.uploads.map((u) => [u.name, u.text]),
    ]).toEqual([
      { downloads: [], plan: [`/Quiet Harbor/${video}`] },
      {
        episode_number: "1",
        foreign_parts_only: "exclude",
        languages: "en",
        query: "quiet harbor",
        season_number: "1",
        type: "episode",
      },
      [2, 1],
      [
        [
          "Quiet.Harbor.S01E01.1080p.AMZN.WEB-DL.DD5.1.H.264-Kestrel.tur.srt",
          "1\n00:00:01,000 --> 00:00:02,000\nMerhaba.\n\n2\n01:44:00,000 --> 01:45:00,000\n<i>Koş!</i>\n",
        ],
      ],
    ]);
  });

  it("signs in to OpenSubtitles once for episodes translated in parallel, and matches a show named with its year", async () => {
    const named = [
      file(60, 0, "Lantern Street (2022)", "FOLDER"),
      ...[1, 2, 3].map((n) =>
        file(60 + n, 60, `Lantern Street (2022) - S01E0${n}.mkv`, "VIDEO", 2 ** 30),
      ),
    ];

    const show = [1, 2, 3].map((n) => ({
      title: "Lantern Street",
      season: 1,
      episode: n,
      fileId: 100 + n,
      release: `Lantern.Street.S01E0${n}.1080p.ATVP.WEB-DL-Wren`,
      srt: fits,
    }));

    const season = [
      tool("toolu_s", "scan_library"),
      tool(
        "toolu_t",
        "propose_translation",
        JSON.stringify({ paths: ["/Lantern Street (2022)"], language: "tur" }),
      ),
      say("plan's up."),
    ];

    const t = await setup([...season, matches, matches, matches], {
      files: named,
      online: { subtitles: show },
    });

    await t.receive(send("turkish subtitles for lantern street"));
    await t.receive({ type: "apply", plan: t.store.plans()[0]?.record.plan.id ?? "", exclude: [] });

    expect([t.opensubtitles.logins(), t.opensubtitles.downloads.toSorted((a, b) => a - b)]).toEqual(
      [1, [101, 102, 103]],
    );
  });

  it("fails the step, saying when the quota resets, once OpenSubtitles' daily downloads are used up", async () => {
    const t = await setup([...propose], { files, online: { subtitles, quota: 0 } });

    await proposeAndApply(t);

    expect([
      t.store.plans()[0]?.record.run?.steps.map((s) => [s.state, s.error]),
      t.putio.uploads,
    ]).toEqual([
      [
        [
          "failed",
          "OpenSubtitles’ daily download limit is used up; it resets in 11 hours and 4 minutes",
        ],
      ],
      [],
    ]);
  });

  it("leaves out, when proposing, an episode no one has an English subtitle for", async () => {
    const t = await setup([...propose], {
      files,
      online: { subtitles: subtitles.filter((s) => s.episode === 2) },
    });

    await t.receive(send("turkish subtitles for quiet harbor"));

    expect(decodeOutput(t.toolOutput("toolu_t")).cant_translate).toEqual([
      {
        path: `/Quiet Harbor/${video}`,
        why: "neither put.io nor OpenSubtitles has an English subtitle for this video",
      },
    ]);
  });
});

describe("translation context", () => {
  it("gives every batch the show's TMDB facts and the translator notes, and each later batch the lines before it", async () => {
    const video = "Quiet.Harbor.S01E01.1080p.WEB-DL-Kestrel.mkv";
    const files = [file(70, 0, "Quiet Harbor", "FOLDER"), file(71, 70, video, "VIDEO", 2 ** 30)];
    const lines = Array.from({ length: 61 }, (_, i) => `Line ${i}.`);

    const srt = lines
      .map(
        (l, i) =>
          `${i + 1}\n00:00:${String(i).padStart(2, "0")},000 --> 00:00:${String(i).padStart(2, "0")},500\n${l}\n`,
      )
      .join("\n");

    const everything = say(
      JSON.stringify({
        sentences: lines.map((l, id) => ({ id, english: l, text: `Satır ${id}.` })),
      }),
    );

    const t = await setup(
      [
        tool("toolu_s", "scan_library"),
        tool(
          "toolu_t",
          "propose_translation",
          JSON.stringify({ paths: ["/Quiet Harbor"], language: "tur" }),
        ),
        say("plan's up."),
        say(JSON.stringify({ notes: "Ada and Bram use informal sen." })),
        everything,
        everything,
      ],
      {
        files,
        subtitles: {
          71: [{ key: "k1", language_code: "eng", source: "mkv", name: "English", srt }],
        },
        tmdb: {
          "/search/tv": { results: [{ id: 7, name: "Quiet Harbor" }] },
          "/tv/7": {
            name: "Quiet Harbor",
            first_air_date: "2020-04-26",
            overview: "Two teenagers in a harbor town.",
            genres: [{ name: "Drama" }],
          },
          "/tv/7/season/1/episode/1": {
            name: "Pilot",
            overview: "Ada meets Bram.",
            credits: {
              cast: [
                { character: "Ada Quill", gender: 1 },
                { character: "Bram Oake / Narrator", gender: 2 },
              ],
              guest_stars: [],
            },
          },
        },
      },
    );

    await t.receive(send("turkish subtitles for quiet harbor"));
    await t.receive({ type: "apply", plan: t.store.plans()[0]?.record.plan.id ?? "", exclude: [] });

    const decodeTranslatorInput = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ before: Schema.Array(Schema.String) })),
    );

    const translator = t.anthropic.requests.slice(-2).map((r) => ({
      system: String(r.body.system),
      input: decodeTranslatorInput(String(r.body.messages.at(-1)?.content)),
    }));

    const brief =
      "About this video:\nTitle: Quiet Harbor (2020), Drama\nSynopsis: Two teenagers in a harbor town.\nThis episode: Pilot. Ada meets Bram.\nCharacters, with who plays them as a hint only: Ada Quill (actress), Bram Oake (actor)\nTranslator notes: Ada and Bram use informal sen.";

    expect([
      translator.map((r) => r.system.endsWith(brief)),
      translator.map((r) => r.input.before).toSorted((a, b) => a.length - b.length),
      t.putio.uploads.map((u) => u.text.includes("Satır 60.")),
      String(t.anthropic.requests.at(-3)?.body.messages.at(-1)?.content).includes("Line 30."),
    ]).toEqual([
      [true, true],
      [[], ["Line 56.", "Line 57.", "Line 58.", "Line 59."]],
      [true],
      true,
    ]);
  });
});

describe("tidy subtitles", () => {
  const files = [
    file(1, 0, "Haze (1995)", "FOLDER"),
    file(2, 1, "Haze (1995).mkv", "VIDEO", 2 ** 30),
    file(3, 1, "Subs", "FOLDER"),
    file(4, 3, "English.srt", "TEXT", 100),
    file(18, 1, "Haze (1995)-trailer.mkv", "VIDEO", 120 * 2 ** 20),
    file(5, 0, "Alvex (1979)", "FOLDER"),
    file(6, 5, "Alvex (1979).mkv", "VIDEO", 2 ** 30),
    file(7, 5, "alvex-eng.srt", "TEXT", 100),
    file(8, 0, "Drovel (2011)", "FOLDER"),
    file(9, 8, "Drovel (2011).mkv", "VIDEO", 2 ** 30),
    file(10, 8, "Drovel (2011).srt", "TEXT", 100),
    file(11, 8, "forced.srt", "TEXT", 100),
    file(12, 0, "Dunmar (2021)", "FOLDER"),
    file(13, 12, "Dunmar (2021).mkv", "VIDEO", 2 ** 30),
    file(14, 12, "Subs", "FOLDER"),
    file(15, 14, "1_English.srt", "TEXT", 100),
    file(16, 14, "2_Turkish.srt", "TEXT", 100),
    file(17, 0, "random.srt", "TEXT", 100),
  ];

  const run = async (within: string, own_folders = false, library = files) => {
    const t = await setup(
      [
        tool("toolu_s", "scan_library"),
        tool("toolu_t", "plan_subtitles", JSON.stringify({ within, own_folders })),
        say("plan's up."),
      ],
      { files: library },
    );

    await t.receive(send("fix my subtitles"));
    const result = decodeOutput(t.toolOutput("toolu_t"));

    return {
      result,
      plan: t.store.plans().find((p) => p.record.plan.id === result.plan)?.record.plan,
    };
  };

  it("puts each lone stray .srt beside its video under the video's name, and leaves the unclear ones alone", async () => {
    const { result, plan } = await run("");

    expect(plan?.changes.map((c) => [c.op, c.path, c.to])).toEqual([
      ["move", "/Haze (1995)/Subs/English.srt", "/Haze (1995)/Haze (1995).srt"],
      ["rename", "/Alvex (1979)/alvex-eng.srt", "Alvex (1979).srt"],
    ]);
    expect(result.skipped).toBe(4);
  });

  it("matches the folder it's limited to the way plan_layout does", async () => {
    const { plan } = await run("haze (1995)/");

    expect(plan?.changes.map((c) => c.path)).toEqual(["/Haze (1995)/Subs/English.srt"]);
  });

  it("with own_folders, gives each episode in a shared season folder its own folder and carries its subtitles along", async () => {
    const season = [
      file(1, 0, "Quiet Harbor (2020)", "FOLDER"),
      file(2, 1, "Season 01", "FOLDER"),
      file(3, 2, "Quiet Harbor (2020) - S01E01.mkv", "VIDEO", 2 ** 30),
      file(4, 2, "Quiet Harbor (2020) - S01E01.tur.srt", "TEXT", 100),
      file(5, 2, "Quiet Harbor (2020) - S01E02.mkv", "VIDEO", 2 ** 30),
      file(6, 2, "Quiet Harbor (2020) - S01E02.tur.srt", "TEXT", 100),
      file(7, 2, "Quiet Harbor (2020) - S01E03.mkv", "VIDEO", 2 ** 30),
      file(8, 2, "Quiet Harbor (2020) - S01E03", "FOLDER"),
      file(9, 0, "Haze (1995)", "FOLDER"),
      file(10, 9, "Haze (1995).mkv", "VIDEO", 2 ** 30),
    ];

    const { result, plan } = await run("", true, season);
    const s = "/Quiet Harbor (2020)/Season 01";

    expect(plan?.changes.map((c) => [c.path, c.to])).toEqual([
      [
        `${s}/Quiet Harbor (2020) - S01E01.mkv`,
        `${s}/Quiet Harbor (2020) - S01E01/Quiet Harbor (2020) - S01E01.mkv`,
      ],
      [
        `${s}/Quiet Harbor (2020) - S01E01.tur.srt`,
        `${s}/Quiet Harbor (2020) - S01E01/Quiet Harbor (2020) - S01E01.tur.srt`,
      ],
      [
        `${s}/Quiet Harbor (2020) - S01E02.mkv`,
        `${s}/Quiet Harbor (2020) - S01E02/Quiet Harbor (2020) - S01E02.mkv`,
      ],
      [
        `${s}/Quiet Harbor (2020) - S01E02.tur.srt`,
        `${s}/Quiet Harbor (2020) - S01E02/Quiet Harbor (2020) - S01E02.tur.srt`,
      ],
    ]);
    expect(result.skipped).toBe(1);
  });
});

describe("free up space", () => {
  const GB = 1e9;

  const files = [
    file(1, 0, "Movies", "FOLDER"),
    file(2, 1, "Haze (1995).mkv", "VIDEO", 4 * GB, {
      crc32: "aaaa0001",
      playedAt: "2026-02-01T00:00:00",
    }),
    file(3, 0, "Haze.1995.1080p.BluRay.x264-GRP.mkv", "VIDEO", 4 * GB, { crc32: "aaaa0001" }),
    file(4, 1, "Alvex (1979).mkv", "VIDEO", 2 * GB, { crc32: "bbbb0001" }),
    file(5, 0, "Alvex.1979.720p.WEB.x264-GRP.mkv", "VIDEO", GB, { crc32: "bbbb0002" }),
    file(6, 0, "www.Ripgrove.to.exe", "TEXT", 100),
    file(7, 1, "Dunmar (2021).mkv", "VIDEO", 8 * GB, { crc32: "cccc0001" }),
    file(8, 0, "__MACOSX", "FOLDER"),
    file(9, 8, "Haze (1995).mkv", "VIDEO", 4 * GB, { crc32: "aaaa0001" }),
    file(10, 0, "Old", "FOLDER"),
    file(11, 10, "Alvex.1979.720p.WEB.x264-GRP.mkv", "VIDEO", GB, { crc32: "bbbb0002" }),
  ];

  const run = async (freeGb: number) => {
    const t = await setup(
      [
        tool("toolu_s", "scan_library"),
        tool("toolu_f", "plan_free_space", JSON.stringify({ free_gb: freeGb })),
        say("plan's up."),
      ],
      { files },
    );

    await t.receive(send("free up space"));

    const decodeFreeSpace = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          plan: Schema.String,
          freed: Schema.Finite,
          left: Schema.Finite,
          disk: Schema.Unknown,
          choices: Schema.Unknown,
          hints: Schema.Array(Schema.Struct({ path: Schema.String })),
        }),
      ),
    );

    const result = decodeFreeSpace(t.toolOutput("toolu_f"));

    return {
      result,
      plan: t.store.plans().find((p) => p.record.plan.id === result.plan)?.record.plan,
    };
  };

  it("trashes the messier exact copy and junk, asks about versions, and only hints at unplayed files", async () => {
    const { result, plan } = await run(0);

    expect(plan?.changes.map((c) => [c.op, c.path])).toEqual([
      ["trash", "/Haze.1995.1080p.BluRay.x264-GRP.mkv"],
      ["trash", "/Old/Alvex.1979.720p.WEB.x264-GRP.mkv"],
      ["trash", "/__MACOSX/Haze (1995).mkv"],
      ["trash", "/www.Ripgrove.to.exe"],
    ]);
    expect(result).toMatchObject({
      freed: 9 * GB + 100,
      disk: { avail: 5e9, size: 1e12 },
      choices: [
        {
          options: [
            { path: "/Movies/Alvex (1979).mkv" },
            { path: "/Alvex.1979.720p.WEB.x264-GRP.mkv" },
          ],
        },
      ],
    });
    expect(result.hints.map((h) => h.path)).toEqual(["/Movies/Dunmar (2021).mkv"]);
  });

  it("stops once the target is met", async () => {
    const { result, plan } = await run(1);

    expect([plan?.changes.map((c) => c.path), result.freed, result.left]).toEqual([
      ["/Haze.1995.1080p.BluRay.x264-GRP.mkv"],
      4 * GB,
      3,
    ]);
  });
});

describe("media info", () => {
  it("pages through all matching episodes in one turn and keeps whole-search totals", async () => {
    const pad = (n: number) => String(n).padStart(2, "0");

    const files = Array.from({ length: 500 }, (_, i) =>
      file(
        i + 1,
        0,
        `Episode.Show.S${pad(Math.floor(i / 25) + 1)}E${pad((i % 25) + 1)}.1080p.WEB-DL.x264.mkv`,
        "VIDEO",
        1024,
      ),
    );

    const offsets = [0, 100, 200, 300, 400];

    const t = await setup(
      [
        tool("scan", "scan_library"),
        ...offsets.map((offset) =>
          tool(
            `page${offset}`,
            "search_files",
            JSON.stringify({ query: "episode", mime: "", category: "any", limit: 100, offset }),
          ),
        ),
        say("done."),
      ],
      { files: [file(501, 0, "other.mkv", "VIDEO"), ...files] },
    );

    await t.receive(send("find all episodes"));

    for (const offset of offsets) {
      expect(decodeOutput(t.toolOutput(`page${offset}`))).toMatchObject({
        total: files.length,
        nextOffset: offset === 400 ? null : offset + 100,
        byMime: [{ count: files.length }],
        items: files.slice(offset, offset + 100).map((f) => ({ path: `/${f.name}` })),
      });
    }
  });

  it("breaks size ties by path before limiting search results", async () => {
    const t = await setup([
      tool("scan", "scan_library"),
      tool(
        "largest",
        "search_files",
        JSON.stringify({ query: "", mime: "", category: "large", limit: 1, offset: 0 }),
      ),
      say("one."),
    ]);

    await t.receive(send("largest file"));
    expect(decodeOutput(t.toolOutput("largest"))).toMatchObject({
      items: [{ path: "/Alvex (1979).mkv" }],
    });
  });

  it("filters and groups search results by MIME type from the snapshot", async () => {
    const t = await setup([
      tool("toolu_s", "scan_library"),
      tool(
        "toolu_m",
        "search_files",
        JSON.stringify({ query: "", mime: "MATROSKA", category: "any", limit: 10, offset: 0 }),
      ),
      tool(
        "toolu_a",
        "search_files",
        JSON.stringify({ query: "", mime: "", category: "any", limit: 10, offset: 0 }),
      ),
      say("two mkvs."),
    ]);

    await t.receive(send("which files are matroska?"));

    const decodeSearch = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          items: Schema.Array(Schema.Struct({ path: Schema.String, mime: Schema.String })),
        }),
      ),
    );

    const mkv = decodeSearch(t.toolOutput("toolu_m"));
    expect(mkv.items.map((i) => [i.path, i.mime])).toEqual([
      ["/Movies/Haze.1995.1080p.BluRay.x264-GRP.mkv", "video/x-matroska"],
      ["/Alvex (1979).mkv", "video/x-matroska"],
    ]);
    expect(decodeOutput(t.toolOutput("toolu_a")).byMime).toEqual([
      { mime: "video/x-matroska", count: 2, bytes: "2.0 GB" },
      { mime: "text/plain", count: 1, bytes: "1 KB" },
    ]);
  });

  it("reads put.io's media info per file, null for files put.io didn't probe, and refuses folders", async () => {
    const t = await setup([
      tool("toolu_s", "scan_library"),
      tool(
        "toolu_i",
        "media_info",
        JSON.stringify({ paths: ["/Alvex (1979).mkv", "/Movies/www.Ripgrove.to.exe"] }),
      ),
      tool("toolu_f", "media_info", JSON.stringify({ paths: ["/Movies"] })),
      say("hevc."),
    ]);

    await t.receive(send("what codecs?"));
    expect(decodeOutput(t.toolOutput("toolu_i"))).toEqual({
      files: [
        {
          path: "/Alvex (1979).mkv",
          mime: "video/x-matroska",
          info: {
            container: "matroska,webm",
            minutes: 110,
            kbps: 8215,
            video: [{ codec: "hevc", profile: "Main 10", width: 1920, height: 1080 }],
            audio: [{ codec: "eac3", channels: 6 }],
            subtitles: ["subrip"],
            issues: ["open_gop"],
          },
          error: null,
        },
        { path: "/Movies/www.Ripgrove.to.exe", mime: "text/plain", info: null, error: null },
      ],
    });
    expect(
      t.putio.log
        .filter((r) => r.url.searchParams.get("media_info") === "1")
        .map((r) => r.url.pathname),
    ).toEqual(["/v2/files/4", "/v2/files/3"]);
    expect(t.toolOutput("toolu_f")).toContain("Folders have no media info");
  });
});

describe("download links", () => {
  it("has put.io make them, gives the model only the job, and hands the links to the browser", async () => {
    const t = await setup([
      tool("toolu_s", "scan_library"),
      tool(
        "toolu_l",
        "make_download_links",
        JSON.stringify({ paths: ["/Movies", "/Alvex (1979).mkv"] }),
      ),
      say("links are in the card."),
    ]);

    await t.receive(send("download links please"));
    expect(decodeOutput(t.toolOutput("toolu_l"))).toEqual({ id: 70, files: 3 });
    expect(JSON.stringify(t.anthropic.requests)).not.toContain("dl.put.io");
    expect(await Effect.runPromise(t.agent.downloadLinks(70))).toEqual({
      status: "done",
      links: [
        "https://dl.put.io/files/2/Haze.1995.1080p.BluRay.x264-GRP.mkv",
        "https://dl.put.io/files/3/www.Ripgrove.to.exe",
        "https://dl.put.io/files/4/Alvex%20(1979).mkv",
      ],
    });
  });
});

describe("sign out", () => {
  it("closes every open socket", async () => {
    const t = await setup([]);
    await Effect.runPromise(t.agent.signOut);
    expect(t.disconnects()).toBe(1);
  });
});

describe("delete data", () => {
  const proposed = JSON.stringify({
    title: "x",
    changes: [{ op: "trash", path: "/Movies/www.Ripgrove.to.exe", to: null }],
  });

  it("keeps only the month's token count and a newer session generation, and ends every session", async () => {
    const t = await setup([
      tool("toolu_s", "scan_library"),
      tool("toolu_p", "propose_changes", proposed),
      say("plan's up."),
    ]);

    await t.receive(send("tidy"));
    await Effect.runPromise(t.agent.receive(frame({ type: "newThread" })));
    const m = month(Date.now());
    const used = t.store.used(m);
    t.store.charge("2020-01", 7);
    const gen = await Effect.runPromise(t.agent.sessionGen);

    expect(await Effect.runPromise(t.agent.deleteData)).toBe(true);
    expect(t.disconnects()).toBe(1);
    expect(await Effect.runPromise(t.agent.sessionGen)).toBe(gen + 1);

    const tables = ["messages", "archived_messages", "files", "plans", "cf_agents_state"].map(
      (table) => [table, t.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`)[0]?.n],
    );

    expect(tables).toEqual(
      ["messages", "archived_messages", "files", "plans", "cf_agents_state"].map((table) => [
        table,
        0,
      ]),
    );
    expect(t.sql.exec("SELECT key FROM secrets").map((r) => r.key)).toEqual(["session_gen"]);
    expect([used > 0, t.store.used(m), t.store.used("2020-01")]).toEqual([true, used, 0]);
    expect(t.agent.greeting()).toEqual([
      {
        type: "state",
        state: { ...t.agent.state(), username: null, avatarUrl: null, lastAudit: null },
      },
      { type: "history", messages: [] },
      { type: "rules", rules: [] },
    ]);
  });

  it("lets a rescan that was already listing finish without bringing the snapshot back", async () => {
    let release = () => {};

    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });

    const t = await setup([], {
      seed: scanned("2026-01-01T00:00:00.000Z"),
      holdFirstListing: slow,
    });

    t.agent.connected();
    await vi.waitFor(() =>
      expect(t.putio.log.some((r) => r.url.pathname === "/v2/files/list")).toBe(true),
    );
    expect(await Effect.runPromise(t.agent.deleteData)).toBe(true);
    release();
    await t.settle();
    expect([
      t.sql.exec("SELECT COUNT(*) AS n FROM files")[0]?.n,
      t.store.secret("snapshot_root"),
      t.agent.state().lastAudit,
    ]).toEqual([0, null, null]);
  });

  it("refuses while a reply is still running", async () => {
    let release = () => {};

    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });

    const t = await setup([tool("toolu_s", "scan_library"), say("scanned.")], {
      holdFirstListing: slow,
    });

    await Effect.runPromise(t.agent.receive(send("scan")));
    await vi.waitFor(() =>
      expect(t.putio.log.some((r) => r.url.pathname === "/v2/files/list")).toBe(true),
    );
    expect(await Effect.runPromise(t.agent.deleteData)).toBe(false);
    release();
    await t.settle();
    expect(t.store.history().length).toBeGreaterThan(0);
  });
});

describe("threads", () => {
  it("won't archive a conversation whose next turn has just been sent", async () => {
    const t = await setup([say("hi."), say("still here.")]);
    await t.receive(send("hello"));
    await Promise.all([
      Effect.runPromise(t.agent.receive(send("again"))),
      Effect.runPromise(t.agent.receive(frame({ type: "newThread" }))),
    ]);
    await t.settle();
    expect(t.store.history().map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  it("archives the conversation on new thread; the next turn starts empty", async () => {
    const t = await setup([say("hi."), say("fresh.")]);

    await t.receive(send("hello"));
    await Effect.runPromise(t.agent.receive(frame({ type: "newThread" })));
    expect(t.events.at(-1)).toEqual({ type: "history", messages: [] });
    expect(t.store.history()).toEqual([]);
    await t.receive(send("again"));
    expect(t.store.history().map((m) => m.role)).toEqual(["user", "assistant"]);
  });
});

describe("repeated calls", () => {
  it("answers an identical read call in the same turn with a pointer, not a second result", async () => {
    const search = JSON.stringify({
      query: "haze",
      mime: "",
      category: "any",
      limit: 10,
      offset: 0,
    });

    const t = await setup([
      tool("toolu_s0", "scan_library"),
      tool("toolu_s1", "search_files", search),
      tool("toolu_s2", "search_files", search),
      say("found it."),
    ]);

    await t.receive(send("find haze"));
    expect(t.toolOutput("toolu_s1")).toContain('"total":1');
    expect(t.toolOutput("toolu_s2")).toContain("already made this exact call");
  });
});

describe("standing rules", () => {
  const OLD = "2020-01-01T00:00:00";

  const rulesLibrary = [
    file(1, 0, "Movies", "FOLDER"),
    file(2, 1, "Keep", "FOLDER"),
    file(10, 1, "Old A.mkv", "VIDEO", 2 ** 30, { playedAt: OLD }),
    file(11, 1, "Old B.mkv", "VIDEO", 2 ** 30, { playedAt: "2020-02-01T00:00:00" }),
    file(12, 1, "Fresh.mkv", "VIDEO", 2 ** 30, { playedAt: "2099-01-01T00:00:00" }),
    file(13, 2, "Kept.mkv", "VIDEO", 2 ** 30, { playedAt: OLD }),
    file(14, 1, "Never.mkv", "VIDEO", 2 ** 30),
  ];

  const ruleInput = JSON.stringify({
    title: "trash old films",
    within: ["/Movies"],
    openedDaysAgo: 30,
    protect: ["/Movies/Keep"],
    cap: 10,
    every: "week",
  });

  const proposeRule = (): Array<Reply> => [
    tool("toolu_r1", "scan_library"),
    tool("toolu_r2", "propose_rule", ruleInput),
    say("rule's up."),
  ];

  const deletes = (t: Awaited<ReturnType<typeof setup>>) =>
    t.putio.log
      .filter((r) => r.url.pathname === "/v2/files/delete")
      .map((r) => r.body.get("file_ids"));

  const ruleOf = (t: Awaited<ReturnType<typeof setup>>) => {
    const last = t.events.filter((e) => e.type === "rule").at(-1);

    if (last?.type !== "rule") throw new Error("no rule event");

    return last.rule;
  };

  const ruleFrame = (
    t: Awaited<ReturnType<typeof setup>>,
    rule: string,
    action: "approve" | "pause" | "resume" | "delete",
  ): ClientEvent => ({
    type: "rule",
    rule,
    action,
    preview: ruleOf(t).preview.at,
  });

  const fire = async (
    t: Awaited<ReturnType<typeof setup>>,
    id: string,
    due = t.jobs.get(id),
    settle = true,
  ) => {
    if (due === undefined) throw new Error("no alarm set");

    if (t.jobs.get(id) === due) t.jobs.delete(id);
    await Effect.runPromise(t.agent.ruleDue(id, due));

    if (settle) await t.settle();
  };

  const approved = async (replies: Array<Reply> = proposeRule(), opts: SetupOptions = {}) => {
    const t = await setup(replies, { files: rulesLibrary, ...opts });
    await t.receive(send("trash films I watched over a month ago, every week"));
    const rule = ruleOf(t);
    await t.receive(ruleFrame(t, rule.id, "approve"));

    return { t, id: rule.id };
  };

  it("previews what it would trash today and sets no alarm until approved", async () => {
    const t = await setup(proposeRule(), { files: rulesLibrary });
    await t.receive(send("trash films I watched over a month ago, every week"));
    const rule = ruleOf(t);
    expect(rule).toMatchObject({
      status: "previewed",
      folder: "Your Files",
      nextAt: null,
      preview: {
        count: 2,
        bytes: 2 * 2 ** 30,
        paths: ["/Movies/Old A.mkv", "/Movies/Old B.mkv"],
        ids: [10, 11],
      },
    });
    expect(t.jobs.size).toBe(0);
    expect(deletes(t)).toEqual([]);
  });

  it("keeps a rule receipt identifiable and undoable after deletion and restart", async () => {
    const { t, id } = await approved();
    await fire(t, id);
    const plan = ruleOf(t).runs[0] ?? "";
    await t.receive(ruleFrame(t, id, "delete"));
    const cold = await t.restart();

    const records = () =>
      cold.agent.greeting().flatMap((e) => (e.type === "plan" ? [e.record] : []));

    expect(records()).toMatchObject([{ rule: id, status: "done" }]);
    await cold.receive({ type: "undo", plan });
    expect(records()).toMatchObject([{ status: "undone" }]);
  });

  it("runs once per due time as an ordinary plan, then waits a week", async () => {
    const { t, id } = await approved();
    const due = t.jobs.get(id);
    expect(due).toBeDefined();
    await fire(t, id);
    expect(deletes(t)).toEqual(["10", "11"]);
    const rule = ruleOf(t);
    expect(rule.status).toBe("active");
    expect(t.jobs.get(id)).toBe((due ?? 0) + 7 * 86_400_000);

    const run = t.events
      .flatMap((e) => (e.type === "plan" && e.record.plan.id === rule.runs[0] ? [e.record] : []))
      .at(-1);

    expect(run?.status).toBe("done");
    expect(run?.run?.steps.map((s) => s.state)).toEqual(["done", "done"]);

    const calls = t.putio.log.length;
    await fire(t, id, due);
    expect(t.putio.log.length).toBe(calls);

    await t.receive({ type: "undo", plan: rule.runs[0] ?? "" });
    expect(deletes(t)).toEqual(["10", "11"]);
    expect(ruleOf(t)).toMatchObject({ status: "paused", why: "you undid its last run" });
    expect(t.jobs.has(id)).toBe(false);
    expect(deletes(t)).toEqual(["10", "11"]);
  });

  it("pauses on a failed step, cancels its alarm, and runs again only after a fresh preview is approved", async () => {
    const { t, id } = await approved(proposeRule(), { failWrites: [11] });
    await fire(t, id);
    expect(ruleOf(t)).toMatchObject({
      status: "paused",
      why: "its last run had failed steps; check the receipt",
      nextAt: null,
    });
    expect(t.jobs.has(id)).toBe(false);

    await t.receive(ruleFrame(t, id, "approve"));
    expect(t.jobs.has(id)).toBe(false);
    await t.receive(ruleFrame(t, id, "resume"));
    expect(ruleOf(t)).toMatchObject({ status: "previewed", why: null, preview: { ids: [11] } });
    await t.receive(ruleFrame(t, id, "approve"));
    expect(t.jobs.has(id)).toBe(true);

    await t.receive(ruleFrame(t, id, "delete"));
    expect(t.jobs.has(id)).toBe(false);
    expect(t.events.at(-1)).toEqual({ type: "ruleDeleted", id });
  });

  it("waits five minutes instead of running during a reply", async () => {
    const { t, id } = await approved([...proposeRule(), { kind: "hang" }]);
    const due = t.jobs.get(id) ?? 0;
    const turn = Effect.runPromise(t.agent.receive(send("anything else?")));
    await t.anthropic.hanging;
    await fire(t, id, due, false);
    expect(deletes(t)).toEqual([]);
    expect(t.jobs.get(id)).toBeGreaterThanOrEqual(due + 5 * 60_000);
    expect(t.wakes.get(id)).toBe(t.jobs.get(id));
    expect(ruleOf(t).status).toBe("active");
    await t.receive({ type: "stop" });
    await turn;
  });

  it("pauses instead of trashing when the library changed since the approved preview", async () => {
    const trashOldA = JSON.stringify({
      title: "one",
      changes: [{ op: "trash", path: "/Movies/Old A.mkv", to: null }],
    });

    const t = await setup(
      [...proposeRule(), tool("toolu_c1", "propose_changes", trashOldA), say("ok.")],
      { files: rulesLibrary },
    );

    await t.receive(send("trash films I watched over a month ago, every week"));
    const { id } = ruleOf(t);
    await t.receive(send("trash old a now"));

    const plan =
      t.events.flatMap((e) => (e.type === "plan" ? [e.record.plan.id] : [])).at(-1) ?? "";

    await t.receive({ type: "apply", plan, exclude: [] });
    await t.receive(ruleFrame(t, id, "approve"));
    await fire(t, id);
    expect(deletes(t)).toEqual(["10"]);
    expect(ruleOf(t)).toMatchObject({
      status: "paused",
      why: "the library changed since you approved its preview",
    });
  });

  it("pauses on sign-out and cancels the alarm, so signing back in runs nothing unapproved", async () => {
    const { t, id } = await approved();
    await Effect.runPromise(t.agent.signOut);
    expect(ruleOf(t)).toMatchObject({ status: "paused", why: "you signed out" });
    expect(t.jobs.has(id)).toBe(false);
  });

  it("ignores an approval for a preview the browser no longer shows", async () => {
    const t = await setup(proposeRule(), { files: rulesLibrary });
    await t.receive(send("trash films I watched over a month ago, every week"));
    const { id } = ruleOf(t);
    await t.receive({
      type: "rule",
      rule: id,
      action: "approve",
      preview: "2020-01-01T00:00:00.000Z",
    });
    expect(ruleOf(t).status).toBe("previewed");
    expect(t.jobs.has(id)).toBe(false);
  });

  it("stays unapproved when its first alarm can't be stored", async () => {
    const { t, id } = await approved(proposeRule(), { failSchedule: true });
    expect(ruleOf(t).status).toBe("previewed");
    expect(t.jobs.has(id)).toBe(false);
  });

  it("preserves the new alarm when cancellation finishes after a second approval", async () => {
    let release = () => {};

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    let delayed = false;
    let started = false;

    const { t, id } = await approved(proposeRule(), {
      holdCancel: async () => {
        if (!delayed) return;
        started = true;
        await gate;
      },
    });

    delayed = true;

    const sendFrame = (action: "pause" | "resume" | "approve") =>
      Effect.runPromise(t.agent.receive(frame(ruleFrame(t, id, action))));

    await sendFrame("pause");

    await vi.waitFor(() => expect(started).toBe(true));
    await sendFrame("resume");
    const reapprove = Promise.all([sendFrame("approve"), sendFrame("approve")]);

    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    release();
    await reapprove;
    await t.settle();
    expect(ruleOf(t).status).toBe("active");
    expect(t.jobs.get(id)).toBe(Date.parse(ruleOf(t).nextAt ?? ""));
  });

  it("forgets expired authorization during a fresh preview and keeps the rule paused", async () => {
    const { t, id } = await approved(proposeRule(), { unauthorizedAfter: 1 });
    await t.receive(ruleFrame(t, id, "pause"));
    await t.receive(ruleFrame(t, id, "resume"));
    expect(t.store.token() === null).toBe(true);
    expect(ruleOf(t).status).toBe("paused");
    expect(t.jobs.has(id)).toBe(false);
  });

  it("drops an expired token when final preflight refuses a scheduled run", async () => {
    const { t, id } = await approved(proposeRule(), { unauthorizedAfter: 2 });
    await fire(t, id);
    expect(t.store.token() === null).toBe(true);
    expect(ruleOf(t).status).toBe("paused");
    expect(deletes(t)).toEqual([]);
  });

  it("does not scan when the correct weekly alarm is delivered early", async () => {
    const { t, id } = await approved();
    await fire(t, id);
    const next = t.jobs.get(id);
    const calls = t.putio.log.length;

    await fire(t, id);
    expect(t.putio.log.length).toBe(calls);
    expect(t.jobs.get(id)).toBe(next);
  });

  it("skips missed weeks after one late check without changing the weekday", async () => {
    const { t, id } = await approved();
    const due = t.jobs.get(id) ?? 0;
    const week = 7 * 86_400_000;

    vi.useFakeTimers({ toFake: ["Date"], now: due + 2 * week + 1000 });

    try {
      await fire(t, id);
      expect(deletes(t)).toEqual(["10", "11"]);
      expect(t.jobs.get(id)).toBe(due + 3 * week);
      expect(ruleOf(t).nextAt).toBe(new Date(due + 3 * week).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-arms the due time it is waiting for when a stale or early alarm arrives", async () => {
    const { t, id } = await approved();
    const due = t.jobs.get(id) ?? 0;
    t.jobs.delete(id);
    await fire(t, id, due - 1);
    expect(t.jobs.get(id)).toBe(due);
    expect(deletes(t)).toEqual([]);
  });

  it("pauses a reapproved rule when a retry of its failed run fails after a restart", async () => {
    const { t, id } = await approved(proposeRule(), { failWrites: [11] });
    await fire(t, id);
    const failedRun = ruleOf(t).runs[0] ?? "";
    await t.receive(ruleFrame(t, id, "resume"));
    await t.receive(ruleFrame(t, id, "approve"));
    expect(ruleOf(t).status).toBe("active");

    const cold = await t.restart();
    await cold.receive({ type: "retry", plan: failedRun, operation: "apply", revision: 0 });
    expect(ruleOf(t)).toMatchObject({
      status: "paused",
      why: "a run of it had failed steps; check the receipt",
    });
  });

  it("requires a new preview for a replacement scope even with identical video ids", async () => {
    const swapped = rulesLibrary.map((f) =>
      f.id === 1 ? { ...f, id: 3 } : f.parent_id === 1 ? { ...f, parent_id: 3 } : f,
    );

    const { t, id } = await approved(proposeRule(), { swapAfter: { listings: 1, files: swapped } });
    await fire(t, id);
    expect(deletes(t)).toEqual([]);
    expect(ruleOf(t)).toMatchObject({
      status: "paused",
      why: "/Movies isn’t the folder you approved any more",
    });
    await t.receive(ruleFrame(t, id, "resume"));
    expect(ruleOf(t).status).toBe("previewed");
    await t.receive(ruleFrame(t, id, "approve"));
    await fire(t, id);
    expect(deletes(t)).toEqual(["10", "11"]);
  });

  it("requires fresh approval if a previewed video changes path without changing id", async () => {
    const renamed = rulesLibrary.map((f) => (f.id === 10 ? { ...f, name: "Different.mkv" } : f));
    const { t, id } = await approved(proposeRule(), { swapAfter: { listings: 1, files: renamed } });
    await fire(t, id);
    expect(deletes(t)).toEqual([]);
    expect(ruleOf(t).status).toBe("paused");
  });

  it("rechecks the approved folders at the final preflight", async () => {
    const swapped = rulesLibrary.map((f) =>
      f.id === 1 ? { ...f, id: 3 } : f.parent_id === 1 ? { ...f, parent_id: 3 } : f,
    );

    const { t, id } = await approved(proposeRule(), { swapAfter: { listings: 2, files: swapped } });
    await fire(t, id);
    expect(deletes(t)).toEqual([]);
    expect(ruleOf(t).status).toBe("paused");
  });

  it("stops when a protected folder was replaced by another of the same name", async () => {
    const swapped = rulesLibrary.map((f) =>
      f.id === 2 ? { ...f, id: 3 } : f.parent_id === 2 ? { ...f, parent_id: 3 } : f,
    );

    const { t, id } = await approved(proposeRule(), {
      files: rulesLibrary,
      swapAfter: { listings: 1, files: swapped },
    });

    await fire(t, id);
    expect(ruleOf(t)).toMatchObject({
      status: "paused",
      why: "/Movies/Keep isn’t the folder you protected any more",
    });
    expect(deletes(t)).toEqual([]);
  });

  it("pauses every rule and forgets the token when an alarm finds put.io signed out", async () => {
    const { t, id } = await approved(proposeRule(), { unauthorizedAfter: 1 });
    const gen = await Effect.runPromise(t.agent.sessionGen);
    await fire(t, id);
    expect(await Effect.runPromise(t.agent.sessionGen)).toBe(gen + 1);
    expect(t.disconnects()).toBe(1);
    expect(ruleOf(t)).toMatchObject({
      status: "paused",
      why: "put.io signed you out; sign in again",
    });
    expect(t.store.token()).toBeNull();
  });

  it("refuses a rule while trash is off, since a run would delete for good", async () => {
    const t = await setup(proposeRule(), { files: rulesLibrary, trashEnabled: false });
    await t.receive(send("trash films I watched over a month ago, every week"));
    expect(t.toolOutput("toolu_r2")).toContain("Trash is off");
    expect(t.events.some((e) => e.type === "rule")).toBe(false);
  });
});
