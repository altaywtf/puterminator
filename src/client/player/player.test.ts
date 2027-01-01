import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Dialog, DialogEvents } from "effect/ui/kit";
import { describe, it } from "vite-plus/test";
import { FetchStream, Player, PlayerEvents, PlayerMessage } from "./player";

const props = { id: 7, name: "Haze.1995.2160p.WEB-DL.mkv" };

describe("Player", () => {
  it("shows the failure and tells its parent when closed", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(Player, props);

          s.expectExact(FetchStream)
            .expect(HtmlLocator.role("dialog", { name: `playing ${props.name}` }))
            .toHaveText(/loading…/)
            .resolve(FetchStream, PlayerMessage.FailedStream())
            .expect(HtmlLocator.role("dialog"))
            .toHaveText(/couldn’t load this stream/)
            .childEmit(Dialog, DialogEvents.RequestedClose({ reason: "escape-key" }))
            .emitted(PlayerEvents.Closed());
        }),
      ),
    ));
});
