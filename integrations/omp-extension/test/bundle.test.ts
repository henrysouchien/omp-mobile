/**
 * Ambient discovery (`~/.omp/agent/extensions/*.js`) imports the built bundle and calls its default export
 * as the extension factory. `bun run test` rebuilds dist first.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

test("dist/omp-mobile-bridge.js exports the extension factory as a function", async () => {
  const mod: { default?: unknown } = await import(join(import.meta.dir, "..", "dist", "omp-mobile-bridge.js"));
  expect(typeof (mod.default ?? mod)).toBe("function");
});
