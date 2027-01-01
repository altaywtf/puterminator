import { Data, Effect, Schema } from "effect";
import { Command, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Dialog } from "effect/ui/kit";
import { putioUrl } from "../domain/library";
import { getJson } from "../http";

const StreamResponse = Schema.Struct({ hls: Schema.String });

export const PlayerMessage = UiSchema.TaggedEnum({
  GotStream: { src: Schema.String },
  FailedStream: {},
  RequestedClosePlayer: {},
});

export const PlayerEvents = UiSchema.TaggedEnum({ Closed: {} });

export const FetchStream = Command.make("FetchStream", { args: { id: Schema.Finite } }, ({ id }) =>
  getJson(`/api/files/${id}/stream`).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(StreamResponse)),
    Effect.map(({ hls }) => PlayerMessage.GotStream({ src: hls })),
    Effect.orElseSucceed(() => PlayerMessage.FailedStream()),
  ),
);

class HlsFailed extends Data.TaggedError("HlsFailed")<{ readonly message: string }> {}

const play = (video: HTMLVideoElement) => void video.play().catch(() => undefined);

const loadHls = (video: HTMLVideoElement, src: string) =>
  Effect.gen(function* () {
    const hasMediaSource = "MediaSource" in window || "ManagedMediaSource" in window;

    const Hls = hasMediaSource
      ? (yield* Effect.tryPromise(() => import("hls.js/light"))).default
      : null;

    if (Hls?.isSupported()) {
      const player = yield* Effect.acquireRelease(
        Effect.sync(() => new Hls()),
        (player) => Effect.sync(() => player.destroy()),
      );

      return yield* Effect.callback<never, HlsFailed>((resume) => {
        player.on(Hls.Events.MANIFEST_PARSED, () => play(video));
        player.on(Hls.Events.ERROR, (_event, data) =>
          data.fatal ? resume(Effect.fail(new HlsFailed({ message: data.details }))) : undefined,
        );
        player.loadSource(src);
        player.attachMedia(video);
      });
    }

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      return yield* Effect.callback<never, HlsFailed>((resume) => {
        const onReady = () => play(video);
        const onError = () => resume(Effect.fail(new HlsFailed({ message: "media error" })));

        video.addEventListener("loadedmetadata", onReady, { once: true });
        video.addEventListener("error", onError);
        video.src = src;

        return Effect.sync(() => {
          video.removeEventListener("loadedmetadata", onReady);
          video.removeEventListener("error", onError);
          video.removeAttribute("src");
          video.load();
        });
      });
    }

    return yield* new HlsFailed({ message: "no HLS support" });
  });

const AttachHls = Mount.make(
  "AttachHls",
  { args: { src: Schema.String } },
  (video: HTMLVideoElement, { src }) => loadHls(video, src).pipe(Effect.orElseSucceed(() => false)),
);

const HEADER_ACTION = "hit text-fg-3 hover:text-fg";

export const Player = Html.component({
  name: "Player",
  props: Schema.Struct({ id: Schema.Finite, name: Schema.String }),
  model: Schema.Struct({ src: Schema.NullOr(Schema.String), failed: Schema.Boolean }),
  message: PlayerMessage,
  events: PlayerEvents,
}).make({
  init: ($) => $.set({ src: null, failed: false }).run(FetchStream.make({ id: $.props.id })),
  update: {
    GotStream: ($, { src }) => $.evolve({ src }),
    FailedStream: ($) => $.evolve({ failed: true }),
    RequestedClosePlayer: ($) => $.emit(PlayerEvents.Closed()),
  },
  view: (h, model) => {
    const { id, name } = h.props;

    const screen = model.failed
      ? h.p
          .class("absolute inset-0 m-0 grid place-items-center font-mono text-mono text-fg-2")
          .children("couldn’t load this stream. open it on put.io")
      : model.src === null
        ? h.span
            .class("absolute inset-0 grid place-items-center font-mono text-mono text-fg-3")
            .children("loading…")
        : h.video
            .attr("controls", "")
            .attr("playsinline", "")
            .class("absolute inset-0 size-full")
            .onMount(
              AttachHls({ src: model.src }).pipe(Mount.map(() => PlayerMessage.FailedStream())),
            );

    return Dialog(h, {
      props: { open: true },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => PlayerMessage.RequestedClosePlayer(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div)?.class("fixed inset-0 bg-black/80"),
            dialog
              .viewport(h.div)
              .class("fixed inset-0 grid place-items-center p-4 max-[520px]:p-0")
              .children(
                dialog
                  .popup(h.div)
                  .attr("aria-label", `playing ${name}`)
                  .class(
                    "pop relative grid w-full max-w-[960px] overflow-hidden rounded-xl border border-line bg-bg",
                  )
                  .children(
                    h.div
                      .class(
                        "flex items-baseline gap-3 border-b border-line px-4 py-2.5 font-mono text-mono",
                      )
                      .children(
                        h.span
                          .class("min-w-0 grow truncate text-fg-2")
                          .attr("title", name)
                          .children(`▶ ${name}`),
                        h.a
                          .attr("href", putioUrl(id))
                          .attr("target", "_blank")
                          .attr("rel", "noopener noreferrer")
                          .class(HEADER_ACTION)
                          .children("put.io ↗"),
                        dialog
                          .initialFocus(dialog.close(h.button))
                          .class(HEADER_ACTION)
                          .attr("aria-label", "close player")
                          .children("esc"),
                      ),
                    h.div.class("relative aspect-video bg-black").children(screen),
                  ),
              ),
          ),
        ),
    });
  },
});
