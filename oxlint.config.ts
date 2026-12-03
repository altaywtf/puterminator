import { correctness, strict } from "@effect/tsgo/oxlint-presets";
import uinaf, { env, ignorePatterns, options } from "@uinaf/oxlint-config/effect";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [uinaf, correctness, strict],
  env,
  ignorePatterns: [...ignorePatterns, ".alchemy/**", "dist/**", "workshop/**"],
  jsPlugins: ["@xstate/effect/oxlint"],
  options,
  rules: {
    "@nkzw/no-instanceof": "off",
    "curly": "off",
    "eqeqeq": ["error", "always", { null: "ignore" }],
    "import/no-namespace": ["error", { ignore: ["alchemy", "@alchemy.run/*"] }],
    "typescript/no-explicit-any": "off",
    "typescript/no-unsafe-argument": "off",
    "typescript/no-unsafe-assignment": "off",
    "typescript/no-unsafe-call": "off",
    "typescript/no-unsafe-member-access": "off",
    "typescript/no-unsafe-return": "off",
    "typescript/no-unsafe-type-assertion": "off",
    "typescript/unbound-method": "off",
    "unicorn/consistent-function-scoping": "off",
    "unicorn/prefer-structured-clone": "off",
    "oxc/no-accumulating-spread": "error",
    "xstate-effect/no-inline-effect": "error",
  },
  overrides: [
    {
      files: ["scripts/**", "src/server/testing/**", "src/client/agent/agent.ts"],
      rules: { "no-console": "off" },
    },
    {
      files: ["src/client/components/art.ts"],
      rules: { "typescript/no-misused-spread": "off" },
    },
    {
      files: ["src/server/worker.ts"],
      rules: { "no-control-regex": "off" },
    },
    {
      files: ["src/server/agent.ts"],
      rules: { "effecttsgo/return-effect-in-gen": "off" },
    },
    {
      files: ["src/server/user-agent.ts"],
      rules: { "effecttsgo/lazy-effect": "off" },
    },
    {
      files: ["src/server/runner.ts"],
      rules: { "effecttsgo/abort-controller-in-effect": "off" },
    },
  ],
});
