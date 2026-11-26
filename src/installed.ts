import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainObject } from './file-utils';
import type { Workspace } from './workspace';

/** A package already in node_modules that npm has to keep. */
export interface InstalledPackage {
  /** What to put in the temporary package.json, so npm sees the package as wanted. */
  spec: string;
  /**
   * Its entries in the temporary npm lock, keyed by path from the workspace root (or the
   * project), nested dependencies included, so npm sees it as already resolved and leaves
   * it as it is.
   */
  lockEntries: Record<string, unknown>;
}

export type InstalledPackages = Record<string, InstalledPackage>;

const NODE_MODULES = 'node_modules';
/** What npm writes as `resolved` for a package from a registry: `.../name/-/name-1.2.3.tgz`. */
const REGISTRY_TARBALL = /^https?:\/\/.+\/-\/[^/]+\.tgz$/;

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function list(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

const isPackage = (entry: fs.Dirent) => entry.isDirectory() || entry.isSymbolicLink();

/** The top-level packages, scoped ones as `@scope/name`, links included. */
function topLevelDirs(root: string): string[] {
  const dirs: string[] = [];

  for (const entry of list(root)) {
    if (entry.name.startsWith('.') || !isPackage(entry)) continue;
    if (!entry.name.startsWith('@')) {
      dirs.push(entry.name);
      continue;
    }
    for (const scoped of list(path.join(root, entry.name))) {
      if (isPackage(scoped)) dirs.push(`${entry.name}/${scoped.name}`);
    }
  }

  return dirs;
}

const relativeTo = (from: string, to: string) =>
  path.relative(fs.realpathSync(from), to).split(path.sep).join('/');

/** A link, such as a workspace member: npm recreates it for a `file:` dependency on its target. */
function describeLink(dir: string, key: string, root: string): InstalledPackage | undefined {
  let target: string;
  try {
    target = fs.realpathSync(path.resolve(NODE_MODULES, dir));
    if (!fs.statSync(target).isDirectory()) return undefined;
  } catch {
    return undefined; // broken link
  }
  const relative = relativeTo('.', target);
  if (!relative || relative.split('/').includes(NODE_MODULES)) {
    // The project itself, or a package that another manager keeps inside node_modules, as
    // pnpm does in node_modules/.pnpm: npm cannot link to it, and would install it anyway.
    return undefined;
  }
  return {
    spec: `file:${relative}`,
    // The lock lives in the root, so its paths are relative to that.
    lockEntries: { [key]: { resolved: relativeTo(root, target), link: true } },
  };
}

function describe(
  dir: string,
  recorded: Record<string, unknown>,
  { root, member }: Pick<Workspace, 'root' | 'member'>
): InstalledPackage | undefined {
  const key = `${member ? `${member}/` : ''}${NODE_MODULES}/${dir}`;
  if (fs.lstatSync(path.resolve(NODE_MODULES, dir)).isSymbolicLink()) {
    return describeLink(dir, key, root);
  }

  const manifest = readJson(path.resolve(NODE_MODULES, dir, 'package.json'));
  const { name, version } = manifest || {};
  if (typeof name !== 'string' || typeof version !== 'string' || !version) {
    return undefined;
  }

  // npm's own record says where the package came from; trust it only if it is current.
  const entry = recorded[key];
  const current = isPlainObject(entry) && entry.version === version ? entry : undefined;
  const lockEntries: Record<string, unknown> = { [key]: current || { version } };
  if (current) {
    for (const [nested, value] of Object.entries(recorded)) {
      if (nested.startsWith(`${key}/`)) lockEntries[nested] = value;
    }
  }

  const resolved = current?.resolved;
  if (typeof resolved === 'string' && !REGISTRY_TARBALL.test(resolved)) {
    // git, a local file or a tarball URL. A local path in a workspace is relative to the root.
    const spec =
      member && resolved.startsWith('file:')
        ? `file:${relativeTo('.', path.resolve(root, resolved.slice('file:'.length)))}`
        : resolved;
    return { spec, lockEntries };
  }
  return { spec: name === dir ? version : `npm:${name}@${version}`, lockEntries };
}

/**
 * The packages at the top of the project's node_modules. npm deletes whatever the temporary
 * package.json does not ask for, so pici asks for these as they are. In a workspace member,
 * that is its own node_modules: npm leaves the root's alone when it installs for a member.
 */
export function readInstalledPackages(
  workspace: Pick<Workspace, 'root' | 'member'> = { root: '.', member: '' }
): InstalledPackages {
  // npm records what it installed in the root, with paths relative to it.
  const hidden = readJson(path.resolve(workspace.root, NODE_MODULES, '.package-lock.json'));
  const recorded = isPlainObject(hidden?.packages) ? hidden.packages : {};
  const installed: InstalledPackages = {};

  for (const dir of topLevelDirs(path.resolve(NODE_MODULES))) {
    const found = describe(dir, recorded, workspace);
    if (found) {
      installed[dir] = found;
    }
  }

  return installed;
}
