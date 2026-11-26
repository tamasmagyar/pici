import { TEMP_YARN_HEADER } from './constants';
import { isPlainObject } from './file-utils';
import type { Lockfile } from './lockfile';
import { isExactVersion, isRegistryRange } from './version-spec';
import { renderAsYarnV1, splitDescriptor, type YarnEntry } from './yarn-v1';

/*
 * bun.lock (Bun 1.2 and later, or 1.1 with --save-text-lockfile) is JSON with trailing
 * commas. Like a Yarn lock, it records the range each dependency was declared with:
 *
 *   "workspaces": { "": { "dependencies": { "debug": "2.6.9" } }, "packages/a": { ... } },
 *   "packages": {
 *     "debug": ["debug@2.6.9", "", { "dependencies": { "ms": "2.0.0" } }, "sha512-..."],
 *     "debug/ms": ["ms@2.0.0", "", {}, "sha512-..."],
 *   }
 *
 * Keys are where a package is installed, as in node_modules: `debug/ms` is the copy that
 * `debug` gets instead of the hoisted `ms`, and `@me/a/ms` that of the workspace `@me/a`.
 * npm cannot read the file, so it gets the same information as a Yarn 1 lock.
 */

const WORKSPACE_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
/** Peers are left out: npm installs with --legacy-peer-deps. */
const PACKAGE_FIELDS = ['dependencies', 'optionalDependencies'];

/** Parses JSON that may have comments and trailing commas, as Bun allows. */
export function parseJsonc(text: string): unknown {
  let json = '';
  let comma = false;
  let previous = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (char === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end - 1;
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) throw new Error('Unterminated comment');
      i = end + 1;
    } else if (/\s/.test(char)) {
      json += char;
    } else if (char === ',' && !comma && previous !== '[' && previous !== '{') {
      comma = true;
    } else {
      // A comma is kept unless the object or array ends right after it.
      if (comma && char !== '}' && char !== ']') json += ',';
      comma = false;
      let end = i + 1;
      if (char === '"') {
        while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
        end += 1;
      }
      json += text.slice(i, end);
      previous = char;
      i = end - 1;
    }
  }
  return JSON.parse(json + (comma ? ',' : ''));
}

interface BunPackage {
  name: string;
  /** Set for a package from the registry, as opposed to git, a tarball, a path or a workspace. */
  version?: string;
  integrity?: string;
  dependencies: Array<[name: string, range: string]>;
}

/**
 * Reads an entry: `[name@version, registry, info, integrity]` for the registry, and
 * `[name@resolution, info, ...]` or just `[name@workspace:path]` for everything else.
 */
function readPackage(value: unknown): BunPackage | undefined {
  if (!Array.isArray(value) || typeof value[0] !== 'string') {
    return undefined;
  }
  const [name, resolution] = splitDescriptor(value[0]);
  const fromRegistry = isExactVersion(resolution) && typeof value[1] === 'string';
  const info: unknown = value.find(isPlainObject);
  const dependencies = PACKAGE_FIELDS.flatMap(field => {
    const deps = isPlainObject(info) ? info[field] : undefined;
    return isPlainObject(deps) ? rangesOf(deps) : [];
  });
  return {
    name,
    version: fromRegistry ? resolution : undefined,
    integrity: fromRegistry && typeof value[3] === 'string' ? value[3] : undefined,
    dependencies,
  };
}

function rangesOf(deps: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(deps).filter((dep): dep is [string, string] => typeof dep[1] === 'string');
}

/** Splits a key such as `@me/a/ms` into the names it is made of, outermost first. */
function splitKey(key: string): string[] {
  const names: string[] = [];
  for (const part of key.split('/')) {
    const last = names[names.length - 1];
    if (last !== undefined && last.startsWith('@') && !last.includes('/')) {
      names[names.length - 1] = `${last}/${part}`;
    } else {
      names.push(part);
    }
  }
  return names;
}

/** The name a range asks for: the real name for an alias such as `npm:ms@2.1.2`. */
function requestedName(name: string, range: string): string {
  return range.startsWith('npm:') ? splitDescriptor(range.slice(4))[0] : name;
}

export function parseBunLock(
  file: string,
  filePath: string,
  content: string,
  member = ''
): Lockfile {
  const lock = parseJsonc(content.replace(/^\uFEFF/, ''));
  if (!isPlainObject(lock) || typeof lock.lockfileVersion !== 'number') {
    throw new Error('not a Bun lock file');
  }
  const workspaces = isPlainObject(lock.workspaces) ? lock.workspaces : {};
  const packages = new Map<string, BunPackage>();
  for (const [key, value] of Object.entries(isPlainObject(lock.packages) ? lock.packages : {})) {
    const entry = readPackage(value);
    if (entry) packages.set(key, entry);
  }

  /** The package a dependency resolves to from `parent`, found the way Node finds it. */
  const resolve = (parent: readonly string[], name: string, range: string) => {
    for (let depth = parent.length; depth >= 0; depth--) {
      const entry = packages.get([...parent.slice(0, depth), name].join('/'));
      if (entry) {
        return entry.version && entry.name === requestedName(name, range) ? entry : undefined;
      }
    }
    return undefined;
  };
  /** Where the dependencies of a workspace are nested: under its name, or at the top. */
  const locationOf = (workspace: Record<string, unknown>, path: string) =>
    path && typeof workspace.name === 'string' ? [workspace.name] : [];
  const project = isPlainObject(workspaces[member]) ? workspaces[member] : {};

  /** Every `name@range` with the package it resolved to; the first one found wins. */
  function collectEntries(): YarnEntry[] {
    const entries = new Map<BunPackage, YarnEntry>();
    const seen = new Set<string>();
    const add = (parent: readonly string[], [name, range]: [string, string]) => {
      const descriptor = `${name}@${range}`;
      const entry = resolve(parent, name, range);
      if (!entry || seen.has(descriptor)) return;
      seen.add(descriptor);
      const yarnEntry = entries.get(entry) || {
        descriptors: [],
        version: entry.version,
        resolution: `${entry.name}@npm:${entry.version}`,
        integrity: entry.integrity,
      };
      yarnEntry.descriptors.push(descriptor);
      entries.set(entry, yarnEntry);
    };

    for (const [path, workspace] of Object.entries(workspaces)) {
      if (!isPlainObject(workspace)) continue;
      for (const field of WORKSPACE_FIELDS) {
        const deps = workspace[field];
        if (isPlainObject(deps))
          rangesOf(deps).forEach(dep => add(locationOf(workspace, path), dep));
      }
    }
    // Hoisted packages first, so that they win over nested copies.
    const keys = [...packages.keys()].sort((a, b) => splitKey(a).length - splitKey(b).length);
    for (const key of keys) {
      packages.get(key)!.dependencies.forEach(dep => add(splitKey(key), dep));
    }
    return [...entries.values()];
  }

  return {
    file,
    path: filePath,
    manager: 'bun',
    pin(name, range) {
      const isCurrent = WORKSPACE_FIELDS.some(field => {
        const deps = project[field];
        return isPlainObject(deps) && typeof deps[name] === 'string' && deps[name] === range;
      });
      return isCurrent && isRegistryRange(range)
        ? resolve(locationOf(project, member), name, range)?.version
        : undefined;
    },
    render: () => TEMP_YARN_HEADER + renderAsYarnV1(collectEntries()),
    renderAs: 'yarn.lock',
  };
}
