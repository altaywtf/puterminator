import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SourceTextModule } from "node:vm";

const seen = new Set();
const budget = 2 * 1024 * 1024;

function eagerBytes(path) {
  if (seen.has(path)) return 0;
  seen.add(path);
  const source = readFileSync(path, "utf8");
  const module = new SourceTextModule(source);
  let bytes = Buffer.byteLength(source);

  for (const { specifier } of module.moduleRequests) {
    if (specifier.startsWith(".")) bytes += eagerBytes(resolve(path, "..", specifier));
  }

  return bytes;
}

const bytes = eagerBytes(
  resolve(process.argv[2] ?? ".alchemy/bundles/Puterminator-fake-Worker/worker.js"),
);

process.stdout.write(
  `Worker startup: ${bytes} bytes in ${seen.size} static modules (budget ${budget})\n`,
);

if (bytes > budget)
  throw new Error("Worker startup bundle exceeded 2 MiB. Check eager imports before deploying.");
