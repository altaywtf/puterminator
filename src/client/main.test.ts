import { Story } from "effect/ui/testing";
import { describe, expect, it } from "vite-plus/test";
import { App } from "./app";
import { thoughtSeconds } from "./domain/thinking";
import { CheckMe, initialModel, Message, RetryNow, SendDraft, SendFeedback } from "./main";

const story = () => Story.start(App, {}).given(initialModel);

describe("streaming", () => {
  const receive = (...frames: Array<Message>) =>
    frames.reduce((model, frame) => story().given(model).send(frame).model, initialModel);

  const content = [{ type: "thinking", thinking: "Checking" }];
  const start = (at: number) => Message.ReceivedPartial({ content, at });

  const finish = (at: number) =>
    Message.ReceivedMessage({ message: { role: "assistant", content }, at });

  const ask = (at: number) =>
    Message.ReceivedMessage({ message: { role: "user", content: "Check" }, at });

  it.each(["clear", "disconnect"])(
    "drops unfinished timing on %s and keeps completed times",
    (event) => {
      const frames = [ask(0), start(0), finish(3000), ask(4000), start(4000)];

      const interruption =
        event === "clear"
          ? [Message.ReceivedPartial({ content: null, at: 5000 })]
          : [
              Message.LostSocket({ attempts: 1 }),
              Message.ReceivedHistory({ messages: receive(...frames).history }),
            ];

      const { clock } = receive(
        ...frames,
        ...interruption,
        ask(14_000),
        start(14_000),
        finish(16_000),
      );

      expect(thoughtSeconds(clock, "m4.0")).toBe(2);
      expect(thoughtSeconds(clock, "m1.0")).toBe(3);
    },
  );

  it("does not reuse a previous thread's times for unobserved replies", () => {
    const { clock } = receive(
      ask(0),
      start(0),
      finish(3000),
      Message.ReceivedHistory({ messages: [] }),
      ask(4000),
      finish(5000),
    );

    expect(thoughtSeconds(clock, "m1.0")).toBeNull();
  });
});

describe("sending", () => {
  it("gives the draft back when the message never left", () => {
    const failed = Message.FailedFrame({
      error: "not connected. try again in a moment.",
      unsent: "audit my library",
    });

    expect(
      story()
        .given({ ...initialModel, draft: "" })
        .send(failed).model.draft,
    ).toBe("audit my library");
    expect(
      story()
        .given({ ...initialModel, draft: "something new" })
        .send(failed).model.draft,
    ).toBe("something new");
  });
});

describe("session", () => {
  it("drops a lost connection to the signed-out page and stops reconnecting once the session is gone", () => {
    const out = story()
      .send(Message.GotMe({ me: { signedIn: true, configured: true } }))
      .send(Message.LostSocket({ attempts: 1 }))
      .expectExact(CheckMe)
      .keepPending(CheckMe)
      .send(Message.GotMe({ me: { signedIn: false, configured: true } })).model;

    expect([out.session._tag, out.connection._tag, out.agent]).toEqual(["SignedOut", "Idle", null]);
  });

  it("shows a retry now as connecting so a second press does nothing", () => {
    const s = story()
      .send(Message.GotMe({ me: { signedIn: true, configured: true } }))
      .send(Message.LostSocket({ attempts: 3 }))
      .expectExact(CheckMe)
      .keepPending(CheckMe)
      .send(Message.ClickedRetryNow())
      .expectExact(CheckMe, RetryNow)
      .keepPending(RetryNow);

    expect(s.model.connection._tag).toBe("Connecting");
    expect(s.send(Message.ClickedRetryNow()).pending.length).toBe(2);
  });
});

describe("feedback drafts", () => {
  it("sends a drafted card once and marks it sent from the card or the dialog", () => {
    const s = story()
      .send(Message.ClickedSendDraft({ key: "t1", kind: "idea", text: "  show mime types  " }))
      .expectExact(SendDraft);

    expect(s.model.drafts["t1"]).toEqual({ state: "sending" });
    expect(
      s
        .keepPending(SendDraft)
        .send(Message.ClickedSendDraft({ key: "t1", kind: "idea", text: "x" })).pending.length,
    ).toBe(1);
    expect(s.resolve(SendDraft, Message.SentDraft({ key: "t1" })).model.drafts["t1"]).toEqual({
      state: "sent",
    });

    const sent = story()
      .send(Message.ClickedFeedback({ kind: "bug", text: "undo broke", draft: "t2" }))
      .send(Message.SubmittedFeedback())
      .keepPending(SendFeedback)
      .send(Message.ClosedFeedback())
      .send(Message.ClickedFeedback({ kind: "idea", text: "mime types", draft: "t3" }))
      .resolve(SendFeedback, Message.SentFeedback({ draft: "t2" })).model;

    expect([sent.drafts["t2"], sent.drafts["t3"], sent.feedback?.status]).toEqual([
      { state: "sent" },
      undefined,
      "editing",
    ]);
  });
});
