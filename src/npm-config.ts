import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RegistrySettings } from './yarnrc';

const USERCONFIG = 'npm_config_userconfig';

/** A user config for npm that exists only while npm runs. */
export interface NpmConfig {
  /** Environment for npm that points it at the temporary user config. */
  env: NodeJS.ProcessEnv;
  file: string;
  /** Deletes the temporary user config. */
  dispose(): void;
}

/** The user config npm would read: the one `NPM_CONFIG_USERCONFIG` names, or `~/.npmrc`. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const key = Object.keys(env).find(name => name.toLowerCase() === USERCONFIG && env[name]);
  const value = key === undefined ? undefined : env[key];
  if (!value) {
    return path.join(os.homedir(), '.npmrc');
  }
  return /^~[/\\]/.test(value) ? path.join(os.homedir(), value.slice(2)) : path.resolve(value);
}

/**
 * The user's own user config with `settings` added after their top-level settings, so that
 * where both set something, `settings` win. Values are JSON-quoted, which npm reads back as
 * they are, even with `#` or `;` in them.
 */
export function renderUserConfig(
  existing: string,
  { settings, sources }: RegistrySettings
): string {
  const lines = settings.map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`);
  const block = [`; Added by pici from ${sources.join(', ')}`, ...lines].join('\n') + '\n';
  // A setting after a [section] header belongs to that section, so the block goes before.
  const section = /^[ \t]*\[/m.exec(existing);
  const at = section ? section.index : existing.length;
  const before = existing.slice(0, at);
  const separator = before === '' || before.endsWith('\n') ? '' : '\n';
  return before + separator + block + existing.slice(at);
}

/**
 * Writes a temporary user config, readable only by the current user and outside the
 * project, holding the user's own one plus `registry`. npm reads it in place of the user
 * config, below the project's `.npmrc` and environment variables, which therefore still win.
 */
export function createNpmConfig(
  registry: RegistrySettings,
  env: NodeJS.ProcessEnv = process.env
): NpmConfig {
  let existing = '';
  try {
    existing = fs.readFileSync(userConfigPath(env), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pici-npmrc-'));
  const dispose = () => fs.rmSync(dir, { recursive: true, force: true });
  const file = path.join(dir, 'npmrc');
  try {
    fs.writeFileSync(file, renderUserConfig(existing, registry), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    dispose();
    throw err;
  }

  const childEnv: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    // Any other spelling would compete with ours, or on Windows replace it.
    if (name.toLowerCase() !== USERCONFIG) {
      childEnv[name] = value;
    }
  }
  childEnv[USERCONFIG] = file;
  return { env: childEnv, file, dispose };
}
