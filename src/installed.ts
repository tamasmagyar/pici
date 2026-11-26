import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainObject } from './file-utils';

/** A package already in node_modules that npm has to keep. */
export interface InstalledPackage {
  /** What to put in the temporary package.json, so npm sees the package as wanted. */
  spec: string;
  /**
   * Its entries in the temporary npm lock, keyed by path, nested dependencies included, so
   * npm sees it as already resolved and leaves it as it is.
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

/** A link, such as a workspace member: npm recreates it for a `file:` dependency on its target. */
function describeLink(key: string): InstalledPackage | undefined {
  let target: string;
  try {
    target = fs.realpathSync(path.resolve(key));
    if (!fs.statSync(target).isDirectory()) return undefined;
  } catch {
    return undefined; // broken link
  }
  const relative = path.relative(fs.realpathSync('.'), target).split(path.sep).join('/');
  if (!relative) {
    return undefined; // the project itself
  }
  return {
    spec: `file:${relative}`,
    lockEntries: { [key]: { resolved: relative, link: true } },
  };
}

function describe(dir: string, recorded: Record<string, unknown>): InstalledPackage | undefined {
  const key = `${NODE_MODULES}/${dir}`;
  if (fs.lstatSync(path.resolve(key)).isSymbolicLink()) {
    return describeLink(key);
  }

  const manifest = readJson(path.resolve(key, 'package.json'));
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
    return { spec: resolved, lockEntries }; // git, a local folder or a tarball URL
  }
  return { spec: name === dir ? version : `npm:${name}@${version}`, lockEntries };
}

/**
 * The packages at the top of node_modules. npm deletes whatever the temporary package.json
 * does not ask for, so pici asks for these as they are.
 */
export function readInstalledPackages(): InstalledPackages {
  const root = path.resolve(NODE_MODULES);
  const hidden = readJson(path.join(root, '.package-lock.json'));
  const recorded = isPlainObject(hidden?.packages) ? hidden.packages : {};
  const installed: InstalledPackages = {};

  for (const dir of topLevelDirs(root)) {
    const found = describe(dir, recorded);
    if (found) {
      installed[dir] = found;
    }
  }

  return installed;
}
