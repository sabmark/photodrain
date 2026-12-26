import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { getTakeoutArchiveId, parseTakeoutZipNames, recordTakeoutArchive, syncTakeoutExport, TAKEOUT_PAGE_TEXT_SCRIPT } from "../electron/takeoutExportFlow.ts";
import type { TakeoutExportPage, TakeoutExportStatus } from "../electron/takeoutExportFlow.ts";
import type { TakeoutArchiveStatus } from "../electron/types.ts";

const OLD = { id: "old", href: "https://takeout.google.com/manage/archive/old" };
const NEW = { id: "new", href: "https://takeout.google.com/manage/archive/new" };

function ready(...readyArchives: Array<typeof OLD>): TakeoutExportStatus {
  return { inProgress: false, readyArchives, readyNonPhotosCount: 0 };
}
const inProgress: TakeoutExportStatus = { inProgress: true, readyArchives: [], readyNonPhotosCount: 0 };

function setup(options: {
  statuses: TakeoutExportStatus[];
  history?: Record<string, TakeoutArchiveStatus>;
  zips?: Record<string, string[]>;
  localZips?: string[];
  todayFiles?: number;
  limited?: string[];
  limitedOnClick?: string[];
  downloads?: (id: string) => { ok: boolean; zips: string[] };
}) {
  const history = options.history ?? {};
  const localZips = new Set(options.localZips ?? []);
  const zips = options.zips ?? { old: ["old-001.zip"], new: ["new-001.zip"] };
  const events: string[] = [];
  let inspected = 0;
  const page: TakeoutExportPage = {
    waitOrThrow: async () => {},
    waitForActiveDownload: async () => null,
    inspectExports: async () => options.statuses[Math.min(inspected++, options.statuses.length - 1)],
    openArchive: async (archive) => ({
      zipNames: zips[archive.id] ?? [],
      limitReached: options.limited?.includes(archive.id) ?? false
    }),
    downloadOpenArchive: async (archive) => {
      events.push(`download:${archive.id}`);
      if (options.limitedOnClick?.includes(archive.id)) {
        return "limit-reached";
      }
      const outcome = options.downloads?.(archive.id) ?? { ok: true, zips: zips[archive.id] };
      outcome.zips.forEach((name) => localZips.add(name));
      return { ok: outcome.ok, message: "download result" };
    },
    createExport: async () => { events.push("create"); },
    countCurrentBackupFiles: () => options.todayFiles ?? 0,
    requireManualAction: (message) => {
      events.push("manual");
      return { ok: false, message };
    },
    sleep: async () => {}
  };
  const run = () => {
    inspected = 0;
    return syncTakeoutExport({
      page,
      history: {
        get: (id) => history[id] ?? null,
        set: (id, status) => { history[id] = status; }
      },
      hasValidLocalZip: (name) => localZips.has(name),
      log: () => {}
    });
  };
  return { run, events, history };
}

test("requests a new export when the only available one was already downloaded", async () => {
  const { run, events, history } = setup({ statuses: [ready(OLD), inProgress, ready(NEW, OLD)], history: { old: "downloaded" } });
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, ["create", "download:new"]);
  assert.equal(history.new, "downloaded");
});

test("downloads an available export that was never downloaded", async () => {
  const { run, events, history } = setup({ statuses: [ready(OLD)] });
  await run();
  assert.deepEqual(events, ["download:old"]);
  assert.equal(history.old, "downloaded");
});

test("chooses the unused export regardless of its position", async () => {
  const { run, events } = setup({ statuses: [ready(OLD, NEW)], history: { old: "downloaded" } });
  await run();
  assert.deepEqual(events, ["download:new"]);
});

test("recognises an unrecorded export from valid ZIPs in earlier backup folders", async () => {
  const { run, events, history } = setup({ statuses: [ready(OLD), ready(NEW, OLD)], localZips: ["old-001.zip"] });
  await run();
  assert.deepEqual(events, ["create", "download:new"]);
  assert.equal(history.old, "downloaded");
});

test("does not treat a partly downloaded multi-part export as used", async () => {
  const { run, events, history } = setup({
    statuses: [ready(OLD)],
    zips: { old: ["old-001.zip", "old-002.zip"] },
    localZips: ["old-001.zip"],
    downloads: () => ({ ok: true, zips: ["old-001.zip"] })
  });
  await run();
  assert.deepEqual(events, ["download:old"]);
  assert.equal(history.old, undefined);
});

test("does not mark a failed or cancelled download as used, so the next run reuses it", async () => {
  const { run, events, history } = setup({ statuses: [ready(OLD)], downloads: () => ({ ok: false, zips: [] }) });
  await run();
  await run();
  assert.deepEqual(events, ["download:old", "download:old"]);
  assert.equal(history.old, undefined);
});

test("does not guess that an export is used when Google lists no ZIP names", async () => {
  const { run, events, history } = setup({ statuses: [ready(OLD)], zips: { old: [] } });
  await run();
  assert.deepEqual(events, ["download:old"]);
  assert.equal(history.old, undefined);
});

for (const kind of ["limited", "limitedOnClick"] as const) {
  test(`requests one new export and never loops when the download limit is reached (${kind})`, async () => {
    const { run, events, history } = setup({ statuses: [ready(OLD)], [kind]: ["old"] });
    assert.equal((await run()).ok, false);
    assert.deepEqual(events.filter((event) => event === "create"), ["create"]);
    assert.equal(events.at(-1), "manual");
    assert.equal(history.old, "limit-reached");
  });
}

test("does not request a duplicate export when today's backup already has valid ZIPs", async () => {
  const { run, events } = setup({ statuses: [ready(OLD)], history: { old: "downloaded" }, todayFiles: 1 });
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, []);
});

test("waits for an in-progress export instead of requesting another", async () => {
  const { run, events } = setup({ statuses: [inProgress, inProgress, ready(NEW, OLD)], history: { old: "downloaded" } });
  await run();
  assert.deepEqual(events, ["download:new"]);
});

test("asks for manual action when an in-progress export disappears", async () => {
  const { run, events } = setup({ statuses: [inProgress, ready()] });
  await run();
  assert.deepEqual(events, ["manual"]);
});

test("requests a Photos export after another product's export finishes", async () => {
  const { run, events } = setup({ statuses: [inProgress, { inProgress: false, readyArchives: [], readyNonPhotosCount: 1 }, ready(NEW)] });
  await run();
  assert.deepEqual(events, ["create", "download:new"]);
});

test("returns the result of a download that is already active", async () => {
  const result = await syncTakeoutExport({
    page: { waitOrThrow: async () => {}, waitForActiveDownload: async () => ({ ok: true, message: "active" }) } as unknown as TakeoutExportPage,
    history: { get: () => null, set: () => {} },
    hasValidLocalZip: () => false,
    log: () => {}
  });
  assert.equal(result.message, "active");
});

test("records used exports separately for each profile and survives saving to disk", () => {
  const profiles = [
    { id: "a", name: "A", backupFolder: null },
    { id: "b", name: "B", backupFolder: null, takeoutArchives: { first: "limit-reached" as const } }
  ];
  const saved = JSON.parse(JSON.stringify(recordTakeoutArchive(profiles, "b", "second", "downloaded")));
  assert.deepEqual(saved, [
    profiles[0],
    { ...profiles[1], takeoutArchives: { first: "limit-reached", second: "downloaded" } }
  ]);
});

test("reads the archive ID from Google's archive links", () => {
  assert.equal(getTakeoutArchiveId("https://takeout.google.com/manage/archive/298d0177-58e3-42a8-8ce7-5e8106f8b2b1"), "298d0177-58e3-42a8-8ce7-5e8106f8b2b1");
  assert.equal(getTakeoutArchiveId("./manage/archive/abc_-1?quotaExceeded=true"), "abc_-1");
  assert.equal(getTakeoutArchiveId("https://takeout.google.com/manage"), null);
});

test("ignores ZIP names that appear only in the archive page's hidden data", () => {
  const visible = "Downloadable Zips: takeout-20261220T174230Z-1-001.zip (Number of times already downloaded: 1)";
  const document = { body: { innerText: visible, textContent: `${visible} data:["takeout-20261220T174230Z-001.zip"]` } };
  const text = vm.runInNewContext(TAKEOUT_PAGE_TEXT_SCRIPT, { document }) as string;
  assert.deepEqual(parseTakeoutZipNames(text), ["takeout-20261220T174230Z-1-001.zip"]);
});

test("reads every distinct ZIP name from Google's archive summary", () => {
  const text = "Downloadable Zips: takeout-20261106T230856Z-1-001.zip (Number of times already downloaded: 0) takeout-20261106T230856Z-1-002.zip (Number of times already downloaded: 1) takeout-20261106T230856Z-1-001.zip";
  assert.deepEqual(parseTakeoutZipNames(text), ["takeout-20261106T230856Z-1-001.zip", "takeout-20261106T230856Z-1-002.zip"]);
  assert.deepEqual(parseTakeoutZipNames("Google Photos Completed"), []);
});
