import { Effect } from "effect";

export const getJson = (path: string) =>
  Effect.tryPromise(async () => {
    const response = await fetch(path, { headers: { accept: "application/json" } });

    if (!response.ok) throw new Error(`${path} returned ${response.status}`);

    const body: unknown = await response.json();

    return body;
  });
