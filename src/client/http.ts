import { Effect } from "effect";

export const getJson = (path: string) =>
  Effect.tryPromise(async (signal) => {
    const response = await fetch(path, { signal, headers: { accept: "application/json" } });

    if (!response.ok) throw new Error(`${path} returned ${response.status}`);

    const body: unknown = await response.json();

    return body;
  });
