import type { KnipConfig } from "knip";

const cssImports = (text: string) =>
  [...text.matchAll(/@import\s+["']([^"']+)["']/g)]
    .map(([, path]) => `import "${path}";`)
    .join("\n");

export default {
  entry: [
    "alchemy.run.ts",
    "proof/opencode/*.mjs",
    "src/client/lab/lab.ts",
    "src/client/styles.css",
    "src/server/testing/dev-fake.ts",
  ],
  project: ["src/**/*.{ts,css}", "*.ts"],
  ignoreBinaries: ["sqlite3"],
  ignoreDependencies: ["@effect/language-service", "@playwright/cli"],
  compilers: { css: cssImports },
} satisfies KnipConfig;
