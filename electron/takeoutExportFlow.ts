import type { AutomationResult, CurrentTakeoutExport, TakeoutArchiveStatus, UserProfile } from "./types.js";

export interface TakeoutArchive {
  id: string;
  href: string;
}

export interface TakeoutArchiveDetails {
  zipNames: string[];
  partIndexes: number[];
  limitReached: boolean;
}

// zipName is the file that finished downloading, or null when the download was cancelled or failed.
export type TakeoutPartResult = AutomationResult & { zipName: string | null };

export interface TakeoutExportStatus {
  inProgress: boolean;
  readyArchives: TakeoutArchive[];
  readyNonPhotosCount: number;
}

export interface TakeoutExportPage {
  waitOrThrow(): Promise<void>;
  waitForActiveDownload(): Promise<AutomationResult | null>;
  inspectExports(): Promise<TakeoutExportStatus>;
  openArchive(archive: TakeoutArchive): Promise<TakeoutArchiveDetails>;
  downloadPart(archive: TakeoutArchive, partIndex: number | null): Promise<TakeoutPartResult | "limit-reached">;
  createExport(): Promise<void>;
  listCurrentBackupFiles(): string[];
  requireManualAction(message: string): AutomationResult;
  sleep(ms: number): Promise<void>;
}

export interface TakeoutArchiveHistory {
  get(id: string): TakeoutArchiveStatus | null;
  set(id: string, status: TakeoutArchiveStatus): void;
  getCurrent(): CurrentTakeoutExport | null;
  setCurrent(current: CurrentTakeoutExport): void;
}

interface SyncTakeoutExportOptions {
  page: TakeoutExportPage;
  history: TakeoutArchiveHistory;
  hasValidLocalZip: (zipName: string) => boolean;
  log: (level: "info" | "warn", message: string, details?: unknown) => void;
}

const POLL_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 24 * 60 * 60 * 1000;

export function getTakeoutArchiveId(href: string) {
  return href.match(/\/manage\/archive\/([^/?#]+)/)?.[1] ?? null;
}

// Visible text only: Google's hidden page data also names ZIPs that are not offered for download.
export const TAKEOUT_PAGE_TEXT_SCRIPT = "document.body?.innerText || ''";

export function parseTakeoutZipNames(text: string) {
  return [...new Set(text.match(/takeout-\d{8}T\d{6}Z(?:-\d+)*\.zip/g) ?? [])];
}

export const TAKEOUT_DOWNLOAD_LINKS_SCRIPT = `Array.from(document.querySelectorAll('a[href*="takeout/download"]'), (link) => link.getAttribute('href'))`;

// Google numbers the parts of a split export with the "i" parameter of each download link.
export function parseTakeoutPartIndexes(hrefs: string[]) {
  const indexes = hrefs.flatMap((href) => {
    const index = href.match(/[?&]i=(\d+)(?:&|$)/)?.[1];
    return index ? [Number(index)] : [];
  });
  return [...new Set(indexes)].sort((a, b) => a - b);
}

// An empty result is the only proof that an export is completely backed up.
export function listMissingZips(current: CurrentTakeoutExport, hasValidLocalZip: (zipName: string) => boolean) {
  const missing = current.zipNames.filter((zipName) => !hasValidLocalZip(zipName));
  const unnamedCount = Math.max(current.partCount, 1) - current.zipNames.length;
  return unnamedCount > 0 ? [...missing, `${unnamedCount} ZIP file(s) that Google did not name`] : missing;
}

// Cleanup deletes photos, so an unknown export or an older backup never counts as complete.
export function isCurrentExportBackedUp(current: CurrentTakeoutExport | null, currentFolderFiles: string[], hasValidLocalZip: (zipName: string) => boolean) {
  return current !== null &&
    current.zipNames.some((zipName) => currentFolderFiles.includes(zipName)) &&
    listMissingZips(current, hasValidLocalZip).length === 0;
}

export function recordTakeoutArchive(profiles: UserProfile[], profileId: string, archiveId: string, status: TakeoutArchiveStatus): UserProfile[] {
  return profiles.map((profile) => profile.id === profileId
    ? { ...profile, takeoutArchives: { ...profile.takeoutArchives, [archiveId]: status } }
    : profile);
}

export async function syncTakeoutExport({ page, history, hasValidLocalZip, log }: SyncTakeoutExportOptions): Promise<AutomationResult> {
  const reportIncomplete = (missing: string[]) => {
    log("warn", "Takeout backup is incomplete", { missing });
    return page.requireManualAction(`The backup is incomplete, so cleanup stays locked. Missing: ${missing.join(", ")}. Run the Takeout check again to complete it.`);
  };

  const downloadMissingParts = async (archive: TakeoutArchive, { zipNames, partIndexes }: TakeoutArchiveDetails): Promise<AutomationResult | "limit-reached"> => {
    const current = { id: archive.id, zipNames, partCount: partIndexes.length };
    history.setCurrent(current);
    if (zipNames.length === 0) {
      return page.requireManualAction("Google did not show the ZIP names of this export, so PhotoDrain cannot confirm a complete backup. Nothing was downloaded and cleanup stays locked.");
    }

    // Google does not state which link holds which ZIP, so matching sorted names to link order only decides what to try first.
    const sortedNames = [...zipNames].sort();
    const isLikelyPresent = (position: number) => zipNames.length === partIndexes.length && hasValidLocalZip(sortedNames[position]);
    const links = partIndexes.length > 0 ? partIndexes : [null];
    const ordered = [
      ...links.filter((_index, position) => !isLikelyPresent(position)),
      ...links.filter((_index, position) => isLikelyPresent(position))
    ];

    for (const [attempt, index] of ordered.entries()) {
      const stillMissing = listMissingZips(current, hasValidLocalZip);
      if (stillMissing.length === 0) {
        break;
      }
      // Google's password prompt can leave the archive page, so reopen it before each later part.
      if (attempt > 0 && (await page.openArchive(archive)).limitReached) {
        return "limit-reached";
      }
      log("info", "Downloading Takeout ZIP", { id: archive.id, link: index, stillMissing });
      const result = await page.downloadPart(archive, index);
      if (result === "limit-reached" || !result.ok) {
        return result;
      }
      if (!result.zipName) {
        break;
      }
    }

    const missing = listMissingZips(current, hasValidLocalZip);
    if (missing.length > 0) {
      return reportIncomplete(missing);
    }
    history.set(archive.id, "downloaded");
    log("info", "Recorded Takeout export as downloaded", { id: archive.id, zipNames });
    return { ok: true, message: `Downloaded and validated all ${zipNames.length} ZIP file(s) of the Takeout export.` };
  };

  const openUnusedArchive = async (archives: TakeoutArchive[]) => {
    for (const [position, archive] of archives.entries()) {
      const recorded = history.get(archive.id);
      const mustTrack = position === 0 && history.getCurrent()?.id !== archive.id;
      if (recorded && !mustTrack) {
        log("info", "Skipping Takeout export that was already used", { id: archive.id, reason: recorded });
        continue;
      }

      const details = await page.openArchive(archive);
      const { zipNames, partIndexes, limitReached } = details;
      const opened = { id: archive.id, zipNames, partCount: partIndexes.length };
      // Google lists the newest export first. Cleanup must be judged against it even when it is not downloaded.
      if (mustTrack) {
        history.setCurrent(opened);
      }
      if (recorded) {
        log("info", "Skipping Takeout export that was already used", { id: archive.id, reason: recorded });
        continue;
      }
      if (listMissingZips(opened, hasValidLocalZip).length === 0) {
        history.set(archive.id, "downloaded");
        log("info", "Skipping Takeout export because its ZIP files are already in a backup folder", { id: archive.id, zipNames });
        continue;
      }
      if (limitReached) {
        history.set(archive.id, "limit-reached");
        log("warn", "Skipping Takeout export because it reached Google's download limit", { id: archive.id });
        continue;
      }
      return { archive, details };
    }
    return null;
  };

  const started = Date.now();
  let requested = false;
  let sawInProgress = false;

  while (Date.now() - started < TIMEOUT_MS) {
    await page.waitOrThrow();
    const activeDownload = await page.waitForActiveDownload();
    if (activeDownload) {
      const current = history.getCurrent();
      const missing = current ? listMissingZips(current, hasValidLocalZip) : [];
      if (missing.length > 0) {
        return reportIncomplete(missing);
      }
      if (current) {
        history.set(current.id, "downloaded");
      }
      return activeDownload;
    }

    const status = await page.inspectExports();
    if (status.inProgress) {
      sawInProgress = true;
      log("info", "Takeout export still in progress; waiting before next check", { nextCheckSeconds: POLL_INTERVAL_MS / 1000, status });
      await page.sleep(POLL_INTERVAL_MS);
      continue;
    }

    const unused = await openUnusedArchive(status.readyArchives);
    if (unused) {
      const { archive, details } = unused;
      log("info", "Downloading ready Takeout export", { id: archive.id, zipNames: details.zipNames, partIndexes: details.partIndexes });
      const result = await downloadMissingParts(archive, details);
      if (result === "limit-reached") {
        history.set(archive.id, "limit-reached");
        log("warn", "Takeout export reached Google's download limit; looking for another export", { id: archive.id });
        continue;
      }
      return result;
    }

    // An export that vanished may have been cancelled by the user, so do not replace it without asking.
    if (requested || (sawInProgress && status.readyNonPhotosCount === 0)) {
      return page.requireManualAction("Takeout did not show a new ready or in-progress Google Photos export. Use the visible browser to inspect Manage exports.");
    }

    const existingFiles = page.listCurrentBackupFiles();
    if (isCurrentExportBackedUp(history.getCurrent(), existingFiles, hasValidLocalZip)) {
      log("info", "New Takeout export request skipped because the current backup is complete", { existingFiles });
      return { ok: true, message: `Validated ${existingFiles.length} existing Takeout ZIP file(s).` };
    }

    log("info", "No unused Google Photos Takeout export found; creating a new one", status);
    await page.createExport();
    requested = true;
  }

  throw new Error("Timed out waiting for the Takeout export to become ready.");
}
