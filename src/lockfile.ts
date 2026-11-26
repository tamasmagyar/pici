import * as fs from 'node:fs';
import * as path from 'node:path';
import { TEMP_MARKER, TEMP_YARN_HEADER } from './constants';
import { isPlainObject } from './file-utils';
import { logWarn } from './logger';
import { errorMessage } from './errors';
import type { InstalledPackages } from './installed';
import type { Overrides } from './overrides';
import { parseBunLock } from './bun-lock';
import { parsePnpmLock } from './pnpm-lock';
import { isRegistryRange, normalizeRange } from './version-spec';
import type { Workspace } from './workspace';
import { renderAsYarnV1, splitDescriptor, type YarnEntry } from './yarn-v1';

/** How a path is shown to the user: relative to the current directory. */
export function displayPath(filePath: string): string {
  return path.relative(process.cwd(), filePath).split(path.sep).join('/');
}

export interface Lockfile {
  /** File name, e.g. `yarn.lock`. */
  file: string;
  /** Absolute path; in a workspace member, the lock file of the workspace root. */
  path: string;
  manager: 'npm' | 'yarn' | 'pnpm' | 'bun';
  /** The exact version locked for a dependency declared as `name@range`, if there is one. */
  pin(name: string, range: string): string | undefined;
  /**
   * Contents of the temporary lock, written under the same name or `renderAs`, that tells npm
   * which transitive versions to use and that the packages already installed are to stay as
   * they are. In a workspace member, `stub` is the member's temporary package.json.
   */
  render?(stub: Record<string, unknown>, installed?: InstalledPackages): string;
  /** The name to write the temporary lock under, if npm cannot read `file`: one of LOCK_FILES. */
  renderAs?: string;
  /**
   * Overrides that pin the dependencies of the packages being installed, for a lock that npm
   * cannot read. Names in `skip` are left to the user's overrides or to what is installed.
   */
  overrides?(requested: Readonly<Record<string, string>>, skip: ReadonlySet<string>): Overrides;
}

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];
const PNPM_LOCK = 'pnpm-lock.yaml';
const BUN_LOCK = 'bun.lock';
/** Bun's binary lock, the default before Bun 1.2. */
const BUN_BINARY_LOCK = 'bun.lockb';

/**
 * Reads an npm lock file. For a workspace member, `member` is its path in the root (the key
 * of its entry in `packages`), and its dependencies are found the way Node resolves them:
 * nested in the member's node_modules, else hoisted to the root's.
 */
function parseNpmLock(file: string, filePath: string, content: string, member: string): Lockfile {
  const lock: unknown = JSON.parse(content.replace(/^\uFEFF/, ''));
  if (!isPlainObject(lock) || typeof lock.lockfileVersion !== 'number') {
    throw new Error('not an npm lock file');
  }
  const packages = isPlainObject(lock.packages) ? lock.packages : {};
  const project = isPlainObject(packages[member]) ? packages[member] : {};
  const locations = (name: string) =>
    member ? [`${member}/node_modules/${name}`, `node_modules/${name}`] : [`node_modules/${name}`];

  return {
    file,
    path: filePath,
    manager: 'npm',
    pin(name, range) {
      const isCurrent = DEPENDENCY_FIELDS.some(field => {
        const deps = project[field];
        return isPlainObject(deps) && typeof deps[name] === 'string' && deps[name] === range;
      });
      const entry = locations(name)
        .map(key => packages[key])
        .find(isPlainObject);
      if (!isCurrent || !entry || entry.link || !isRegistryRange(range)) {
        return undefined;
      }
      return typeof entry.version === 'string' ? entry.version : undefined;
    },
    render(stub, installed = {}) {
      const { [TEMP_MARKER]: _marker, private: _private, ...temporaryRoot } = stub;
      // The root of a workspace stays as it is; only the member's entry is replaced.
      const copy: Record<string, unknown> = member
        ? { ...lock }
        : { ...lock, name: stub.name, version: stub.version };
      if (isPlainObject(lock.packages)) {
        // Installed packages are described as they are now, not as the lock says.
        const replaced = Object.values(installed).map(
          ({ lockEntries }) => Object.keys(lockEntries)[0]
        );
        const kept = Object.entries(packages).filter(
          ([key]) => !replaced.some(prefix => key === prefix || key.startsWith(`${prefix}/`))
        );
        copy.packages = {
          ...Object.fromEntries(kept),
          ...Object.assign({}, ...Object.values(installed).map(({ lockEntries }) => lockEntries)),
          [member]: member ? { ...withoutDependencies(project), ...temporaryRoot } : temporaryRoot,
        };
      }
      copy[TEMP_MARKER] = true;
      return JSON.stringify(copy, null, 2) + '\n';
    },
  };
}

function withoutDependencies(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(entry).filter(([key]) => !DEPENDENCY_FIELDS.includes(key))
  );
}

const unquote = (text: string) => text.replace(/^"|"$/g, '');

/** Reads the part that the Yarn 1 format and the YAML of Yarn 2+ have in common. */
function parseYarnEntries(content: string): YarnEntry[] {
  const entries: YarnEntry[] = [];
  let current: YarnEntry | undefined;

  for (const line of content.split(/\r?\n/)) {
    // Yarn 2+ writes very long keys as `? "key"` with the colon on the next line.
    const header = /^(?:\? (.+)|([^\s#:?].*):)$/.exec(line);
    if (header) {
      const keys = (header[1] || header[2]).split(',').map(key => key.trim().replace(/"/g, ''));
      current = { descriptors: keys };
      entries.push(current);
      continue;
    }
    const field = /^ {2}(version|resolution):? (.+)$/.exec(line);
    if (field && current) {
      current[field[1] as 'version' | 'resolution'] = unquote(field[2]);
    }
  }

  return entries;
}

function parseYarnLock(file: string, filePath: string, content: string): Lockfile {
  const isModern = /^__metadata:/m.test(content);
  if (!isModern && !/^# yarn lockfile v1/m.test(content)) {
    throw new Error('not a Yarn lock file');
  }

  const entries = parseYarnEntries(content);
  const versions = new Map<string, string>();
  for (const { descriptors, version } of entries) {
    for (const [name, range] of descriptors.map(splitDescriptor)) {
      if (version) {
        versions.set(`${name}@${normalizeRange(range)}`, version);
      }
    }
  }

  return {
    file,
    path: filePath,
    manager: 'yarn',
    pin: (name, range) =>
      isRegistryRange(range) ? versions.get(`${name}@${normalizeRange(range)}`) : undefined,
    render: () => TEMP_YARN_HEADER + (isModern ? renderAsYarnV1(entries) : content),
  };
}

/** The lock file of each package manager that `packageManager` can name. */
const MANAGER_LOCKS: ReadonlyArray<[manager: string, file: string]> = [
  ['yarn', 'yarn.lock'],
  ['pnpm', PNPM_LOCK],
  ['bun', BUN_LOCK],
];

/** The lock files to look for: npm's order, after the one that `packageManager` names. */
function candidates(packageManager: unknown): string[] {
  const all = ['npm-shrinkwrap.json', 'package-lock.json', 'yarn.lock', PNPM_LOCK, BUN_LOCK];
  const preferred = MANAGER_LOCKS.find(
    ([manager]) => typeof packageManager === 'string' && packageManager.startsWith(`${manager}@`)
  )?.[1];
  return preferred ? [preferred, ...all.filter(file => file !== preferred)] : all;
}

function parseLockfile(file: string, filePath: string, content: string, member: string): Lockfile {
  if (file === 'yarn.lock') {
    return parseYarnLock(file, filePath, content);
  }
  if (file === BUN_LOCK) {
    return parseBunLock(file, filePath, content, member);
  }
  return file === PNPM_LOCK
    ? parsePnpmLock(file, filePath, content, member)
    : parseNpmLock(file, filePath, content, member);
}

/**
 * Finds the lock file to take versions from: in a workspace member, the one at the root.
 * One that cannot be used is reported and ignored, because pici can still install from the
 * ranges in package.json.
 */
export function loadLockfile(
  packageManager?: unknown,
  { root = '.', member = '' }: Partial<Pick<Workspace, 'root' | 'member'>> = {}
): Lockfile | null {
  for (const file of candidates(packageManager)) {
    const filePath = path.resolve(root, file);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      return parseLockfile(file, filePath, content, member);
    } catch (err) {
      logWarn(`Ignoring ${displayPath(filePath)}: ${errorMessage(err)}`);
    }
  }

  if (fs.existsSync(path.resolve(root, BUN_BINARY_LOCK))) {
    logWarn(`${BUN_BINARY_LOCK} is not supported; versions come from the ranges in package.json.`);
  }
  return null;
}
