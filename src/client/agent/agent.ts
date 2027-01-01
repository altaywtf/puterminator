import { Context, Data, Duration, Effect, Exit, Layer, Queue, Ref, Schema, Stream } from "effect";
import { ClientFrame, ServerFrame } from "../../shared/contract";
import type { ClientEvent, ServerEvent } from "../../shared/contract";

const CONNECT_TIMEOUT = Duration.seconds(8);
const MAX_BACKOFF_MS = 10_000;

export type AgentUpdate = Data.TaggedEnum<{
  Connected: Record<never, never>;
  Lost: { readonly attempts: number };
  Received: { readonly event: ServerEvent; readonly at: number };
}>;

export const AgentUpdate = Data.taggedEnum<AgentUpdate>();

export class NotConnected extends Schema.TaggedError<
  NotConnected,
  { readonly brand: unique symbol }
>()("NotConnected", {}) {}

const backoff = (attempts: number) =>
  Duration.millis(Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, attempts - 1)));

const agentUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/agent`;

const decodeServerFrame = Schema.decodeUnknownExit(ServerFrame);
const encodeClientFrame = Schema.encodeSync(ClientFrame);

type Live = { socket: WebSocket | null };

const session = (live: Live) =>
  Stream.callback<AgentUpdate>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const socket = new WebSocket(agentUrl());
        const status = { opened: false };
        const end = () => Queue.endUnsafe(queue);

        const onOpen = () => {
          status.opened = true;
          live.socket = socket;
          Queue.offerUnsafe(queue, AgentUpdate.Connected());
        };

        const onFrame = (event: MessageEvent) => {
          const exit = decodeServerFrame(event.data);

          if (Exit.isSuccess(exit))
            Queue.offerUnsafe(queue, AgentUpdate.Received({ event: exit.value, at: Date.now() }));
          else if (import.meta.env.DEV) console.warn("dropped a malformed agent frame", exit.cause);
        };

        socket.addEventListener("open", onOpen);
        socket.addEventListener("message", onFrame);
        socket.addEventListener("close", end);
        socket.addEventListener("error", end);

        return { socket, status, onOpen, onFrame, end };
      }),
      ({ socket, onOpen, onFrame, end }) =>
        Effect.sync(() => {
          socket.removeEventListener("open", onOpen);
          socket.removeEventListener("message", onFrame);
          socket.removeEventListener("close", end);
          socket.removeEventListener("error", end);

          if (live.socket === socket) live.socket = null;
          socket.close();
        }),
    ).pipe(
      Effect.flatMap(({ status, end }) =>
        Effect.sleep(CONNECT_TIMEOUT).pipe(
          Effect.andThen(Effect.sync(() => (status.opened ? undefined : end()))),
        ),
      ),
      Effect.andThen(Effect.never),
    ),
  );

export class Agent extends Context.Service<
  Agent,
  {
    readonly updates: Stream.Stream<AgentUpdate>;
    readonly send: (event: ClientEvent) => Effect.Effect<void, NotConnected>;
    readonly retryNow: Effect.Effect<void>;
  }
>()("puterminator/Agent") {
  static readonly layer = Layer.effect(
    Agent,
    Effect.gen(function* () {
      const live: Live = { socket: null };
      const wake = yield* Queue.sliding<void>(1);

      const updates = Stream.unwrap(
        Effect.map(Ref.make(0), (attempts) => {
          const lost = Stream.unwrap(
            Effect.map(
              Ref.updateAndGet(attempts, (n) => n + 1),
              (n) =>
                Stream.concat(
                  Stream.make(AgentUpdate.Lost({ attempts: n })),
                  Stream.fromEffect(
                    Queue.clear(wake).pipe(
                      Effect.andThen(Effect.raceFirst(Effect.sleep(backoff(n)), Queue.take(wake))),
                    ),
                  ).pipe(Stream.drain),
                ),
            ),
          );

          return Stream.forever(
            Stream.concat(
              session(live).pipe(
                Stream.tap((update) =>
                  AgentUpdate.$is("Connected")(update) ? Ref.set(attempts, 0) : Effect.void,
                ),
              ),
              lost,
            ),
          );
        }),
      );

      const send = (event: ClientEvent) =>
        Effect.suspend(() => {
          const socket = live.socket;

          return socket?.readyState === WebSocket.OPEN
            ? Effect.try({
                try: () => socket.send(encodeClientFrame(event)),
                catch: () => new NotConnected(),
              })
            : Effect.fail(new NotConnected());
        });

      return { updates, send, retryNow: Queue.offer(wake, undefined).pipe(Effect.asVoid) };
    }),
  );
}
