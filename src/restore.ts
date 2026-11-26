import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  LOCK_FILES,
  MAIN_PACKAGE_FILE,
  TEMP_MARKER,
  TEMP_PACKAGE_NAME,
  TEMP_SUFFIX,
  TEMP_YARN_HEADER,
} from './constants';
import { describeBackup, readJsonFile, unstashFile, type FileBackup } from './file-utils';
import { PiciError } from './errors';
import { acquireWorkspaceLock, assertNotLocked } from './workspace-lock';
import { findWorkspace, type Workspace } from './workspace';
import { displayPath } from './lockfile';

export const MANAGED_FILES: readonly string[] = [MAIN_PACKAGE_FILE, ...LOCK_FILES];

/** The files pici may have swapped: the project's and, in a workspace, the root's and members'. */
function managedPaths(workspace: Workspace): string[] {
  return workspace.dirs.flatMap(dir => MANAGED_FILES.map(file => path.join(dir, file)));
}

export function findLeftoverBackups(workspace: Workspace = findWorkspace()): FileBackup[] {
  return managedPaths(workspace)
    .map(describeBackup)
    .filter(backup => fs.existsSync(backup.backupPath));
}

/** Recognises the files pici puts in place while npm runs. */
function isTemporary(filePath: string): boolean {
  try {
    if (path.basename(filePath) === 'yarn.lock') {
      return fs.readFileSync(filePath, 'utf-8').startsWith(TEMP_YARN_HEADER);
    }
    const json = readJsonFile(filePath);
    const isMain = path.basename(filePath) === MAIN_PACKAGE_FILE;
    // pici 4.0.0 and older identified its package.json by name only.
    return json[TEMP_MARKER] === true || (isMain && json.name === TEMP_PACKAGE_NAME);
  } catch {
    return false;
  }
}

/** Temporary files with no original, left by a killed run in a directory that had none. */
function findOrphans(workspace: Workspace): string[] {
  return managedPaths(workspace)
    .map(describeBackup)
    .filter(file => file.exists && !fs.existsSync(file.backupPath))
    .map(file => file.originalPath)
    .filter(isTemporary);
}

function assertNoLeftovers(workspace: Workspace): void {
  const leftovers = [
    ...findLeftoverBackups(workspace).map(b => b.backupPath),
    ...findOrphans(workspace),
  ];
  if (leftovers.length > 0) {
    const paths = leftovers.join(', ');
    throw new PiciError(
      'RESTORE_REQUIRED',
      `A previous run did not clean up (${paths}). Run 'pici restore' first.`
    );
  }
}

/**
 * Runs `action` with exclusive use of the directory (in a workspace, of the root), once the
 * files are known to be the user's own. Reading package.json outside of this could see
 * another run's stub. A read-only action only checks, and leaves no lock file.
 */
export async function withWorkspace<T>(
  action: (workspace: Workspace) => Promise<T>,
  { readOnly = false }: { readOnly?: boolean } = {}
): Promise<T> {
  const workspace = findWorkspace();
  let release: (() => void) | undefined;
  if (readOnly) {
    assertNotLocked(workspace.root);
  } else {
    release = acquireWorkspaceLock(workspace.root);
  }

  try {
    assertNoLeftovers(workspace);
    return await action(workspace);
  } finally {
    release?.();
  }
}

/** A file is safe to replace if it is missing or was written by pici. */
function isConflict(backup: FileBackup): boolean {
  return backup.exists && !isTemporary(backup.originalPath);
}

/**
 * Recovers from a run that was killed before it could clean up (SIGKILL, power loss).
 * All or nothing: if any file changed since then, nothing is touched.
 * Run in a workspace root or member, it covers the root and every member.
 * Returns the restored files, relative to the current directory.
 */
export function restoreBackups({ dryRun = false }: { dryRun?: boolean } = {}): string[] {
  const workspace = findWorkspace();
  const release = dryRun ? undefined : acquireWorkspaceLock(workspace.root);

  try {
    const backups = findLeftoverBackups(workspace);
    const orphans = findOrphans(workspace);
    const conflicts = backups.filter(isConflict);

    if (conflicts.length > 0) {
      const details = conflicts.map(b => `${b.originalPath} (backup: ${b.backupPath})`).join(', ');
      throw new PiciError(
        'RESTORE_CONFLICT',
        `Not overwriting files that pici did not create: ${details}. ` +
          'Compare each file with its backup, then delete the one you do not want.'
      );
    }

    if (!dryRun) {
      for (const backup of backups) {
        unstashFile({ ...backup, exists: true });
      }
      for (const orphan of orphans) {
        fs.rmSync(orphan, { force: true });
      }
      for (const file of managedPaths(workspace)) {
        fs.rmSync(`${file}${TEMP_SUFFIX}`, { force: true });
      }
    }

    return backups.map(backup => displayPath(backup.originalPath));
  } finally {
    release?.();
  }
}
