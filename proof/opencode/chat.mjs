import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";

const mode = process.argv[2];
const live = mode === "live";
const session = process.env.PUTERMINATOR_SMOKE_SESSION;

delete process.env.PUTERMINATOR_SMOKE_SESSION;

const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const marker = `pt-check-${crypto.randomUUID()}.txt`;
const report = { revision, mode, marker, passed: false, stage: "configuration" };
const directory = `.verify/${marker.slice(0, -4)}`;

mkdirSync(directory, { recursive: true });

function check(ok, stage) {
  report.stage = stage;

  if (!ok) throw new Error(stage);
}

function verify(messages) {
  const [question, request, result, answer] = messages.slice(-4);
  check(question?.role === "user" && question.content[0].text.includes(marker), "fresh prompt");
  const calls = request.content.filter((block) => block.type === "tool_use");
  const call = calls[0];
  check(request.role === "assistant" && calls.length === 1 && call.name === "search_files" && call.input.query === marker, "one exact search");
  const output = result.content[0];
  check(result.role === "user" && result.content.length === 1 && output.type === "tool_result" && output.tool_use_id === call.id && !output.is_error, "matching result");
  check(JSON.parse(output.content).total === 0, "empty search");
  check(answer.role === "assistant" && !answer.content.some((block) => block.type === "tool_use") && answer.content.filter((block) => block.type === "text").map((block) => block.text).join("").trim() === "0", "final reply");
}

let browser;

try {
  check(live ? !!session : mode === "fake", "mode and session");
  const url = live ? "https://puterminator.com/" : JSON.parse(readFileSync(".verify/current/run.json", "utf8")).url;
  check(live || url === "http://localhost:1337" || new URL(url).hostname.endsWith(".localhost"), "isolated origin");
  browser = await chromium.launch({ channel: "chrome" });
  const context = await browser.newContext({ ignoreHTTPSErrors: !live });

  if (live) await context.addCookies([{ name: "__Host-pt_session", value: session, url, secure: true, httpOnly: true, sameSite: "Lax" }]);

  const page = await context.newPage();
  const events = [];
  const sent = [];
  const charges = new Set();
  let baseline;
  let stage = Promise.withResolvers();
  const deadline = AbortSignal.timeout(120_000);
  deadline.addEventListener("abort", () => stage.resolve(false));
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => sent.push(JSON.parse(payload)));
    socket.on("framereceived", ({ payload }) => {
      const event = JSON.parse(payload);
      events.push(event);

      if (["error", "rule", "plan"].includes(event.type)) stage.resolve(false);

      if (event.type === "rules") stage.resolve(event.rules.length === 0);

      if (event.type === "state" && baseline !== undefined) {
        const { credits, busy } = event.state;

        if (credits.used > baseline) charges.add(credits.used);

        if (!busy && charges.size >= 2) stage.resolve(true);
      }
    });
  });
  report.stage = "authenticated greeting";
  await page.goto(url);

  if (!live) await page.getByRole("link", { name: "continue with put.io" }).click();
  const composer = page.getByRole("textbox", { name: "message puterminator" });
  await composer.waitFor();
  check(await stage.promise, "authorized without rules");
  await page.locator("[role=tree]").first().waitFor({ state: "attached" });
  const current = () => events.findLast((event) => event.type === "state").state;
  const history = () => events.findLast((event) => event.type === "history").messages;
  const before = current();
  check(!before.busy && !before.credits.blocked && !events.some((event) => ["plan", "rule", "error"].includes(event.type)), "idle account");
  check(!live || (before.credits.used < 50 * 5000 && before.credits.cap <= 300 * 5000 && before.credits.cap > before.credits.used), "monthly smoke allowance");
  check(history().every((message) => message.role !== "user" || message.content[0]?.type === "tool_result" || message.content[0]?.text?.startsWith("Read-only check: pt-check-")), "dedicated history");
  const previous = history().length;
  stage = Promise.withResolvers();
  baseline = before.credits.used;
  report.stage = "send once";
  await composer.fill(`Read-only check: ${marker} — use search_files once with that exact filename as query, category any and no MIME filter. Reply only with the match count. No other tools or changes.`);
  await page.getByRole("button", { name: "send", exact: true }).click();
  check(await stage.promise, "idle after both receipts");
  check(sent.length === 1 && sent[0].type === "send", "one browser request");
  const messages = events.flatMap((event) => event.type === "message" ? [event.message] : []);
  check(messages.length === 4, "two model steps");
  verify(messages);
  const settled = current().credits;
  check(charges.size === 2 && settled.month === before.credits.month && !settled.blocked, "two usage increases");
  report.usageIncreases = charges.size;
  baseline = undefined;
  stage = Promise.withResolvers();
  report.stage = "reload";
  await page.reload();
  check(await stage.promise, "reconnected");
  check(history().length === previous + 4, "persisted once");
  verify(history());
  check(current().credits.used === settled.used && !current().busy && !current().credits.blocked, "settled after reload");
  const last = page.getByRole("article", { name: "puterminator" }).last();
  check((await last.innerText()).trim().endsWith("0"), "visible reply");
  await composer.fill("unsent");
  check(await page.getByRole("button", { name: "send", exact: true }).isEnabled() && sent.length === 1, "next send enabled");
  check(!events.some((event) => ["plan", "rule", "error"].includes(event.type)), "no errors or proposals");
  report.passed = true;
} catch {
  process.exitCode = 1;
} finally {
  await browser?.close();
  writeFileSync(`${directory}/chat.json`, JSON.stringify(report));
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
