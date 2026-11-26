import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_FIELDS, MAIN_PACKAGE_FILE } from './constants';
import { PiciError } from './errors';
import { isPlainObject } from './file-utils';
import { displayPath } from './lockfile';
import { logWarn } from './logger';
import type { Workspace } from './workspace';

/**
 * Yarn 2+ and pnpm declare dependencies between the packages of a workspace with it. npm does
 * not understand it, and refuses to install anything in a workspace where any package uses it.
 */
const WORKSPACE_PROTOCOL = 'workspace:';

/** A package of a workspace: the root or a member. */
export interface WorkspacePackage {
  /** Absolute path. */
  dir: string;
  name?: string;
  version?: string;
}

export interface ResolvedRange {
  /** What npm is to see. */
  range: string;
  /** The package the range refers to, if there is one. */
  target?: WorkspacePackage;
  /** Why `*` was used. */
  problem?: string;
}

export function isWorkspaceRange(range: string): boolean {
  return range.trim().startsWith(WORKSPACE_PROTOCOL);
}

function readManifest(dir: string): Record<string, unknown> | undefined {
  try {
    const content = fs.readFileSync(path.join(dir, MAIN_PACKAGE_FILE), 'utf-8');
    const value: unknown = JSON.parse(content.replace(/^\uFEFF/, ''));
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const nonEmptyString = (value: unknown) =>
  typeof value === 'string' && value !== '' ? value : undefined;

/**
 * The root and the members of a workspace, or none if the project is not part of one with
 * members.
 */
export function readWorkspacePackages(workspace: Pick<Workspace, 'dirs'>): WorkspacePackage[] {
  if (workspace.dirs.length < 2) {
    return [];
  }
  return workspace.dirs.map(dir => {
    const manifest = readManifest(dir) || {};
    return { dir, name: nonEmptyString(manifest.name), version: nonEmptyString(manifest.version) };
  });
}

/** Whatever does not start like a semver range is a path, as in `workspace:packages/utils`. */
const isPath = (selector: string) => selector !== '' && !/^[\d*^~<>=vxX]/.test(selector);

/**
 * Rewrites a `workspace:` range the way Yarn does when it publishes a package: `*` becomes the
 * target's version, `^` and `~` that version with the prefix, a path the version of the
 * package there, and any other range stays as it is. Without a target or its version, the
 * range becomes `*`, and `problem` says why.
 *
 * `from` is the directory of the package.json the range is in. A path is looked up from there,
 * as pnpm does, and else from the root, as Yarn does.
 */
export function resolveWorkspaceRange(
  name: string,
  range: string,
  from: string,
  packages: readonly WorkspacePackage[],
  root: string
): ResolvedRange {
  const selector = range.trim().slice(WORKSPACE_PROTOCOL.length).trim();
  const byPath = isPath(selector);
  const candidates = byPath
    ? [path.resolve(from, selector), path.resolve(root, selector)]
    : undefined;
  const target = candidates
    ? candidates.map(dir => packages.find(pkg => pkg.dir === dir)).find(Boolean)
    : packages.find(pkg => pkg.name === name);

  if (!target) {
    const where = byPath ? `at '${selector}'` : `named '${name}'`;
    return { range: '*', problem: `there is no workspace package ${where}` };
  }
  if (selector !== '' && !byPath && !['*', '^', '~'].includes(selector)) {
    return { range: selector, target };
  }
  if (!target.version) {
    return { range: '*', target, problem: `${displayPath(target.dir)} has no version` };
  }
  const prefix = selector === '^' || selector === '~' ? selector : '';
  return { range: `${prefix}${target.version}`, target };
}

const fileRange = (from: string, to: string) =>
  `file:${path.relative(from, to).split(path.sep).join('/')}`;

/**
 * The manifest with every `workspace:` range in its dependency fields rewritten, or undefined
 * if it has none. Ranges that cannot be resolved become `*`, which is reported.
 *
 * With `asFile`, a range that refers to a package of the workspace becomes a `file:` range
 * instead: npm links a package for that even where it does not see a workspace.
 */
export function rewriteWorkspaceRanges(
  manifest: Record<string, unknown>,
  dir: string,
  packages: readonly WorkspacePackage[],
  { root, asFile = false }: { root: string; asFile?: boolean }
): Record<string, unknown> | undefined {
  let changed = false;
  const copy = { ...manifest };

  for (const field of DEFAULT_FIELDS) {
    const deps = manifest[field];
    if (!isPlainObject(deps)) {
      continue;
    }
    copy[field] = Object.fromEntries(
      Object.entries(deps).map(([name, range]) => {
        if (typeof range !== 'string' || !isWorkspaceRange(range)) {
          return [name, range];
        }
        changed = true;
        const {
          range: rewritten,
          target,
          problem,
        } = resolveWorkspaceRange(name, range, dir, packages, root);
        // npm links the root to nothing, and a package without a version for `*`.
        const linkable = target !== undefined && target.dir !== root;
        const result = asFile && linkable ? fileRange(dir, target.dir) : rewritten;
        const warning = !linkable
          ? `${problem || 'npm cannot link the workspace root'}, so npm may install '${name}@${result}' from the registry`
          : !asFile && problem
            ? `${problem}, so npm gets '${result}'`
            : undefined;
        if (warning) {
          logWarn(
            `'${name}@${range}' in ${displayPath(path.join(dir, MAIN_PACKAGE_FILE))}: ${warning}.`
          );
        }
        return [name, result];
      })
    );
  }

  return changed ? copy : undefined;
}

/**
 * The range npm is to install for a requested package that the project declares with
 * `workspace:`. In a member, npm links a workspace package for a range its version satisfies.
 * In the root, which npm then installs into as into any other project, only a `file:` range
 * makes it link the package rather than fetch one of that name from the registry.
 */
export function resolveRequestedRange(name: string, range: string, workspace: Workspace): string {
  const packages = readWorkspacePackages(workspace);
  const { range: resolved, target } = resolveWorkspaceRange(
    name,
    range,
    workspace.project,
    packages,
    workspace.root
  );
  // npm cannot link the project to itself, nor a member to the root.
  if (!target || target.dir === workspace.project || target.dir === workspace.root) {
    throw new PiciError(
      'UNSUPPORTED_VERSION',
      `'${name}@${range}' does not refer to another package of this workspace. Give it a plain version, e.g. '${name}@1.2.3'.`
    );
  }
  return workspace.member ? resolved : fileRange(workspace.project, target.dir);
}
