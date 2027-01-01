import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { CREDIT_TOKENS, DEFAULT_MONTHLY_CREDITS } from "../../src/shared/credits.ts";
import { observe } from "./frames.mjs";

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

const prompt = (filename, format) =>
  `Read-only check: ${filename} — use search_files once with that exact filename as query, category any and no MIME filter. ${format} No other tools or changes.`;

const count = "Reply only with the match count.";

const digits =
  "Return the match count as a single decimal integer. Digits only, no punctuation, words or Markdown.";

function verify(messages, filename = marker) {
  const [question, request, result, answer] = messages;
  const prior = filename !== marker;
  const formats = prior ? [count, digits] : [digits];
  check(
    question?.role === "user" &&
      formats.some((format) => question.content[0].text === prompt(filename, format)),
    "fresh prompt",
  );
  const calls = request.content.filter((block) => block.type === "tool_use");
  const call = calls[0];
  check(
    request.role === "assistant" &&
      calls.length === 1 &&
      call.name === "search_files" &&
      call.input.query === filename &&
      call.input.category === "any" &&
      call.input.mime === "",
    "one exact search",
  );
  const output = result.content[0];
  check(
    result.role === "user" &&
      result.content.length === 1 &&
      output.type === "tool_result" &&
      output.tool_use_id === call.id &&
      !output.is_error,
    "matching result",
  );
  const search = JSON.parse(output.content);
  check(
    search.total === 0 && Array.isArray(search.items) && search.items.length === 0,
    "empty search",
  );
  check(
    answer.role === "assistant" && !answer.content.some((block) => block.type === "tool_use"),
    "no further tools",
  );

  const text = answer.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();

  const reply =
    text === "0"
      ? "exact"
      : !text
        ? "empty"
        : /^["'`*_]*0["'`*_]*(?: matches?| results?| files?)?[.!]?$/i.test(text)
          ? "formatted zero"
          : "other";

  if (prior) report.previousReply = reply;
  else report.reply = reply;
  check(reply === "exact" || (prior && reply === "formatted zero"), "final reply");
}

let browser;

try {
  check(live ? !!session : mode === "fake", "mode and session");

  const url = live
    ? "https://puterminator.com/"
    : JSON.parse(readFileSync(".verify/current/run.json", "utf8")).url;

  check(
    live || url === "http://localhost:1337" || new URL(url).hostname.endsWith(".localhost"),
    "isolated origin",
  );
  browser = await chromium.launch({ channel: "chrome" });
  const context = await browser.newContext({ ignoreHTTPSErrors: !live });

  if (live)
    await context.addCookies([
      {
        name: "__Host-pt_session",
        value: session,
        url,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);

  const page = await context.newPage();
  const { events, sent, state, history, until, greeting } = observe(page);
  report.stage = "open document";

  if (live) {
    report.stage = "account response";

    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url() === `${url}api/me`),
      page.goto(url),
    ]);

    check(response.ok(), "account status");
    check((await response.json()).signedIn === true, "dedicated session accepted");
  } else {
    await page.goto(url);
    await page.getByRole("link", { name: "continue with put.io" }).click();
  }

  report.stage = "composer visible";
  const composer = page.getByRole("textbox", { name: "message puterminator" });
  await composer.waitFor();
  report.stage = "authenticated greeting";
  await greeting();
  report.stage = "library tree";
  await page.locator("[role=tree]").first().waitFor({ state: "attached" });
  const before = state();
  const { used, cap, blocked } = before.credits;
  report.monthlyCredits = cap / CREDIT_TOKENS;
  check(!blocked, "available account");
  check(
    !live ||
      (used < 50 * CREDIT_TOKENS && cap === DEFAULT_MONTHLY_CREDITS * CREDIT_TOKENS && cap > used),
    "monthly smoke allowance",
  );

  if (history().length) {
    const previous = history()[0].content[0]?.text?.match(
      /^Read-only check: (pt-check-[a-f0-9-]{36}\.txt) /,
    )?.[1];

    check(history().length === 4 && previous, "dedicated history");
    verify(history(), previous);
    report.stage = "archive prior smoke thread";
    await page.getByRole("button", { name: /^account:/ }).click();
    await page.getByText("new thread", { exact: true }).click();
    await until(() => history().length === 0);
    check(sent.length === 1 && sent[0].type === "newThread", "one archive");
    sent.length = 0;
  }

  const charges = () =>
    new Set(
      events.flatMap((event) =>
        event.type === "state" && event.state.credits.used > used ? [event.state.credits.used] : [],
      ),
    );

  report.stage = "send once";
  const started = performance.now();
  await composer.fill(prompt(marker, digits));
  await page.getByRole("button", { name: "send", exact: true }).click();
  report.stage = "idle after both receipts";
  await until(() => !state().busy && charges().size >= 2, AbortSignal.timeout(120_000));
  report.turnMs = Math.round(performance.now() - started);
  check(sent.length === 1 && sent[0].type === "send", "one browser request");
  const messages = events.flatMap((event) => (event.type === "message" ? [event.message] : []));
  check(messages.length === 4, "two model steps");
  verify(messages);
  const settled = state().credits;
  report.usageIncreases = charges().size;
  check(
    report.usageIncreases === 2 && settled.month === before.credits.month && !settled.blocked,
    "two usage increases",
  );
  events.length = 0;
  report.stage = "reload document";
  const reload = performance.now();
  await page.reload();
  report.stage = "reload greeting";
  await greeting();
  report.reloadMs = Math.round(performance.now() - reload);
  check(history().length === 4, "persisted once");
  verify(history());
  check(state().credits.used === settled.used && !state().credits.blocked, "settled after reload");
  const last = page.getByRole("article", { name: "puterminator" }).last();
  check((await last.innerText()).trim().endsWith("0"), "visible reply");
  await composer.fill("unsent");
  check(
    (await page.getByRole("button", { name: "send", exact: true }).isEnabled()) &&
      sent.length === 1,
    "next send enabled",
  );
  report.stage = "no errors or proposals";
  await until(() => true);
  report.passed = true;
} catch {
  process.exitCode = 1;
} finally {
  await browser?.close();
  writeFileSync(`${directory}/chat.json`, JSON.stringify(report));
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
