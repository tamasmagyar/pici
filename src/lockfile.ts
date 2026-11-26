import * as fs from 'node:fs';
import * as path from 'node:path';
import { TEMP_MARKER, TEMP_YARN_HEADER } from './constants';
import { isPlainObject } from './file-utils';
import { logWarn } from './logger';
import { errorMessage } from './errors';
import type { InstalledPackages } from './installed';
import type { Overrides } from './overrides';
import { parsePnpmLock } from './pnpm-lock';
import { isRegistryRange, normalizeRange } from './version-spec';
import type { Workspace } from './workspace';

/** How a path is shown to the user: relative to the current directory. */
export function displayPath(filePath: string): string {
  return path.relative(process.cwd(), filePath).split(path.sep).join('/');
}

export interface Lockfile {
  /** File name, e.g. `yarn.lock`. */
  file: string;
  /** Absolute path; in a workspace member, the lock file of the workspace root. */
  path: string;
  manager: 'npm' | 'yarn' | 'pnpm';
  /** The exact version locked for a dependency declared as `name@range`, if there is one. */
  pin(name: string, range: string): string | undefined;
  /**
   * Contents of the temporary lock, written under the same name, that tells npm which
   * transitive versions to use and that the packages already installed are to stay as they are.
   * In a workspace member, `stub` is the member's temporary package.json.
   */
  render?(stub: Record<string, unknown>, installed?: InstalledPackages): string;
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
const UNSUPPORTED_LOCK_FILES = ['bun.lock', 'bun.lockb'];
const PNPM_LOCK = 'pnpm-lock.yaml';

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

interface YarnEntry {
  descriptors: string[];
  version?: string;
  resolution?: string;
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

/** Splits `@scope/name@range` at the separator. */
function splitDescriptor(descriptor: string): [name: string, range: string] {
  const at = descriptor.indexOf('@', 1);
  return at === -1 ? [descriptor, ''] : [descriptor.slice(0, at), descriptor.slice(at + 1)];
}

/**
 * npm reads a registry.yarnpkg.com URL in a Yarn lock as "this version, from the registry
 * configured for this package", scopes included, so the lock works with any registry. The
 * configured one must not be put here: npm would fetch any other URL as a plain tarball,
 * ignoring the project's `.npmrc` and registries whose tarballs live elsewhere.
 */
function tarballUrl(name: string, version: string): string {
  const base = name.slice(name.indexOf('/') + 1);
  return `https://registry.yarnpkg.com/${name}/-/${base}-${version}.tgz`;
}

/** npm understands Yarn 1 locks natively, so locks of Yarn 2+ are converted to that format. */
function renderAsYarnV1(entries: readonly YarnEntry[]): string {
  const blocks: string[] = [];

  for (const { descriptors, version, resolution } of entries) {
    const resolved = /^((?:@[^/@]+\/)?[^/@]+)@npm:([^:]+)$/.exec(resolution || '');
    if (!resolved || !version) {
      continue; // Workspaces, patches, git and custom registry URLs.
    }
    const keys = descriptors
      .map(splitDescriptor)
      .filter(([, range]) => !/^(?!npm:)[a-z+]+:/.test(range))
      .map(([name, range]) => `"${name}@${normalizeRange(range)}"`);
    if (keys.length > 0) {
      blocks.push(
        `${keys.join(', ')}:\n  version "${version}"\n` +
          `  resolved "${tarballUrl(resolved[1], resolved[2])}"\n`
      );
    }
  }

  return `# yarn lockfile v1\n\n\n${blocks.join('\n')}`;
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

function candidates(packageManager: unknown): string[] {
  const npm = ['npm-shrinkwrap.json', 'package-lock.json'];
  const uses = (manager: string) =>
    typeof packageManager === 'string' && packageManager.startsWith(`${manager}@`);
  if (uses('yarn')) {
    return ['yarn.lock', ...npm, PNPM_LOCK];
  }
  return uses('pnpm') ? [PNPM_LOCK, ...npm, 'yarn.lock'] : [...npm, 'yarn.lock', PNPM_LOCK];
}

function parseLockfile(file: string, filePath: string, content: string, member: string): Lockfile {
  if (file === 'yarn.lock') {
    return parseYarnLock(file, filePath, content);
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

  const unsupported = UNSUPPORTED_LOCK_FILES.find(file => fs.existsSync(path.resolve(root, file)));
  if (unsupported) {
    logWarn(`${unsupported} is not supported; versions come from the ranges in package.json.`);
  }
  return null;
}
