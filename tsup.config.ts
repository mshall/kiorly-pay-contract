import { defineConfig } from "tsup";
// Declarations are emitted by scripts/build-dts.mjs (native TypeScript 7 tsc), not by tsup (its dts step needs the removed TS JS API).
export default defineConfig({
  entry: { index: "src/index.ts", "psp-vendors": "src/psp-vendors/index.ts", sdk: "src/sdk/index.ts", testkit: "src/testkit/index.ts", reference: "src/reference/index.ts", client: "src/client/index.ts", recovery: "src/recovery/index.ts", holds: "src/holds/index.ts" },
  format: ["esm", "cjs"], dts: false, sourcemap: true, clean: true, target: "node24", platform: "node",
});
