import type { AutomationResult, UserProfile } from "./types.js";

export type TakeoutArchiveStatus = "downloaded" | "limit-reached";

export interface TakeoutArchive {
  id: string;
  href: string;
}

export interface TakeoutExportStatus {
  inProgress: boolean;
  readyArchives: TakeoutArchive[];
  readyNonPhotosCount: number;
}

export interface TakeoutExportPage {
  waitOrThrow(): Promise<void>;
  waitForActiveDownload(): Promise<AutomationResult | null>;
  inspectExports(): Promise<TakeoutExportStatus>;
  openArchive(archive: TakeoutArchive): Promise<{ zipNames: string[]; limitReached: boolean }>;
  downloadOpenArchive(archive: TakeoutArchive): Promise<AutomationResult | "limit-reached">;
  createExport(): Promise<void>;
  countCurrentBackupFiles(): number;
  requireManualAction(message: string): AutomationResult;
  sleep(ms: number): Promise<void>;
}

export interface TakeoutArchiveHistory {
  get(id: string): TakeoutArchiveStatus | null;
  set(id: string, status: TakeoutArchiveStatus): void;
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

export function recordTakeoutArchive(profiles: UserProfile[], profileId: string, archiveId: string, status: TakeoutArchiveStatus): UserProfile[] {
  return profiles.map((profile) => profile.id === profileId
    ? { ...profile, takeoutArchives: { ...profile.takeoutArchives, [archiveId]: status } }
    : profile);
}

export async function syncTakeoutExport({ page, history, hasValidLocalZip, log }: SyncTakeoutExportOptions): Promise<AutomationResult> {
  // Without listed ZIP names there is no proof that every part was downloaded.
  const isFullyDownloaded = (zipNames: string[]) => zipNames.length > 0 && zipNames.every(hasValidLocalZip);

  const openUnusedArchive = async (archives: TakeoutArchive[]) => {
    for (const archive of archives) {
      const recorded = history.get(archive.id);
      if (recorded) {
        log("info", "Skipping Takeout export that was already used", { id: archive.id, reason: recorded });
        continue;
      }

      const { zipNames, limitReached } = await page.openArchive(archive);
      if (isFullyDownloaded(zipNames)) {
        history.set(archive.id, "downloaded");
        log("info", "Skipping Takeout export because its ZIP files are already in a backup folder", { id: archive.id, zipNames });
        continue;
      }
      if (limitReached) {
        history.set(archive.id, "limit-reached");
        log("warn", "Skipping Takeout export because it reached Google's download limit", { id: archive.id });
        continue;
      }
      return { archive, zipNames };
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
      const { archive, zipNames } = unused;
      log("info", "Downloading ready Takeout export", { id: archive.id, zipNames });
      const result = await page.downloadOpenArchive(archive);
      if (result === "limit-reached") {
        history.set(archive.id, "limit-reached");
        log("warn", "Takeout export reached Google's download limit; looking for another export", { id: archive.id });
        continue;
      }
      if (isFullyDownloaded(zipNames)) {
        history.set(archive.id, "downloaded");
        log("info", "Recorded Takeout export as downloaded", { id: archive.id });
      } else {
        log("warn", "Takeout export was not recorded as downloaded because not every ZIP could be confirmed", { id: archive.id, zipNames });
      }
      return result;
    }

    // An export that vanished may have been cancelled by the user, so do not replace it without asking.
    if (requested || (sawInProgress && status.readyNonPhotosCount === 0)) {
      return page.requireManualAction("Takeout did not show a new ready or in-progress Google Photos export. Use the visible browser to inspect Manage exports.");
    }

    const existingFileCount = page.countCurrentBackupFiles();
    if (existingFileCount > 0) {
      log("info", "New Takeout export request skipped because ZIP file(s) already exist in the backup folder", { existingFileCount });
      return { ok: true, message: `Validated ${existingFileCount} existing Takeout ZIP file(s).` };
    }

    log("info", "No unused Google Photos Takeout export found; creating a new one", status);
    await page.createExport();
    requested = true;
  }

  throw new Error("Timed out waiting for the Takeout export to become ready.");
}
