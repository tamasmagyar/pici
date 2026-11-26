import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseYaml, type YamlMap } from './yaml';
import { logWarn } from './logger';
import { errorMessage } from './errors';

/** npm settings as `[key, value]`, in the order they are to be written. */
export type NpmSettings = Array<[key: string, value: string]>;

export interface RegistrySettings {
  /** Where the settings come from, for messages. Never the values, which may be secret. */
  sources: string[];
  settings: NpmSettings;
}

type Env = NodeJS.ProcessEnv;

/** Yarn's default registry, and npm's, which serve the same packages. */
const YARN_REGISTRY = 'https://registry.yarnpkg.com';
const DEFAULT_REGISTRIES = [YARN_REGISTRY, 'https://registry.npmjs.org'];

/** Top-level `.yarnrc.yml` settings that can also come from `YARN_*` environment variables. */
const SCALAR_SETTINGS = [
  'npmRegistryServer',
  'npmAuthToken',
  'npmAuthIdent',
  'httpProxy',
  'httpsProxy',
  'caFilePath',
  'enableStrictSsl',
];
const RELEVANT_SETTINGS = [...SCALAR_SETTINGS, 'npmScopes', 'npmRegistries'];

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
  } catch {
    return undefined;
  }
}

/** `dir` and every directory above it, closest first. */
function ancestors(dir: string): string[] {
  const dirs = [path.resolve(dir)];
  while (path.dirname(dirs[dirs.length - 1]) !== dirs[dirs.length - 1]) {
    dirs.push(path.dirname(dirs[dirs.length - 1]));
  }
  return dirs;
}

/** Environment variable names are case-insensitive on Windows, and Yarn ignores case anyway. */
function envValue(env: Env, name: string): string | undefined {
  const found = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  return found === undefined ? undefined : env[found];
}

function readPackageManager(dir: string): unknown {
  const manifest = readText(path.join(dir, 'package.json'));
  try {
    return manifest === undefined ? undefined : JSON.parse(manifest).packageManager;
  } catch {
    return undefined;
  }
}

/**
 * The major version of the Yarn that manages the project `cwd` is in, if it is a Yarn
 * project: the nearest `packageManager` field or lock file decides, so workspace members
 * count too.
 */
export function detectYarn(cwd: string): number | undefined {
  for (const dir of ancestors(cwd)) {
    const packageManager = readPackageManager(dir);
    if (typeof packageManager === 'string') {
      const yarn = /^yarn@(\d+)/.exec(packageManager);
      return yarn ? Number(yarn[1]) : undefined;
    }
    const lock = readText(path.join(dir, 'yarn.lock'));
    if (lock !== undefined) {
      return /^__metadata:/m.test(lock) ? 2 : 1;
    }
    if (['package-lock.json', 'npm-shrinkwrap.json'].some(file => isFile(path.join(dir, file)))) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Replaces `${NAME}`, `${NAME:-default}` (also used when NAME is empty) and `${NAME-default}`,
 * nested and with backslash escapes, as Yarn does in `.yarnrc.yml`. Throws for an unset
 * variable without a default. Messages name the variable, never a value.
 */
export function replaceEnvVariables(input: string, env: Env): string {
  const pattern = /\\([\\$}])|\$\{([a-zA-Z]\w*)(:-|-|(?=\}))|(\$\{)|\}/g;
  let output = '';
  let current = 0;
  let depth = 0;

  /** Skips the default of a variable that is set, returning where it ends. */
  const skipDefault = (): number => {
    const limit = depth;
    for (let match = pattern.exec(input); match; match = pattern.exec(input)) {
      if (match[2]) {
        depth++;
      } else if (match[0] === '}' && --depth < limit) {
        return match.index + 1;
      }
    }
    return input.length;
  };

  for (let match = pattern.exec(input); match; match = pattern.exec(input)) {
    const [text, escaped, variable, operator, unknown] = match;
    output += input.slice(current, match.index);
    current = match.index + text.length;
    if (escaped) {
      output += escaped;
    } else if (variable) {
      const value = env[variable];
      depth++;
      if (value !== undefined && (value !== '' || operator !== ':-')) {
        output += value;
        current = skipDefault();
        if (current === input.length) {
          break; // An exhausted pattern would start over.
        }
      } else if (operator === '') {
        throw new Error(`environment variable ${variable} is not set`);
      }
    } else if (unknown) {
      throw new Error('invalid ${...} syntax');
    } else if (depth === 0) {
      output += text;
    } else {
      depth--;
    }
  }
  return output + input.slice(current);
}

function mergeSettings(base: YamlMap, override: YamlMap): YamlMap {
  const merged: YamlMap = Object.assign(Object.create(null), base);
  for (const [key, value] of Object.entries(override)) {
    const previous = merged[key];
    merged[key] =
      typeof previous === 'object' && typeof value === 'object'
        ? mergeSettings(previous, value)
        : value;
  }
  return merged;
}

function readYamlFile(file: string): YamlMap {
  const { data, problems } = parseYaml(fs.readFileSync(file, 'utf-8'));
  for (const { line, path: keys, reason } of problems) {
    // Lists and the like are fine in settings pici does not use.
    if (keys.length === 0 || RELEVANT_SETTINGS.includes(keys[0])) {
      logWarn(`Ignoring line ${line} of ${file}: ${reason}.`);
    }
  }
  return data;
}

/** `YARN_NPM_REGISTRY_SERVER` and the like, which win over every rc file. */
function environmentSettings(env: Env): YamlMap {
  const settings: YamlMap = Object.create(null);
  for (const [key, value] of Object.entries(env)) {
    const name = key
      .toLowerCase()
      .replace(/^yarn_/, '')
      .replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase());
    if (/^yarn_/i.test(key) && value !== undefined && SCALAR_SETTINGS.includes(name)) {
      settings[name] = value;
    }
  }
  return settings;
}

const withSlash = (registry: string) => `${registry}/`;

/** npm's key for the settings of a registry: `//host[:port]/path/`. */
function nerfDart(registry: string): string {
  const url = new URL(withSlash(registry.startsWith('//') ? `https:${registry}` : registry));
  return `//${url.host}${url.pathname}`;
}

/** `//host/path` is allowed where Yarn also allows it, as a key of `npmRegistries`. */
function isHttpUrl(value: string, withoutProtocol = false): boolean {
  try {
    const url = withoutProtocol && value.startsWith('//') ? `https:${value}` : value;
    return /^https?:$/.test(new URL(url).protocol);
  } catch {
    return false;
  }
}

interface Credentials {
  token?: string;
  ident?: string;
}

/** Turns merged Yarn 2+ settings into npm settings. */
export function translateYarnSettings(settings: YamlMap, env: Env = process.env): NpmSettings {
  const npm: NpmSettings = [];
  const ignore = (label: string, reason: string) => logWarn(`Ignoring ${label}: ${reason}.`);

  const read = (map: YamlMap, key: string, label: string): string | undefined => {
    const value = map[key];
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== 'string') {
      ignore(label, 'expected a single value');
      return undefined;
    }
    try {
      return replaceEnvVariables(value, env) || undefined;
    } catch (err) {
      ignore(label, errorMessage(err));
      return undefined;
    }
  };
  const readMap = (map: YamlMap, key: string): YamlMap => {
    const value = map[key];
    if (typeof value === 'string') {
      ignore(key, 'expected a mapping');
    }
    return typeof value === 'object' ? value : {};
  };
  /** Without the trailing slash, as Yarn compares them. */
  const readRegistry = (map: YamlMap, key: string, label: string): string | undefined => {
    const value = read(map, key, label);
    if (value !== undefined && !isHttpUrl(value)) {
      ignore(label, 'not an http or https URL');
      return undefined;
    }
    return value?.replace(/\/$/, '');
  };
  const readCredentials = (map: YamlMap, prefix: string): Credentials | undefined => {
    const token = read(map, 'npmAuthToken', `${prefix}npmAuthToken`);
    const ident = read(map, 'npmAuthIdent', `${prefix}npmAuthIdent`);
    return token || ident ? { token, ident } : undefined;
  };

  const main = readRegistry(settings, 'npmRegistryServer', 'npmRegistryServer');
  if (main) {
    npm.push(['registry', withSlash(main)]);
  }
  const fallback = readCredentials(settings, '');

  const registries = new Map<string, Credentials | undefined>();
  for (const [key, entry] of Object.entries(readMap(settings, 'npmRegistries'))) {
    const label = `npmRegistries["${key}"]`;
    if (typeof entry !== 'object') {
      ignore(label, 'expected a mapping');
    } else if (!isHttpUrl(key, true)) {
      ignore(label, 'not an http or https URL');
    } else {
      registries.set(key.replace(/\/$/, ''), readCredentials(entry, `${label}.`));
    }
  }
  /** As Yarn picks them: the entry for the registry in npmRegistries, else the top level. */
  const credentialsOf = (registry = YARN_REGISTRY): Credentials | undefined => {
    for (const key of [registry, registry.replace(/^[a-z]+:/, '')]) {
      if (registries.has(key)) return registries.get(key);
    }
    return fallback;
  };

  // npm keys credentials by registry; for a scope, by the registry the scope uses.
  const auth = new Map<string, Credentials>();
  const authorize = (registry: string | undefined, credentials: Credentials | undefined) => {
    for (const each of registry ? [registry] : DEFAULT_REGISTRIES) {
      if (credentials) auth.set(nerfDart(each), credentials);
    }
  };
  for (const [registry, credentials] of registries) {
    authorize(registry, credentials);
  }
  authorize(main, credentialsOf(main));

  for (const [name, scope] of Object.entries(readMap(settings, 'npmScopes'))) {
    const prefix = `npmScopes.${name}.`;
    if (typeof scope !== 'object') {
      ignore(`npmScopes.${name}`, 'expected a mapping');
      continue;
    }
    const own = readRegistry(scope, 'npmRegistryServer', `${prefix}npmRegistryServer`);
    if (own) {
      npm.push([`@${name.replace(/^@/, '')}:registry`, withSlash(own)]);
    }
    const registry = own || main;
    authorize(registry, readCredentials(scope, prefix) || credentialsOf(registry));
  }

  for (const [dart, { token, ident }] of auth) {
    if (token) {
      npm.push([`${dart}:_authToken`, token]);
    }
    if (ident) {
      // npm wants `user:password` in base64, which Yarn also accepts as is.
      const encoded = ident.includes(':') ? Buffer.from(ident).toString('base64') : ident;
      npm.push([`${dart}:_auth`, encoded]);
    }
  }

  const proxy = read(settings, 'httpProxy', 'httpProxy');
  const httpsProxy = read(settings, 'httpsProxy', 'httpsProxy');
  const caFile = read(settings, 'caFilePath', 'caFilePath');
  const strictSsl = read(settings, 'enableStrictSsl', 'enableStrictSsl');
  if (proxy) npm.push(['proxy', proxy]);
  if (httpsProxy) npm.push(['https-proxy', httpsProxy]);
  if (caFile) npm.push(['cafile', path.resolve(caFile)]);
  if (strictSsl && /^(true|false|1|0)$/.test(strictSsl)) {
    npm.push(['strict-ssl', String(strictSsl === 'true' || strictSsl === '1')]);
  } else if (strictSsl) {
    ignore('enableStrictSsl', 'expected true or false');
  }

  return npm;
}

/**
 * Yarn 2+ reads `.yarnrc.yml` (or `YARN_RC_FILENAME`) from the project directory and every
 * directory above it, the closest winning, plus `~/.yarnrc.yml` below all of them, and lets
 * `YARN_*` environment variables win over every file.
 */
function readModernYarn(cwd: string, env: Env): RegistrySettings {
  const filename = envValue(env, 'YARN_RC_FILENAME') || '.yarnrc.yml';
  const files = ancestors(cwd)
    .map(dir => path.join(dir, filename))
    .filter(isFile)
    .reverse();
  const home = path.join(os.homedir(), '.yarnrc.yml');
  if (isFile(home) && !files.includes(home)) {
    files.unshift(home);
  }

  const fromEnv = environmentSettings(env);
  const merged = [...files.map(readYamlFile), fromEnv].reduce(mergeSettings, {});
  const sources = Object.keys(fromEnv).length > 0 ? [...files, 'YARN_* variables'] : files;
  return { sources, settings: translateYarnSettings(merged, env) };
}

/** The registries in a Yarn 1 `.yarnrc`: `registry "url"` and `"@scope:registry" "url"`. */
export function parseYarnrc(content: string): NpmSettings {
  const settings: NpmSettings = [];
  const unquote = (text: string) => (text.startsWith('"') ? JSON.parse(text) : text);

  for (const line of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const entry = /^\s*("(?:[^"\\]|\\.)*"|[^\s"#]+)\s+("(?:[^"\\]|\\.)*"|[^\s"]+)\s*$/.exec(line);
    try {
      const key: unknown = entry && unquote(entry[1]);
      const value: unknown = entry && unquote(entry[2]);
      if (
        typeof key === 'string' &&
        typeof value === 'string' &&
        /^(@[^:\s]+:)?registry$/.test(key) &&
        isHttpUrl(value)
      ) {
        settings.push([key, withSlash(value.replace(/\/$/, ''))]);
      }
    } catch {
      // Not a setting pici uses.
    }
  }
  return settings;
}

/**
 * Yarn 1 reads `.yarnrc` from the project directory, then `~/.yarnrc`, then the
 * directories above the project, the first one to set something winning.
 */
function readClassicYarn(cwd: string): RegistrySettings {
  const [project, ...parents] = ancestors(cwd).map(dir => path.join(dir, '.yarnrc'));
  const files = [project, path.join(os.homedir(), '.yarnrc'), ...parents].filter(
    (file, index, all) => all.indexOf(file) === index && isFile(file)
  );
  const settings = new Map<string, string>();
  const sources: string[] = [];

  for (const file of files) {
    const found = parseYarnrc(fs.readFileSync(file, 'utf-8')).filter(([key]) => !settings.has(key));
    found.forEach(([key, value]) => settings.set(key, value));
    if (found.length > 0) sources.push(file);
  }
  return { sources, settings: [...settings] };
}

/**
 * The registry settings of the Yarn project around `cwd`, translated for npm, or undefined
 * if it is no Yarn project or sets nothing npm would not already read from `.npmrc`.
 * Problems are reported, never thrown.
 */
export function readRegistrySettings(
  cwd: string = process.cwd(),
  env: Env = process.env
): RegistrySettings | undefined {
  try {
    const major = detectYarn(cwd);
    if (major === undefined) {
      return undefined;
    }
    const result = major >= 2 ? readModernYarn(cwd, env) : readClassicYarn(cwd);
    return result.settings.length > 0 ? result : undefined;
  } catch (err) {
    logWarn(`Ignoring the Yarn registry settings: ${errorMessage(err)}`);
    return undefined;
  }
}
