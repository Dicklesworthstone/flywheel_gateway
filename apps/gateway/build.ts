import { cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("./dist/", import.meta.url);
for (const [entry, naming] of [
  ["./src/server.ts", "index.js"],
  ["./src/instance-backup-worker.ts", "instance-backup-worker.js"],
] as const) {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(new URL(entry, import.meta.url))],
    outdir: fileURLToPath(dist),
    naming,
    target: "bun",
    // The SDK resolves its optional native executable relative to its own package.
    // Keeping the import external preserves that location and packaged assets.
    external: ["@anthropic-ai/claude-agent-sdk"],
  });

  if (!result.success) {
    for (const message of result.logs) console.error(message);
    process.exit(1);
  }
}

// The bundled SQLite connection resolves this folder relative to dist/index.js.
// Ship the SQL files and journal so DB_AUTO_MIGRATE works in a fresh deployment.
await cp(
  new URL("./src/db/migrations/", import.meta.url),
  new URL("migrations/", dist),
  { recursive: true },
);

console.log(`Built gateway at ${fileURLToPath(new URL("index.js", dist))}`);
