import { EventEmitter, once } from "node:events";

export function observe(page) {
  const changed = new EventEmitter();
  const sent = [];
  const events = [];
  let invalid = false;
  const latest = (type) => events.findLast((event) => event.type === type);
  const state = () => latest("state")?.state;
  const history = () => latest("history")?.messages;

  const record =
    (target) =>
    ({ payload }) => {
      try {
        const frame = JSON.parse(payload);

        if (
          ["error", "rule", "plan", "ruleDeleted"].includes(frame.type) ||
          (frame.type === "rules" && frame.rules.length)
        )
          invalid = true;

        if (frame.type !== "partial") target.push(frame);
      } catch {
        invalid = true;
      }

      changed.emit("frame");
    };

  page.on("websocket", (socket) => {
    socket.on("framesent", record(sent));
    socket.on("framereceived", record(events));
  });

  const until = async (ready, signal = AbortSignal.timeout(30_000)) => {
    for (;;) {
      signal.throwIfAborted();

      if (invalid) throw new Error("Unexpected account activity");

      if (ready()) return;

      await once(changed, "frame", { signal });
    }
  };

  const greeting = (signal) =>
    until(() => latest("rules") && history() && state() && !state().busy, signal);

  return { events, sent, state, history, until, greeting };
}
