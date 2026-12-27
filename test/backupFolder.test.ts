import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureBackupFolder, findInBackupFolders, getBackupDate, getDatedBackupFolder } from "../electron/backupFolder.ts";

test("derives and recreates a missing dated backup folder under the selected root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "photodrain-backup-root-"));
  try {
    const folder = getDatedBackupFolder(root, new Date("2026-08-17T12:00:00.000Z"));
    assert.equal(folder, path.join(root, "2026-08-17"));
    assert.equal(fs.existsSync(folder!), false);

    assert.equal(ensureBackupFolder(folder), folder);
    assert.equal(fs.statSync(folder!).isDirectory(), true);
    assert.doesNotThrow(() => ensureBackupFolder(folder));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("keeps one dated folder for a run until a day after its last download activity", () => {
  const startedAt = new Date("2026-08-17T23:50:00.000Z");
  const lastActiveAt = new Date("2026-08-18T22:00:00.000Z");
  const nextMorning = new Date("2026-08-19T03:00:00.000Z");
  assert.equal(getBackupDate({ startedAt, lastActiveAt }, nextMorning), startedAt);
  assert.equal(getBackupDate(null, nextMorning), nextMorning);
  const muchLater = new Date("2026-08-19T22:01:00.000Z");
  assert.equal(getBackupDate({ startedAt, lastActiveAt }, muchLater), muchLater);
});

test("does not create a folder when no backup root is configured", () => {
  assert.equal(getDatedBackupFolder(null), null);
  assert.equal(ensureBackupFolder(null), null);
});

test("finds a file only in dated backup folders or the fallback folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "photodrain-backup-search-"));
  try {
    for (const folder of ["2026-08-17", "2026-08-18", "other"]) {
      fs.mkdirSync(path.join(root, folder));
    }
    fs.writeFileSync(path.join(root, "2026-08-17", "a.zip"), "bad");
    fs.writeFileSync(path.join(root, "2026-08-18", "a.zip"), "good");
    fs.writeFileSync(path.join(root, "other", "b.zip"), "good");
    const isGood = (file: string) => fs.readFileSync(file, "utf8") === "good";

    assert.equal(findInBackupFolders(root, null, "a.zip", isGood), true);
    assert.equal(findInBackupFolders(root, null, "b.zip", isGood), false);
    assert.equal(findInBackupFolders(null, path.join(root, "other"), "b.zip", isGood), true);
    assert.equal(findInBackupFolders(path.join(root, "missing"), null, "a.zip", isGood), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
