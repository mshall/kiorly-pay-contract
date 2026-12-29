import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (p: string) => fileURLToPath(new URL(`./src/${p}`, import.meta.url));
// Mutation runs point the recovery, holds and testkit entries at the compiled (mutated) output:
// PAYC_DIST=<dir with recovery.js, holds.js, testkit.js> (see scripts/mutation/run.mjs). Without it the tests run against src.
const dist = process.env.PAYC_DIST;
const compiled = dist ? [{ find: /^@kiorly\/pay-contract\/(recovery|holds|testkit)$/, replacement: `${dist}/$1.js` }] : [];
export default defineConfig({
  resolve: { alias: [
    ...compiled,
    { find: /^@kiorly\/pay-contract\/(sdk|testkit|reference|client|psp-vendors|recovery|holds)$/, replacement: src("$1/index.ts") },
    { find: /^@kiorly\/pay-contract$/, replacement: src("index.ts") },
  ] },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
