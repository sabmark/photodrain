import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

test("the CommonJS preload build does not overwrite main-process modules", () => {
  const output = execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.preload.json", "--listFilesOnly"], { encoding: "utf8" });
  const files = output.split(/\r?\n/).filter((file) => file && !file.includes("node_modules")).map((file) => path.basename(file)).sort();
  assert.deepEqual(files, ["preload.cts", "types.ts"]);
});
