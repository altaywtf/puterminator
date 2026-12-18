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
    "typescript/unbound-method": "off",
    "unicorn/consistent-function-scoping": "off",
    "unicorn/prefer-structured-clone": "off",
    "oxc/no-accumulating-spread": "error",
    "xstate-effect/no-inline-effect": "error",
  },
  overrides: [
    {
      files: ["**/*.{test,spec,integration,e2e}.{ts,tsx,mts,cts}", "**/__tests__/**/*.{ts,tsx,mts,cts}"],
      rules: {
        "typescript/no-explicit-any": "error",
        "typescript/no-unsafe-argument": "error",
        "typescript/no-unsafe-assignment": "error",
        "typescript/no-unsafe-member-access": "error",
      },
    },
    {
      files: ["scripts/**", "src/server/testing/**", "src/server/evals/**", "src/client/agent/agent.ts"],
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
      files: ["src/server/http/user-agent.ts"],
      rules: { "effecttsgo/lazy-effect": "off" },
    },
    {
      files: ["src/server/inference/runner.ts"],
      rules: { "effecttsgo/abort-controller-in-effect": "off" },
    },
  ],
});
