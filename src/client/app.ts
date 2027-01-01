import { Component } from "effect/ui";
import { AgentLayer, AppDef, init, subscriptions, update } from "./main";
import { view } from "./view";

export const App = AppDef.make({ init, update, subscriptions, view }).pipe(
  Component.provide(AgentLayer),
);
