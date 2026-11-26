import { isPlainObject } from './file-utils';
import { logWarn } from './logger';
import { DEFAULT_FIELDS } from './constants';
import { isUnsupportedRange, normalizeRange } from './version-spec';
import type { Lockfile } from './lockfile';
import type { PackageJson } from './types';

export type Overrides = { [key: string]: string | Overrides };

/** The package an override key such as `name@range` applies to. */
export function keyName(key: string): string {
  const at = key.indexOf('@', 1);
  return at === -1 ? key : key.slice(0, at);
}

function findDirectVersion(main: PackageJson, name: string): string | undefined {
  for (const field of DEFAULT_FIELDS) {
    const deps = main[field];
    if (isPlainObject(deps) && typeof deps[name] === 'string') {
      return deps[name];
    }
  }
  return undefined;
}

/** Copies npm overrides, replacing `$name` references that the stub could not resolve. */
function fromNpm(value: Record<string, unknown>, main: PackageJson): Overrides {
  const result: Overrides = {};

  for (const [key, entry] of Object.entries(value)) {
    if (isPlainObject(entry)) {
      result[key] = fromNpm(entry, main);
    } else if (typeof entry === 'string') {
      const version = entry.startsWith('$') ? findDirectVersion(main, entry.slice(1)) : entry;
      if (version === undefined || isUnsupportedRange(version)) {
        logWarn(`Skipping override '${key}': cannot use '${entry}'.`);
      } else {
        result[key] = normalizeRange(version);
      }
    }
  }

  return result;
}

/** Splits a key such as `@scope/parent/child@npm:^1` into package keys, outermost first. */
function splitResolutionKey(key: string): string[] {
  const names = key.match(/(?:@[^/@]+\/)?[^/@]+(?:@(?:npm:)?[^/]+)?/g) || [];
  return names.filter(name => name !== '**').map(name => name.replace('@npm:', '@'));
}

function insert(target: Overrides, keys: readonly string[], version: string): void {
  const [key, ...rest] = keys;
  const existing = target[key];

  if (rest.length === 0) {
    target[key] = isPlainObject(existing) ? { ...existing, '.': version } : version;
    return;
  }
  const nested: Overrides =
    typeof existing === 'string' ? { '.': existing } : { ...(existing || {}) };
  target[key] = nested;
  insert(nested, rest, version);
}

function fromYarn(resolutions: Record<string, unknown>): Overrides {
  const result: Overrides = {};

  for (const [key, value] of Object.entries(resolutions)) {
    const keys = splitResolutionKey(key);
    if (typeof value !== 'string' || keys.length === 0 || isUnsupportedRange(value)) {
      logWarn(`Skipping resolution '${key}': npm cannot use '${String(value)}'.`);
    } else {
      insert(result, keys, normalizeRange(value));
    }
  }

  return result;
}

/** `pnpm.overrides`, whose `parent>child` keys nest, on top of `resolutions`, as pnpm reads them. */
function fromPnpm(main: PackageJson): Overrides {
  const settings = isPlainObject(main.pnpm) ? main.pnpm : {};
  const nested: Overrides = {};

  for (const [key, value] of Object.entries(
    isPlainObject(settings.overrides) ? settings.overrides : {}
  )) {
    if (typeof value !== 'string' || value === '-') {
      logWarn(`Skipping override '${key}': npm cannot use '${String(value)}'.`);
    } else {
      insert(nested, key.split(/(?<![@\s<>=])>(?![=\s])/), value);
    }
  }

  const resolutions = isPlainObject(main.resolutions) ? fromYarn(main.resolutions) : {};
  return { ...resolutions, ...fromNpm(nested, main) };
}

export function readOverrides(main: PackageJson, manager?: Lockfile['manager']): Overrides {
  if (manager === 'pnpm') {
    return fromPnpm(main);
  }
  const npm = isPlainObject(main.overrides) ? main.overrides : undefined;
  const yarn = isPlainObject(main.resolutions) ? main.resolutions : undefined;
  // Bun, and pici without a lock file, read resolutions only if there are no overrides.
  const useYarn = yarn && (manager === 'yarn' || (manager !== 'npm' && !npm));

  if (useYarn) {
    return fromYarn(yarn);
  }
  return npm && manager !== 'yarn' ? fromNpm(npm, main) : {};
}

/** Every package that an override applies to or below, at any depth. */
export function overriddenNames(overrides: Overrides, names = new Set<string>()): Set<string> {
  for (const [key, value] of Object.entries(overrides)) {
    if (key !== '.') names.add(keyName(key));
    if (isPlainObject(value)) overriddenNames(value, names);
  }
  return names;
}

/**
 * npm rejects an override that differs from a direct dependency (EOVERRIDE), so overrides
 * of the requested packages are set to the version being installed.
 */
export function alignOverrides(
  overrides: Overrides,
  dependencies: Readonly<Record<string, string>>
): Overrides {
  const aligned: Overrides = {};

  for (const [key, value] of Object.entries(overrides)) {
    const version = dependencies[keyName(key)];
    if (version === undefined) {
      aligned[key] = value;
    } else if (typeof value === 'string') {
      aligned[key] = version;
    } else {
      aligned[key] = '.' in value ? { ...value, '.': version } : value;
    }
  }

  return aligned;
}
