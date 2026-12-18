import { expect, it } from "vitest";
import { OLLAMA_MODEL, ollamaCharge } from "./ollama";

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
