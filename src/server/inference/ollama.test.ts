import { Redacted } from "effect";
import { expect, it, vi } from "vitest";
import { OLLAMA_MODEL, ollamaCharge, ollamaMessages } from "./ollama";

it("continues an existing Claude thread on pinned DeepSeek without sending private reasoning", async () => {
  const text = { type: "text", text: "ready" };

  const messages = [{ role: "user", content: "hello" }, { role: "assistant", content: [
    { type: "thinking", thinking: "private", signature: "signature" }, { type: "redacted_thinking", data: "opaque" }, text,
  ] }, { role: "user", content: "continue" }];

  const body = JSON.stringify({ model: OLLAMA_MODEL, system: "chat", messages, tools: [], thinking: { type: "adaptive" } });
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  vi.stubGlobal("fetch", send);

  try {
    await ollamaMessages(Redacted.make("fixture"), body);
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe("https://ollama.com/v1/messages");
    expect(await new Response(init?.body).json()).toMatchObject({
      model: "deepseek-v4.1-flash:1214", messages: [messages[0], { role: "assistant", content: [text] }, messages[2]],
      stream: true, temperature: 0, thinking: { type: "disabled" },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

const start = { type: "message_start", message: { id: "msg_trial", model: OLLAMA_MODEL, usage: { input_tokens: 5, output_tokens: 0 } } };
const delta = { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { input_tokens: 3000, cache_read_input_tokens: 1000, output_tokens: 100 } };
const stop = { type: "message_stop" };

const stream = (...events: Array<object>) => new Response(new ReadableStream({
  start(controller) {
    const bytes = new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join(""));

    for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13));
    controller.close();
  },
}));

it("meters the final Ollama token counts across chunk boundaries", async () => {
  expect(await ollamaCharge(stream(start, delta, stop))).toBe(513);
});

it("rejects partial, duplicate and unrelated evidence", async () => {
  await expect(ollamaCharge(stream(start, delta))).rejects.toThrow();
  await expect(ollamaCharge(stream(start, stop))).rejects.toThrow();
  await expect(ollamaCharge(stream(start, delta, delta, stop))).rejects.toThrow();
  await expect(ollamaCharge(stream({ ...start, message: { ...start.message, model: "other" } }, delta, stop))).rejects.toThrow();
});
