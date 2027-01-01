import { correctness, strict } from "@effect/tsgo/oxlint-presets";
import tailwindcss from "@tailwindcss/vite";
import uinaf, {
  env,
  ignorePatterns as sharedIgnorePatterns,
} from "@uinaf/oxlint-config/effect/vite-plus";
import { defineConfig, lazyPlugins } from "vite-plus";

const alchemyDevWorker = "http://localhost:1337";

const ignorePatterns = [
  ...sharedIgnorePatterns,
  "!.agents/skills/*/*.ts",
  ".alchemy/**",
  "dist/**",
  "workshop/**",
];

export default defineConfig({
  plugins: lazyPlugins(() => [tailwindcss()]),
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: { input: ["index.html", "privacy.html"] },
  },
  server: {
    proxy: {
      "/api": alchemyDevWorker,
      "/auth": alchemyDevWorker,
      "/agent": { target: alchemyDevWorker, ws: true },
    },
  },
  test: { include: ["src/**/*.test.ts"], silent: "passed-only" },
  staged: { "*": "effect-tsgo vp check --fix" },
  run: {
    tasks: {
      ready: { command: [], dependsOn: ["check", "knip", "test", "test:opencode"] },
    },
  },
  fmt: {
    embeddedLanguageFormatting: "off",
    ignorePatterns: [...ignorePatterns, "**/*.html", "**/*.md", "public/**"],
  },
  lint: {
    extends: [uinaf, correctness, strict],
    env,
    ignorePatterns,
    jsPlugins: ["@xstate/effect/oxlint"],
    rules: {
      "@nkzw/no-instanceof": "off",
      curly: "off",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "import/no-namespace": ["error", { ignore: ["alchemy", "@alchemy.run/*"] }],
      "typescript/unbound-method": "off",
      "unicorn/consistent-function-scoping": "off",
      "unicorn/prefer-structured-clone": "off",
      "oxc/no-accumulating-spread": "error",
      "xstate-effect/no-inline-effect": "error",
    },
    overrides: [
      {
        files: [
          "**/*.{test,spec,integration,e2e}.{ts,tsx,mts,cts}",
          "**/__tests__/**/*.{ts,tsx,mts,cts}",
        ],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unsafe-argument": "error",
          "typescript/no-unsafe-assignment": "error",
          "typescript/no-unsafe-member-access": "error",
        },
      },
      {
        files: [
          ".agents/**",
          "scripts/**",
          "src/server/testing/**",
          "src/server/evals/**",
          "src/client/agent/agent.ts",
        ],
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
  },
});
