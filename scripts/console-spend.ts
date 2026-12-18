import { Schema } from "effect";

const dollars = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const decode = Schema.decodeUnknownSync(Schema.Struct({
  data: Schema.Struct({
    usage_monthly: dollars,
    byok_usage_monthly: dollars,
    include_byok_in_limit: Schema.Literal(true),
    limit_reset: Schema.Literal("monthly"),
    limit: dollars,
  }),
}));

const key = process.env.OPENROUTER_API_KEY;

if (!key) throw new Error("Missing OPENROUTER_API_KEY");

const month = new Date().toISOString().slice(0, 7);
const direct = process.env.DIRECT_SPEND?.trim() ?? "";

if (direct && !/^\d{4}-\d{2}:\d+$/.test(direct)) throw new Error("Invalid direct spend");

const carried = direct.startsWith(`${month}:`) ? Number(direct.slice(8)) : 0;

const response = await fetch("https://openrouter.ai/api/v1/key", {
  headers: { authorization: `Bearer ${key}` },
  signal: AbortSignal.timeout(10_000),
  redirect: "error",
});

if (!response.ok) throw new Error(`OpenRouter key usage: ${response.status}`);

const { data } = decode(await response.json());

if (data.limit <= 0 || data.limit > 200) throw new Error("Unexpected provider limit");

const cents = carried + Math.ceil(100 * (data.usage_monthly + data.byok_usage_monthly));

if (!Number.isSafeInteger(cents)) throw new Error("Invalid spend");

console.log(`CONSOLE_SPEND=${month}:${cents}`);
