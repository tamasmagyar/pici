import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const FAKE_NPM_DIR = path.join(__dirname, 'fake-npm');

export interface NpmCall {
  args: string[];
  /** Contents of every file in the project directory while npm was running. */
  files: Record<string, string>;
  /** The same for the directory in FAKE_NPM_ROOT, if set. */
  rootFiles?: Record<string, string>;
  /** The same for each directory in FAKE_NPM_WATCH, if set. */
  watched?: Record<string, Record<string, string>>;
  /** The user config npm was pointed at, if any. */
  userconfig: { path: string; spellings: number; content: string; mode: number } | null;
}

/**
 * process.env for a child process of a test: the given variables set, every other spelling of
 * them dropped (on Windows the first in sort order would win), the machine's Yarn and npm user
 * settings left out and `home` as the home directory. The user's config may hold credentials,
 * so it must never reach pici or npm in a test.
 */
export function testEnv(home: string, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const all = { HOME: home, USERPROFILE: home, ...overrides };
  const names = new Set(Object.keys(all).map(name => name.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!names.has(name.toLowerCase()) && !/^(yarn_|npm_config_userconfig$)/i.test(name)) {
      env[name] = value;
    }
  }
  return { ...env, ...all };
}

export function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) {
      files[entry.name] = fs.readFileSync(path.join(dir, entry.name), 'utf-8');
    }
  }
  return files;
}

/** A throwaway directory containing a project, plus a place outside it for test output. */
export function createProject(files: Record<string, unknown> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pici-test-')));
  const dir = path.join(root, 'project');
  const npmLog = path.join(root, 'npm.log');
  const readyFile = path.join(root, 'npm.ready');
  // A home of its own, so that the user's ~/.npmrc and ~/.yarnrc.yml never play a part.
  const home = path.join(root, 'home');
  fs.mkdirSync(dir);
  fs.mkdirSync(home);

  const resolve = (name: string) => path.join(dir, name);
  const write = (name: string, content: unknown) => {
    fs.mkdirSync(path.dirname(resolve(name)), { recursive: true });
    fs.writeFileSync(
      resolve(name),
      typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n'
    );
  };
  Object.entries(files).forEach(([name, content]) => write(name, content));

  return {
    dir,
    home,
    readyFile,
    resolve,
    write,
    read: (name: string) => fs.readFileSync(resolve(name), 'utf-8'),
    readJson: (name: string) => JSON.parse(fs.readFileSync(resolve(name), 'utf-8')),
    exists: (name: string) => fs.existsSync(resolve(name)),
    snapshot: () => snapshot(dir),
    /** Environment that makes `npm` resolve to the fake one. */
    fakeNpmEnv: (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
      testEnv(home, {
        PATH: `${FAKE_NPM_DIR}${path.delimiter}${process.env.PATH}`,
        FAKE_NPM_LOG: npmLog,
        FAKE_NPM_READY: readyFile,
        ...extra,
      }),
    npmCalls: (): NpmCall[] =>
      fs.existsSync(npmLog)
        ? fs
            .readFileSync(npmLog, 'utf-8')
            .trim()
            .split('\n')
            .map(line => JSON.parse(line))
        : [],
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export type Project = ReturnType<typeof createProject>;

/** Files that must survive every run byte for byte, including unusual formatting. */
export const ORIGINAL_FILES: Record<string, string> = {
  'package.json':
    '{\n\t"name": "precious",\n\t"scripts": { "start": "node ." },\n' +
    '\t"dependencies": { "foo": "^1.0.0", "bar": "~2.0.0" },\n' +
    '\t"devDependencies": { "@scope/dev": "3.0.0" }\n}',
  'package-lock.json': '{"lockfileVersion": 3}\r\n',
  'npm-shrinkwrap.json': '{"lockfileVersion": 3, "shrinkwrap": true}\n',
  'yarn.lock': '# yarn lockfile v1\n\nfoo@^1.0.0:\n  version "1.0.0"\n',
};

export async function waitFor(condition: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise(done => setTimeout(done, 20));
  }
}
