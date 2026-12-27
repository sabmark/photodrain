import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { getTakeoutArchiveId, isCurrentExportBackedUp, listMissingZips, parseTakeoutPartIndexes, parseTakeoutZipNames, recordTakeoutArchive, syncTakeoutExport, TAKEOUT_DOWNLOAD_LINKS_SCRIPT, TAKEOUT_PAGE_TEXT_SCRIPT } from "../electron/takeoutExportFlow.ts";
import type { TakeoutExportPage, TakeoutExportStatus } from "../electron/takeoutExportFlow.ts";
import type { CurrentTakeoutExport, TakeoutArchiveStatus } from "../electron/types.ts";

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
  today?: string[];
  limited?: string[];
  limitedOnClick?: string[];
  parts?: number[];
  current?: CurrentTakeoutExport;
  activeDownload?: boolean;
  downloads?: (id: string, partIndex: number | null) => { ok: boolean; zips: string[]; zipName?: string | null } | "limit-reached";
}) {
  let current = options.current ?? null;
  const history = options.history ?? {};
  const localZips = new Set([...(options.localZips ?? []), ...(options.today ?? [])]);
  const zips = options.zips ?? { old: ["takeout-20260101T000000Z-001.zip"], new: ["takeout-20260201T000000Z-001.zip"] };
  const events: string[] = [];
  let inspected = 0;
  const page: TakeoutExportPage = {
    waitOrThrow: async () => {},
    waitForActiveDownload: async () => options.activeDownload ? { ok: true, message: "active" } : null,
    inspectExports: async () => options.statuses[Math.min(inspected++, options.statuses.length - 1)],
    openArchive: async (archive) => ({
      zipNames: zips[archive.id] ?? [],
      partIndexes: options.parts ?? (zips[archive.id] ?? []).map((_name, index) => index),
      limitReached: options.limited?.includes(archive.id) ?? false
    }),
    downloadPart: async (archive, partIndex) => {
      events.push(partIndex ? `download:${archive.id}:${partIndex}` : `download:${archive.id}`);
      if (options.limitedOnClick?.includes(archive.id)) {
        return "limit-reached";
      }
      const outcome = options.downloads?.(archive.id, partIndex) ?? { ok: true, zips: (zips[archive.id] ?? []).slice(partIndex ?? 0, (partIndex ?? 0) + 1) };
      if (outcome === "limit-reached") {
        return outcome;
      }
      outcome.zips.forEach((name) => localZips.add(name));
      return { ok: outcome.ok, message: "download result", zipName: outcome.zipName === undefined ? outcome.zips[0] ?? null : outcome.zipName };
    },
    createExport: async () => { events.push("create"); },
    listCurrentBackupFiles: () => options.today ?? [],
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
        set: (id, status) => { history[id] = status; },
        getCurrent: () => current,
        setCurrent: (value) => { current = value; }
      },
      hasValidLocalZip: (name) => localZips.has(name),
      log: () => {}
    });
  };
  return { run, events, history, getCurrent: () => current, missing: () => current ? listMissingZips(current, (name) => localZips.has(name)) : [] };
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
  const { run, events, history } = setup({ statuses: [ready(OLD), ready(NEW, OLD)], localZips: ["takeout-20260101T000000Z-001.zip"] });
  await run();
  assert.deepEqual(events, ["create", "download:new"]);
  assert.equal(history.old, "downloaded");
});

test("does not treat a partly downloaded multi-part export as used", async () => {
  const { run, events, history } = setup({
    statuses: [ready(OLD)],
    zips: { old: ["takeout-20260101T000000Z-001.zip", "takeout-20260101T000000Z-002.zip"] },
    localZips: ["takeout-20260101T000000Z-001.zip"],
    downloads: () => ({ ok: true, zips: [] })
  });
  assert.equal((await run()).ok, false);
  assert.deepEqual(events, ["download:old:1", "manual"]);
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
  assert.equal((await run()).ok, false);
  assert.deepEqual(events, ["manual"]);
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
  const { run, events } = setup({ statuses: [ready(OLD)], history: { old: "downloaded" }, today: ["takeout-20260101T000000Z-001.zip"] });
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

const SPLIT = { old: ["takeout-20260101T000000Z-001.zip", "takeout-20260101T000000Z-002.zip", "takeout-20260101T000000Z-003.zip"], new: ["takeout-20260201T000000Z-001.zip"] };

test("downloads every ZIP of a split export before recording it", async () => {
  const { run, events, history, missing } = setup({ statuses: [ready(OLD)], zips: SPLIT });
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, ["download:old", "download:old:1", "download:old:2"]);
  assert.equal(history.old, "downloaded");
  assert.deepEqual(missing(), []);
});

test("downloads only the missing ZIPs on a rerun, even with ZIPs in today's folder", async () => {
  const { run, events } = setup({ statuses: [ready(OLD)], zips: SPLIT, today: ["takeout-20260101T000000Z-001.zip", "takeout-20260101T000000Z-003.zip"] });
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, ["download:old:1"]);
});

test("stops and names the missing ZIPs when one part is cancelled", async () => {
  const { run, events, history, missing } = setup({
    statuses: [ready(OLD)],
    zips: SPLIT,
    downloads: (_id, part) => ({ ok: true, zips: part === 0 ? ["takeout-20260101T000000Z-001.zip"] : [] })
  });
  const result = await run();
  assert.equal(result.ok, false);
  assert.match(result.message, /takeout-20260101T000000Z-002\.zip, takeout-20260101T000000Z-003\.zip/);
  assert.deepEqual(events, ["download:old", "download:old:1", "manual"]);
  assert.equal(history.old, undefined);
  assert.deepEqual(missing(), ["takeout-20260101T000000Z-002.zip", "takeout-20260101T000000Z-003.zip"]);
});

test("replaces a split export whose later ZIP hits the limit instead of accepting today's first ZIP", async () => {
  const { run, events, missing } = setup({
    statuses: [ready(OLD), ready(OLD), ready(NEW, OLD)],
    zips: SPLIT,
    today: ["takeout-20260101T000000Z-001.zip"],
    localZips: [],
    downloads: (id, part) => id === "old" && part === 1 ? "limit-reached" : { ok: true, zips: [SPLIT[id as "old" | "new"][part ?? 0]] }
  });
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, ["download:old:1", "create", "download:new"]);
  assert.deepEqual(missing(), []);
});

test("does not accept today's first ZIP when its split export is already at the limit", async () => {
  const { run, events, missing } = setup({ statuses: [ready(OLD)], zips: SPLIT, limited: ["old"], today: ["takeout-20260101T000000Z-001.zip"] });
  assert.equal((await run()).ok, false);
  assert.deepEqual(events, ["create", "manual"]);
  assert.deepEqual(missing(), ["takeout-20260101T000000Z-002.zip", "takeout-20260101T000000Z-003.zip"]);
});

test("does not accept today's ZIPs when their export is unknown", async () => {
  const { run, events } = setup({ statuses: [ready()], today: ["other-001.zip"] });
  assert.equal((await run()).ok, false);
  assert.deepEqual(events, ["create", "manual"]);
});

test("tracks a newer complete export instead of a stale incomplete one", async () => {
  const { run, events, getCurrent } = setup({
    statuses: [ready(NEW, OLD)],
    history: { old: "downloaded" },
    today: ["takeout-20260201T000000Z-001.zip"],
    current: { id: "old", zipNames: ["takeout-20260101T000000Z-001.zip"], partCount: 1 }
  });
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, []);
  assert.equal(getCurrent()?.id, "new");
});

test("does not let an older complete export hide a newer one at the limit", async () => {
  const { run, getCurrent } = setup({ statuses: [ready(NEW, OLD)], zips: SPLIT, limited: ["new"], today: SPLIT.old });
  assert.equal((await run()).ok, false);
  assert.equal(getCurrent()?.id, "new");
});

test("requests a new export instead of falling back to an older one when the newest hits its limit", async () => {
  for (const kind of ["limited", "limitedOnClick"] as const) {
    const { run, events, getCurrent } = setup({ statuses: [ready(NEW, OLD)], [kind]: ["new"] });
    assert.equal((await run()).ok, false);
    assert.equal(events.includes("download:old"), false);
    assert.equal(events.includes("create"), true);
    assert.equal(getCurrent()?.id, "new");
  }
});

test("does not let an older export replace a newer incomplete one that Google no longer lists", async () => {
  for (const history of [{}, { old: "downloaded" as const }]) {
    const { run, events, getCurrent } = setup({
      statuses: [ready(OLD)],
      history,
      today: ["takeout-20260101T000000Z-001.zip"],
      current: { id: "new", zipNames: ["takeout-20260201T000000Z-001.zip"], partCount: 1 }
    });
    assert.equal((await run()).ok, false);
    assert.deepEqual(events, ["create", "manual"]);
    assert.equal(getCurrent()?.id, "new");
  }
});

test("does not download an older export after a newer one was backed up today", async () => {
  const { run, events } = setup({
    statuses: [ready(NEW, OLD)],
    history: { new: "downloaded" },
    today: ["takeout-20260201T000000Z-001.zip"]
  });
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, []);
});

test("chooses the newest unused export even when Google lists it last", async () => {
  const { run, events, getCurrent } = setup({ statuses: [ready(OLD, NEW)] });
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, ["download:new"]);
  assert.equal(getCurrent()?.id, "new");
});

test("does not track a recorded export whose ZIP names did not load", async () => {
  const { run, getCurrent } = setup({ statuses: [ready(OLD)], zips: { old: [] }, history: { old: "downloaded" } });
  await run();
  assert.equal(getCurrent(), null);
});

test("never falls back to an older export when a newer one shows no ZIP names", async () => {
  const zips = { new: [], old: ["takeout-20260101T000000Z-001.zip"] };
  const cases = [
    { limited: ["new"] },
    { history: { new: "downloaded" as const } },
    { limited: ["new"], current: { id: "earlier", zipNames: ["takeout-20250101T000000Z-001.zip"], partCount: 1 } }
  ];
  for (const options of cases) {
    const { run, events, getCurrent } = setup({ statuses: [ready(NEW, OLD)], zips, ...options });
    // The second run must not trust what the first one recorded.
    await run();
    await run();
    assert.equal(events.includes("download:old"), false);
    assert.equal(events.includes("create"), true);
    assert.notEqual(getCurrent()?.id, "old");
  }
});

test("an older export without ZIP names does not block a newer unused one or a finished backup", async () => {
  const zips = { new: ["takeout-20260201T000000Z-001.zip"], old: [] };
  const first = setup({ statuses: [ready(NEW, OLD)], zips });
  assert.equal((await first.run()).ok, true);
  assert.deepEqual(first.events, ["download:new"]);
  const second = setup({ statuses: [ready(NEW, OLD)], zips, history: { new: "downloaded" }, today: zips.new });
  assert.equal((await second.run()).ok, true);
  assert.deepEqual(second.events, []);
});

test("stays incomplete when a later page view names fewer ZIPs than before", async () => {
  const { run, missing } = setup({
    statuses: [ready(OLD)],
    zips: { old: ["takeout-20260101T000000Z-001.zip"] },
    parts: [],
    current: { id: "old", zipNames: SPLIT.old, partCount: 0 }
  });
  assert.equal((await run()).ok, false);
  assert.equal(missing().length, 1);
});

test("still downloads every ZIP when Google orders its links differently from its names", async () => {
  const order = ["takeout-20260101T000000Z-003.zip", "takeout-20260101T000000Z-001.zip", "takeout-20260101T000000Z-002.zip"];
  const { run, history } = setup({
    statuses: [ready(OLD)],
    zips: SPLIT,
    localZips: ["takeout-20260101T000000Z-001.zip"],
    downloads: (_id, part) => ({ ok: true, zips: [order[part ?? 0]] })
  });
  assert.equal((await run()).ok, true);
  assert.equal(history.old, "downloaded");
});

test("unlocks cleanup only for a complete export with a ZIP in the current folder", () => {
  const current = { id: "x", zipNames: ["a.zip", "b.zip"], partCount: 2 };
  assert.equal(isCurrentExportBackedUp(current, ["b.zip"], () => true), true);
  assert.equal(isCurrentExportBackedUp(current, ["b.zip"], (name) => name === "b.zip"), false);
  assert.equal(isCurrentExportBackedUp(current, [], () => true), false);
  assert.equal(isCurrentExportBackedUp(current, ["unrelated.zip"], () => true), false);
  assert.equal(isCurrentExportBackedUp({ ...current, partCount: 3 }, ["b.zip"], () => true), false);
  assert.equal(isCurrentExportBackedUp(null, ["a.zip"], () => true), false);
});

test("stays incomplete when Google offers more downloads than it names", async () => {
  const { run, history, missing } = setup({ statuses: [ready(OLD)], parts: [0, 1] });
  assert.equal((await run()).ok, false);
  assert.equal(history.old, undefined);
  assert.equal(missing().length, 1);
});

test("returns the result of a download that is already active", async () => {
  const { run, events } = setup({ statuses: [ready(OLD)], activeDownload: true });
  assert.equal((await run()).message, "active");
  assert.deepEqual(events, []);
});

test("reports an active download as incomplete while other ZIPs of its export are missing", async () => {
  const { run, events } = setup({
    statuses: [ready(OLD)],
    activeDownload: true,
    current: { id: "old", zipNames: SPLIT.old, partCount: 3 },
    localZips: ["takeout-20260101T000000Z-001.zip"]
  });
  assert.equal((await run()).ok, false);
  assert.deepEqual(events, ["manual"]);
});

test("does not count Google's See report link as a ZIP of the export", () => {
  const link = (label: string, textContent: string, index: number) => {
    const attributes: Record<string, string> = { "aria-label": label, href: `takeout/download?j=e06eee5e&i=${index}&user=1` };
    return { textContent, getAttribute: (name: string) => attributes[name] ?? null };
  };
  const read = (links: unknown[]) => parseTakeoutPartIndexes(
    [...vm.runInNewContext(TAKEOUT_DOWNLOAD_LINKS_SCRIPT, { document: { querySelectorAll: () => links } }) as string[]]
  );
  assert.deepEqual(read([link("See report", "", 1), link("Download again", "", 0)]), [0]);
  assert.deepEqual(read([link("", "See report", 2), link("Download", "", 0), link("Download", "", 1)]), [0, 1]);
  // An unfamiliar label still counts, so an unknown ZIP keeps cleanup locked.
  assert.deepEqual(read([link("Herunterladen", "", 0), link("", "", 1)]), [0, 1]);
});

test("reads each distinct part from Google's download links", () => {
  assert.deepEqual(parseTakeoutPartIndexes([
    "takeout/download?j=298d0177&i=10&user=1",
    "takeout/download?j=298d0177&i=2&user=1",
    "https://takeout.google.com/takeout/download?j=298d0177&user=1&i=0",
    "takeout/download?j=298d0177&i=2&user=1",
    "takeout/download?j=298d0177"
  ]), [0, 2, 10]);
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
