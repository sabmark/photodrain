import fs from "node:fs";
import path from "node:path";

const MAX_IDLE_MS = 24 * 60 * 60 * 1000;

export interface BackupRun {
  startedAt: Date;
  lastActiveAt: Date;
}

// A long download can cross midnight, so its run keeps the folder it started with.
export function getBackupDate(run: BackupRun | null, now = new Date()) {
  return run && now.getTime() - run.lastActiveAt.getTime() <= MAX_IDLE_MS ? run.startedAt : now;
}

export function getDatedBackupFolder(rootFolder: string | null | undefined, now = new Date()) {
  return rootFolder ? path.join(rootFolder, now.toISOString().slice(0, 10)) : null;
}

export function ensureBackupFolder(folder: string | null | undefined) {
  if (!folder) {
    return null;
  }
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

export function findInBackupFolders(
  rootFolder: string | null | undefined,
  fallbackFolder: string | null | undefined,
  filename: string,
  isValid: (filePath: string) => boolean
) {
  const folders = fallbackFolder ? [fallbackFolder] : [];
  if (rootFolder && fs.existsSync(rootFolder)) {
    for (const entry of fs.readdirSync(rootFolder, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)) {
        folders.push(path.join(rootFolder, entry.name));
      }
    }
  }
  return folders.some((folder) => {
    const filePath = path.join(folder, filename);
    return fs.existsSync(filePath) && isValid(filePath);
  });
}
