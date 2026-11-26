import type { Lockfile } from './lockfile';
import type { Overrides } from './overrides';
import { isRegistryRange } from './version-spec';
import { parseYaml, type YamlMap, type YamlValue } from './pnpm-yaml';

/*
 * pnpm-lock.yaml records the versions that were chosen, but not the ranges they were chosen
 * for, so it cannot be turned into a lock that npm reads. Its versions are passed to npm as
 * overrides keyed by version instead, such as `"ms@2.1.3": "2.1.3"`: npm applies one to a
 * dependency only if its range allows that version, so they pin without forcing anything.
 */

const IMPORTER_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

interface Importer {
  specifier: string;
  version: string;
}

/** Each package from the registry, as `name@version`, with those it depends on. */
type Graph = Map<string, string[]>;

const isMap = (value: YamlValue | undefined): value is YamlMap =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const entries = (value: YamlValue | undefined): Array<[string, YamlValue]> =>
  isMap(value) ? Object.entries(value) : [];
const versionOf = (id: string) => id.slice(id.indexOf('@', 1) + 1);
const nameOf = (id: string) => id.slice(0, id.indexOf('@', 1));

/**
 * Reads a package key or an alias: `name@1.0.0(peer@2.0.0)` in version 9, the same with a
 * leading slash in version 6, and `/name/1.0.0_peer@2.0.0` in version 5.
 */
function parseId(text: string, legacy: boolean): string | undefined {
  const match = legacy
    ? /^\/((?:@[^/]+\/)?[^/]+)\/([^_/]+)(?:_.*)?$/.exec(text)
    : /^\/?((?:@[^/@]+\/)?[^/@]+)@([^(]+)(?:\(.*\))?$/.exec(text);
  return match && VERSION.test(match[2]) ? `${match[1]}@${match[2]}` : undefined;
}

/** The package a dependency on `name` resolved to: a version, an alias, or neither for links. */
function resolveRef(name: string, value: YamlValue, legacy: boolean): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const version = legacy ? value.replace(/_.*$/, '') : value.replace(/\(.*$/, '');
  return VERSION.test(version) ? `${name}@${version}` : parseId(value, legacy);
}

/**
 * The direct dependencies of the project, or of a workspace member at `member`. Version 5
 * keeps specifiers in a separate map; a single-project lock has no importers.
 */
function readImporter(lock: YamlMap, member: string): Map<string, Importer> {
  const importers = lock.importers;
  const root = isMap(importers) ? importers[member || '.'] : member ? undefined : lock;
  const result = new Map<string, Importer>();
  if (!isMap(root)) {
    return result;
  }
  const specifiers = isMap(root.specifiers) ? root.specifiers : {};
  for (const field of IMPORTER_FIELDS) {
    for (const [name, entry] of entries(root[field])) {
      const specifier = isMap(entry) ? entry.specifier : specifiers[name];
      const version = isMap(entry) ? entry.version : entry;
      if (typeof specifier === 'string' && typeof version === 'string') {
        result.set(name, { specifier, version });
      }
    }
  }
  return result;
}

/** Every package with its dependencies. Copies that differ only in their peers are merged. */
function readGraph(lock: YamlMap, legacy: boolean): Graph {
  const graph: Graph = new Map();
  // Version 9 moved the dependencies from `packages` to `snapshots`.
  const section = isMap(lock.snapshots) ? lock.snapshots : lock.packages;

  for (const [key, entry] of entries(section)) {
    const id = parseId(key, legacy);
    if (!id || !isMap(entry)) continue;
    const deps = graph.get(id) || [];
    graph.set(id, deps);
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, value] of entries(entry[field])) {
        const dep = resolveRef(name, value, legacy);
        if (dep && !deps.includes(dep)) deps.push(dep);
      }
    }
  }
  return graph;
}

/** Compares release versions, which have no prerelease part. */
function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map(version => version.replace(/\+.*$/, '').split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/**
 * Overrides for every version in the lock of the requested packages' dependencies, newest
 * first, so that npm takes the newest locked version a range allows. The requested packages
 * are left out, as npm rejects overrides of direct dependencies (EOVERRIDE), and so are
 * prereleases, which npm would apply even where a range excludes them. Names in `skip` are
 * left to the user's overrides or to what is installed already.
 */
function pinDependencies(
  graph: Graph,
  requested: Readonly<Record<string, string>>,
  skip: ReadonlySet<string>
): Overrides {
  const names = new Set(Object.keys(requested));
  // Every locked version of a requested package counts, so that pins survive an explicit one.
  const closure = [...graph.keys()].filter(id => names.has(nameOf(id)));
  const seen = new Set(closure);
  for (const id of closure) {
    for (const dep of graph.get(id) || []) {
      if (!seen.has(dep)) closure.push(dep);
      seen.add(dep);
    }
  }

  const pins = closure
    .filter(id => !skip.has(nameOf(id)) && !names.has(nameOf(id)) && !/-/.test(versionOf(id)))
    .sort((a, b) =>
      nameOf(a) === nameOf(b)
        ? compareVersions(versionOf(b), versionOf(a))
        : nameOf(a) < nameOf(b)
          ? -1
          : 1
    );
  return Object.fromEntries(pins.map(id => [id, versionOf(id)]));
}

export function parsePnpmLock(
  file: string,
  filePath: string,
  content: string,
  member = ''
): Lockfile {
  const lock = parseYaml(content);
  const version = lock.lockfileVersion;
  const major = typeof version === 'string' ? Number.parseInt(version, 10) : NaN;
  if (Number.isNaN(major)) {
    throw new Error('not a pnpm lock file');
  }
  if (major < 5) {
    throw new Error(`lockfileVersion ${version} is not supported`);
  }
  const legacy = major < 6;
  const importer = readImporter(lock, member);
  const graph = readGraph(lock, legacy);

  return {
    file,
    path: filePath,
    manager: 'pnpm',
    pin(name, range) {
      const entry = importer.get(name);
      if (!entry || entry.specifier !== range || !isRegistryRange(range)) {
        return undefined;
      }
      const id = resolveRef(name, entry.version, legacy);
      return id && nameOf(id) === name ? versionOf(id) : undefined;
    },
    overrides: (requested, skip) => pinDependencies(graph, requested, skip),
  };
}
