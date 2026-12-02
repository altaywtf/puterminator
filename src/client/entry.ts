import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { App } from "./app";

const root = document.getElementById("root");

if (root) Layer.launch(BrowserHost.mount(App, {}, root)).pipe(Effect.runFork);
