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

export class NotConnected extends Schema.TaggedError<NotConnected>()("NotConnected", {}) {}

const backoff = (attempts: number) => Duration.millis(Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, attempts - 1)));

const agentUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/agent`;

const openSocket = Effect.callback<WebSocket, Error>((resume) => {
  const socket = new WebSocket(agentUrl());
  const onOpen = () => resume(Effect.succeed(socket));
  const onError = () => resume(Effect.fail(new Error("Could not reach the agent")));
  socket.addEventListener("open", onOpen, { once: true });
  socket.addEventListener("error", onError, { once: true });

  return Effect.sync(() => {
    socket.removeEventListener("open", onOpen);
    socket.removeEventListener("error", onError);
    socket.close();
  });
}).pipe(Effect.timeoutOrElse({ duration: CONNECT_TIMEOUT, orElse: () => Effect.fail(new Error("Agent connection timed out")) }));

const decodeServerFrame = Schema.decodeUnknownExit(ServerFrame);
const encodeClientFrame = Schema.encodeSync(ClientFrame);

const socketEvents = (socket: WebSocket) =>
  Stream.callback<AgentUpdate>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onFrame = (event: MessageEvent) => {
          const exit = decodeServerFrame(event.data);

          if (Exit.isSuccess(exit)) Queue.offerUnsafe(queue, AgentUpdate.Received({ event: exit.value, at: Date.now() }));
          else if (import.meta.env.DEV) console.warn("dropped a malformed agent frame", exit.cause);
        };

        const onClose = () => Queue.endUnsafe(queue);

        socket.addEventListener("message", onFrame);
        socket.addEventListener("close", onClose);

        return { onFrame, onClose };
      }),
      ({ onFrame, onClose }) =>
        Effect.sync(() => {
          socket.removeEventListener("message", onFrame);
          socket.removeEventListener("close", onClose);
        }),
    ).pipe(Effect.flatMap(() => Effect.never)),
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
      const current = yield* Ref.make<WebSocket | null>(null);
      const wake = yield* Queue.sliding<void>(1);

      const session = Stream.unwrap(
        Effect.acquireRelease(openSocket, (socket) => Ref.set(current, null).pipe(Effect.andThen(Effect.sync(() => socket.close())))).pipe(
          Effect.tap((socket) => Ref.set(current, socket)),
          Effect.map((socket) => Stream.concat(Stream.make(AgentUpdate.Connected()), socketEvents(socket))),
        ),
      );

      const updates = Stream.unwrap(
        Effect.map(Ref.make(0), (attempts) => {
          const lost = Stream.unwrap(
            Effect.map(Ref.updateAndGet(attempts, (n) => n + 1), (n) =>
              Stream.concat(
                Stream.make(AgentUpdate.Lost({ attempts: n })),
                Stream.fromEffect(Queue.clear(wake).pipe(Effect.andThen(Effect.raceFirst(Effect.sleep(backoff(n)), Queue.take(wake))))).pipe(Stream.drain),
              ),
            ),
          );

          return Stream.forever(
            Stream.concat(
              session.pipe(
                Stream.tap((update) => (AgentUpdate.$is("Connected")(update) ? Ref.set(attempts, 0) : Effect.void)),
                Stream.ignore,
              ),
              lost,
            ),
          );
        }),
      );

      const send = (event: ClientEvent) =>
        Ref.get(current).pipe(
          Effect.flatMap((socket) =>
            socket ? Effect.try({ try: () => socket.send(encodeClientFrame(event)), catch: () => new NotConnected() }) : Effect.fail(new NotConnected()),
          ),
        );

      return { updates, send, retryNow: Queue.offer(wake, undefined).pipe(Effect.asVoid) };
    }),
  );
}
