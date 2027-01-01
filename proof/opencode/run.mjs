import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { builtinModules } from "node:module";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { EventEmitter } from "node:events";
import { observe } from "./frames.mjs";

const deadline = new AbortController();
const frames = observe(new EventEmitter());

const waiting = frames.greeting(deadline.signal);

deadline.abort();

await assert.rejects(waiting, { name: "AbortError" });

await assert.rejects(frames.greeting(deadline.signal), { name: "AbortError" });

await frames.until(() => true);

const {
  outputFiles: [bundle],
} = await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ["worker.mjs"],
  bundle: true,
  format: "esm",
  define: { "import.meta.url": JSON.stringify("file:///worker.mjs") },
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire("/worker.mjs");',
  },
  conditions: ["workerd", "worker", "browser"],
  external: ["cloudflare:*", "node:*"],
  alias: {
    ...Object.fromEntries(
      builtinModules.filter((id) => !id.includes(":")).map((id) => [id, `node:${id}`]),
    ),
  },
  target: "es2024",
  minify: true,
  write: false,
});

process.stdout.write(`gzip bytes ${gzipSync(bundle.contents).length}\n`);

let blocked = 0;
let dispatched = 0;
let translations = 0;
const dir = await mkdtemp(join(tmpdir(), "b1-"));

const options = convertV4MiniflareOptions({
  cf: false,
  modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.text }],
  compatibilityDate: "2026-10-19",
  compatibilityFlags: ["nodejs_compat"],
  durableObjects: {
    APP: { className: "App", useSQLite: true },
    RUNTIME: { className: "Runtime", useSQLite: true },
    CONNECTIONS: { className: "Connections", useSQLite: true },
    CHAT: { className: "Chat", useSQLite: true },
  },
  async outboundService(request) {
    const ollama = request.url === "https://ollama.com/v1/messages";

    if (ollama || request.url === "https://fixture.invalid/v1/messages") {
      if (ollama) {
        const body = await request.json();
        assert.equal(request.headers.get("authorization"), "Bearer fixture");
        assert.equal(body.thinking.type, "disabled");
        assert.equal(body.model, "deepseek-v4.1-flash:1214");
        assert.match(body.system, /"required":\["sentences"\]/);
        assert.equal(body.tools, undefined);
        translations++;
      } else dispatched++;

      const frames = [
        {
          type: "message_start",
          message: {
            id: "gen-workerd",
            type: "message",
            role: "assistant",
            model: "deepseek-v4.1-flash:1214",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 4, output_tokens: 1 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "synthetic-translation" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { input_tokens: 4, output_tokens: 5 },
        },
        { type: "message_stop" },
      ];

      return new Response(
        frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream", "x-generation-id": "gen-workerd" } },
      );
    }

    blocked++;

    return new Response(null, { status: 403 });
  },
});

const start = () => new Miniflare({ ...options, resourcePersistencePath: dir });

let mf = start();

async function run(path) {
  const response = await mf.dispatchFetch(`https://proof.invalid/${path}`, {
    method: path.endsWith("/apply") ? "POST" : "GET",
    signal: AbortSignal.timeout(15_000),
  });

  const result = await response.text();
  assert.equal(response.status, 200, result.slice(0, 500));
  assert.equal(blocked, 1);
  const proof = JSON.parse(result);

  for (const call of proof.calls) {
    assert.deepEqual(call.tools, ["count_files"]);
    assert.equal(call.model, "openai/gpt-4o-mini");
    assert.equal(call.stream, true);
  }

  process.stdout.write(`${path}: ${proof.checks.join(", ")}\n`);

  return proof;
}

try {
  for (const action of ["logout", "delete"]) {
    const response = await mf.dispatchFetch(`https://proof.invalid/${action}`, {
      signal: AbortSignal.timeout(10_000),
    });

    const body = await response.text();
    assert.equal(response.status, 200, body.slice(0, 500));
    assert.deepEqual(JSON.parse(body), { greeting: null, broadcasts: 0, frame: false });
  }

  const runtime = async (path) => {
    const response = await mf.dispatchFetch(`https://proof.invalid/runtime/${path}`, {
      signal: AbortSignal.timeout(10_000),
    });

    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 500));

    return text;
  };

  const expected = JSON.stringify([{ id: "msg_puterminator1_0" }, { id: "msg_puterminator1_1" }]);
  assert.deepEqual(await Promise.all([runtime("a/import"), runtime("a/import")]), [
    expected,
    expected,
  ]);
  assert.equal(await runtime("a/forget"), expected);
  assert.equal(await runtime("late/recover"), "unused");
  await assert.rejects(runtime("late/send"), /Duplicate dispatch/);
  assert.equal(dispatched, 0);
  assert.match(await runtime("a/send"), /message_stop/);
  await assert.rejects(runtime("a/send"), /Duplicate dispatch/);
  assert.equal(await runtime("a/erase"), "[]");
  assert.equal(await runtime("a/receipt"), "gen-workerd");
  assert.deepEqual(JSON.parse(await runtime("a/cleanup")), ["gen-workerd", null]);
  assert.deepEqual(JSON.parse(await runtime("a/expired")), {
    tag: "SdkFailure",
    operation: "migrate",
    expired: true,
  });
  await assert.rejects(runtime("a/import"), /Expired history/);
  assert.equal(await runtime("b/import"), expected);
  assert.match(await runtime("b/send"), /message_stop/);
  const translation = JSON.parse(await runtime("sub/subtitle"));
  assert.equal(translation.id, `gen-ollama-${translation.key}`);
  assert.equal(translations, 1);
  const control = await mf.dispatchFetch("https://proof.invalid/control");
  assert.equal(control.status, 403);
  assert.equal(blocked, 1);
  const existing = await mf.dispatchFetch("https://proof.invalid/existing/inspect");
  assert.equal(existing.status, 500);
  assert.match(await existing.text(), /Database is not empty and has no session table/);
  const standard = await run("d/standard");
  assert.deepEqual(standard.steps, [
    ["tool-calls", 0.001],
    ["stop", 0.001],
  ]);
  assert.equal(standard.cost, 0.002);
  const a = await run("a/count");
  const b = await run("b/count");
  assert.notEqual(a.sessionID, b.sessionID);

  for (const [user, proof] of [
    ["a", a],
    ["b", b],
  ]) {
    assert.deepEqual(
      proof.calls.map((call) => call.last),
      [`${user}:count`, `${user}:fixture-count=2`],
    );
    assert.deepEqual(proof.checks, ["allow", "allow"]);
    assert.deepEqual(proof.steps, [
      ["tool-calls", 0],
      ["stop", 0],
    ]);
    assert.equal(proof.cost, 0);
    assert.deepEqual(
      proof.ledger.map((row) => row.charged),
      [0.001, 0.001],
    );
    assert.equal(proof.reply, "Two files.");
    assert.equal(proof.tokens.input, 24);
    assert.equal(proof.tokens.output, 6);
  }

  const limited = await run("c/limited");
  assert.deepEqual(limited.checks, ["allow", "account cap"]);
  assert.equal(limited.calls.length, 1);
  await run("e/count");
  assert.equal((await run("e/apply")).writes, 1);
  const crash = await run("e/crash");
  assert.equal(crash.aborted, false);
  assert.deepEqual(crash.checks, ["allow"]);
  assert.deepEqual(crash.ledger[2], { id: 3, observed: 0.003, charged: null });
  assert.deepEqual(crash.messages, ["e:count", "e:crash"]);
  await mf.dispose();
  mf = start();
  assert.deepEqual(JSON.parse(await runtime("sub/charge")), { key: translation.key, units: 4 });
  assert.equal(translations, 1);
  assert.equal(await runtime("b/import"), expected);
  await assert.rejects(runtime("b/send"), /Duplicate dispatch/);
  const retained = JSON.parse(await runtime("b/retention"));
  assert.ok(retained.imported.includes("session_message"));
  assert.deepEqual(retained.translated, []);
  await assert.rejects(runtime("a/import"), /Expired history/);
  assert.equal(dispatched, 2);
  assert.match(await runtime("b/again"), /message_stop/);
  assert.equal(await runtime("b/settled"), "null");
  assert.equal(dispatched, 3);
  const replay = await run("e/inspect");
  assert.notEqual(replay.boot, crash.boot);
  assert.equal(replay.sessionID, crash.sessionID);
  assert.deepEqual(replay.ledger, crash.ledger);
  assert.deepEqual(replay.calls, []);
  assert.deepEqual(replay.checks, ["unresolved"]);
  assert.equal(replay.outcome, "failed");
  assert.deepEqual(replay.messages, crash.messages);
  assert.deepEqual(replay.users, ["e:crash", "e:count"]);
  assert.equal(replay.attempts, 1);
  assert.equal(replay.writes, 1);
  assert.equal(replay.file, "approved");
  const retry = await run("e/retry");
  assert.deepEqual(retry.checks, ["unresolved"]);
  assert.deepEqual(retry.calls, []);
  assert.equal(retry.attempts, 1);

  for (const [user, before] of [
    ["a", a],
    ["b", b],
  ]) {
    const after = await run(`${user}/inspect`);
    assert.notEqual(after.boot, before.boot);
    assert.equal(after.sessionID, before.sessionID);
    assert.deepEqual(after.users, [`${user}:count`]);
    assert.deepEqual(after.messages, [`${user}:count`]);
    assert.equal(after.file, "first");
    assert.equal(after.attempts, 0);
    assert.deepEqual(after.steps, before.steps);
    assert.deepEqual(after.ledger, before.ledger);
    assert.equal(after.reply, before.reply);
    assert.deepEqual(after.calls, []);
    const action = user === "a" ? "stop-usage" : "stop-missing";
    const stop = await run(`${user}/${action}`);
    assert.equal(stop.calls[0].sawReply, true);
    assert.deepEqual(stop.calls[0].prior, [`${user}:count`, `${user}:${action}`]);
    assert.equal(stop.aborted, true);
    assert.equal(stop.outcome, "interrupted");
    assert.equal(stop.cost, 0);
    assert.deepEqual(stop.ledger[2], {
      id: 3,
      observed: user === "a" ? 0.003 : null,
      charged: null,
    });
  }

  await mf.dispose();
  mf = start();
  const idle = await run("e/inspect");
  assert.deepEqual(idle.checks, []);
  assert.deepEqual(idle.ledger, crash.ledger);
  assert.equal(idle.attempts, 1);
  assert.equal(idle.writes, 1);

  for (const user of ["a", "b"]) {
    const denied = await run(`${user}/retry`);
    assert.deepEqual(denied.checks, ["unresolved"]);
    assert.equal(denied.calls.length, 0);
    assert.deepEqual(denied.ledger[2], {
      id: 3,
      observed: user === "a" ? 0.003 : null,
      charged: null,
    });
  }

  const settled = await run("a/reconcile");
  assert.deepEqual(
    settled.ledger.map((row) => row.charged),
    [0.001, 0.001, 0.004],
  );
  assert.deepEqual((await run("a/reconcile")).ledger, settled.ledger);
  assert.equal((await run("a/resume")).calls.length, 1);
  assert.deepEqual((await run("b/retry")).checks, ["unresolved"]);
} finally {
  await mf.dispose();
  await rm(dir, { recursive: true, force: true });
}
