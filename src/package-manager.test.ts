import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { installPackages, FORWARDED_SIGNALS } from './package-manager';
import { withWorkspace } from './restore';
import { NPM_INSTALL_ARGS } from './constants';
import { useProject } from '../test/helpers/in-process';
import { ORIGINAL_FILES, snapshot, waitFor } from '../test/helpers/project';
import { loadLockfile } from './lockfile';

const context = useProject();
const PACKAGES = [{ name: 'foo', version: '^1.0.0' }];
const listenerCounts = () => FORWARDED_SIGNALS.map(signal => process.listenerCount(signal));
const run = (packages = PACKAGES) =>
  withWorkspace(() => installPackages(packages, { npmOutputToStderr: true }));

beforeEach(() => {
  Object.entries(ORIGINAL_FILES).forEach(([name, content]) => context.project.write(name, content));
});

const expectUntouched = () => expect(context.project.snapshot()).toEqual(ORIGINAL_FILES);

describe('installPackages while npm runs', () => {
  it('shows npm only a minimal package.json and no lock files', async () => {
    await run([
      { name: 'foo', version: '^1.0.0' },
      { name: '@s/bar', version: '' },
    ]);

    const [call] = context.project.npmCalls();
    expect(call.args).toEqual(NPM_INSTALL_ARGS);
    expect(JSON.parse(call.files['package.json'])).toEqual({
      name: 'precious',
      version: '1.0.0',
      private: true,
      piciTemp: true,
      dependencies: { foo: '^1.0.0', '@s/bar': '*' },
    });
    expect(Object.keys(call.files).sort()).toEqual([
      '.pici.lock',
      'npm-shrinkwrap.json.pici.backup',
      'package-lock.json.pici.backup',
      'package.json',
      'package.json.pici.backup',
      'yarn.lock.pici.backup',
    ]);
  });

  it.each([
    ['a requested package', { name: 'foo', version: '3.0.0' }, 'pici-temp', '3.0.0'],
    ['nothing', {}, 'pici-temp', '1.0.0'],
    ['something invalid', { name: 1, version: 2 }, 'pici-temp', '1.0.0'],
  ])('names the stub safely if package.json is named after %s', async (_l, main, name, version) => {
    context.project.write('package.json', main);
    await run();
    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub).toMatchObject({ name, version });
  });

  it('passes overrides on', async () => {
    context.project.write('package.json', { overrides: { foo: '9', deep: '1' } });
    await run();
    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub.overrides).toEqual({ foo: '^1.0.0', deep: '1' });
  });

  it('asks npm to keep the packages already in node_modules', async () => {
    context.project.write('package.json', { name: 'app', overrides: { pinned: '2.0.0' } });
    for (const [name, version] of [
      ['foo', '0.9.0'],
      ['other', '1.0.0'],
      ['pinned', '1.0.0'],
    ]) {
      context.project.write(`node_modules/${name}/package.json`, { name, version });
    }

    await run();

    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub.dependencies).toEqual({ foo: '^1.0.0', other: '1.0.0' });
    expect(context.stdout.join('\n')).toContain('Keeping the 1 other package(s)');
  });

  it('renders the lock with the packages it keeps', async () => {
    context.project.write('node_modules/other/package.json', { name: 'other', version: '1.0.0' });
    const render = vi.fn(() => '{}');
    const lockfile = {
      file: 'package-lock.json',
      path: context.project.resolve('package-lock.json'),
      manager: 'npm' as const,
      pin: () => undefined,
      render,
    };

    await withWorkspace(() => installPackages(PACKAGES, { npmOutputToStderr: true, lockfile }));

    expect(render).toHaveBeenCalledWith(expect.objectContaining({ name: 'precious' }), {
      other: { spec: '1.0.0', lockEntries: { 'node_modules/other': { version: '1.0.0' } } },
    });
    expect(context.project.npmCalls()[0].files['package-lock.json']).toBe('{}');
    expectUntouched();
  });

  it("adds a lock's pins after the user's overrides, and writes no lock for it", async () => {
    const PNPM_LOCK = "lockfileVersion: '9.0'\n";
    context.project.write('pnpm-lock.yaml', PNPM_LOCK);
    context.project.write('package.json', {
      dependencies: { foo: '^1.0.0' },
      pnpm: { overrides: { 'x>deep': '1.0.0' } },
    });
    context.project.write('node_modules/other/package.json', { name: 'other', version: '1.0.0' });
    const overrides = vi.fn(() => ({ 'ms@2.1.3': '2.1.3' }));
    const lockfile = {
      file: 'pnpm-lock.yaml',
      path: 'pnpm-lock.yaml',
      manager: 'pnpm' as const,
      pin: () => undefined,
      overrides,
    };

    await withWorkspace(() => installPackages(PACKAGES, { npmOutputToStderr: true, lockfile }));

    expect(overrides).toHaveBeenCalledWith({ foo: '^1.0.0' }, new Set(['x', 'deep', 'other']));
    const [call] = context.project.npmCalls();
    expect(Object.entries(JSON.parse(call.files['package.json']).overrides)).toEqual([
      ['x', { deep: '1.0.0' }],
      ['ms@2.1.3', '2.1.3'],
    ]);
    expect(call.files['pnpm-lock.yaml']).toBe(PNPM_LOCK);
    expect(context.project.read('pnpm-lock.yaml')).toBe(PNPM_LOCK);
  });

  it.each([
    ['.pnpm', 'pnpm'],
    ['.bun', 'Bun'],
  ])('warns about a node_modules with a %s store', async (dir, manager) => {
    context.project.write(`node_modules/${dir}/x/package.json`, '{}');
    await run();
    expect(context.stderr.join()).toContain(`node_modules was created by ${manager}`);
  });

  it('does not name the stub after an installed package', async () => {
    context.project.write('node_modules/precious/package.json', {
      name: 'precious',
      version: '1.0.0',
    });
    await run();
    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub).toMatchObject({ name: 'pici-temp', dependencies: { precious: '1.0.0' } });
  });

  it("gives npm the options after -- after pici's own", async () => {
    const npmArgs = ['--ignore-scripts', '--omit=optional', '--json'];
    await withWorkspace(() => installPackages(PACKAGES, { npmOutputToStderr: true, npmArgs }));
    expect(context.project.npmCalls()[0].args).toEqual([...NPM_INSTALL_ARGS, ...npmArgs]);
    expect(context.stdout).toContain(
      '[INFO]   : Passing to npm: --ignore-scripts --omit=optional --json'
    );
    expectUntouched();
  });

  it('lets npm write to the terminal by default', async () => {
    await withWorkspace(() => installPackages(PACKAGES));
    expect(context.project.npmCalls()).toHaveLength(1);
    expectUntouched();
  });
});

describe('installPackages restores every file byte for byte', () => {
  it.each(['package.json', 'npm-shrinkwrap.json'])(
    'and never writes through a symlink planted at %s.pici.temp',
    async name => {
      context.project.write('../victim.txt', 'precious');
      fs.symlinkSync('../victim.txt', `${name}.pici.temp`);

      await withWorkspace(() =>
        installPackages(PACKAGES, { npmOutputToStderr: true, lockfile: loadLockfile() })
      );

      expect(fs.readFileSync('../victim.txt', 'utf-8')).toBe('precious');
      expect(JSON.parse(context.project.npmCalls()[0].files[name])).toMatchObject({
        piciTemp: true,
      });
      expectUntouched();
      expect(() => fs.lstatSync(`${name}.pici.temp`)).toThrow();
    }
  );

  it('after success', async () => {
    await run();
    expectUntouched();
  });

  it.each([1, 7, 254])('after npm exits with %i, propagating the code', async status => {
    process.env.FAKE_NPM_EXIT = String(status);
    await expect(run()).rejects.toMatchObject({ code: 'NPM_FAILED', exitCode: status });
    expectUntouched();
  });

  it('after npm fails with options from after --', async () => {
    process.env.FAKE_NPM_EXIT = '3';
    const npmArgs = ['--ignore-scripts', '--registry=http://127.0.0.1:9/'];
    await expect(
      withWorkspace(() => installPackages(PACKAGES, { npmOutputToStderr: true, npmArgs }))
    ).rejects.toMatchObject({ code: 'NPM_FAILED', exitCode: 3 });
    expect(context.project.npmCalls()[0].args).toEqual([...NPM_INSTALL_ARGS, ...npmArgs]);
    expectUntouched();
  });

  it('after npm is killed', async () => {
    process.env.FAKE_NPM_MODE = 'kill-self';
    await expect(run()).rejects.toMatchObject({ code: 'INTERRUPTED', exitCode: 137 });
    expectUntouched();
  });

  it('after npm cannot be started', async () => {
    process.env.PATH = context.project.resolve('no-bin');
    await expect(run()).rejects.toMatchObject({ code: 'NPM_NOT_FOUND', exitCode: 1 });
    expectUntouched();
  });

  it('after something rewrites package.json during the install', async () => {
    process.env.FAKE_NPM_MODE = 'rewrite-package-json';
    await run();
    expectUntouched();
  });

  it.each(FORWARDED_SIGNALS.map(signal => [signal]))('after pici receives %s', async signal => {
    process.env.FAKE_NPM_MODE = 'hang';
    const result = run().catch(err => err);
    await waitFor(() => fs.existsSync(context.project.readyFile));

    process.emit(signal, signal);

    await expect(result).resolves.toMatchObject({ code: 'INTERRUPTED' });
    expectUntouched();
  });

  it('and reports interruption even if npm then exits successfully', async () => {
    process.env.FAKE_NPM_MODE = 'ignore-and-succeed';
    const result = run().catch(err => err);
    await waitFor(() => fs.existsSync(context.project.readyFile));

    process.emit('SIGINT', 'SIGINT');

    await expect(result).resolves.toMatchObject({ code: 'INTERRUPTED', exitCode: 130 });
    expectUntouched();
  });
});

describe('installPackages with a bun.lock', () => {
  const BUN_LOCK =
    '{\n  "lockfileVersion": 1,\n  "workspaces": { "": { "dependencies": { "foo": "^1.0.0" } } },\n' +
    '  "packages": { "foo": ["foo@1.2.0", "", {}, "sha512-abc="] },\n}\n';
  const lockfileRun = () =>
    withWorkspace(workspace =>
      installPackages(PACKAGES, {
        npmOutputToStderr: true,
        workspace,
        lockfile: loadLockfile('bun@1.2.23', workspace),
      })
    );

  beforeEach(() => context.project.write('bun.lock', BUN_LOCK));

  it('shows npm a yarn.lock in place of the one there, and leaves bun.lock alone', async () => {
    await lockfileRun();

    const [call] = context.project.npmCalls();
    expect(call.files['yarn.lock']).toMatch(/^# pici-temp\n# yarn lockfile v1\n/);
    expect(call.files['yarn.lock']).toContain('"foo@^1.0.0":\n  version "1.2.0"\n');
    expect(call.files['yarn.lock.pici.backup']).toBe(ORIGINAL_FILES['yarn.lock']);
    expect(call.files['bun.lock']).toBe(BUN_LOCK);
    expect(context.project.snapshot()).toEqual({ ...ORIGINAL_FILES, 'bun.lock': BUN_LOCK });
  });

  it('leaves no yarn.lock behind where there was none', async () => {
    fs.rmSync(context.project.resolve('yarn.lock'));
    const before = context.project.snapshot();
    await lockfileRun();
    expect(Object.keys(context.project.npmCalls()[0].files)).toContain('yarn.lock');
    expect(context.project.snapshot()).toEqual(before);
  });

  it('leaves no yarn.lock behind when npm fails', async () => {
    fs.rmSync(context.project.resolve('yarn.lock'));
    const before = context.project.snapshot();
    process.env.FAKE_NPM_EXIT = '1';
    await expect(lockfileRun()).rejects.toMatchObject({ code: 'NPM_FAILED' });
    expect(context.project.snapshot()).toEqual(before);
  });
});

describe('installPackages cleanup', () => {
  it.each(['0', '1'])('removes its signal handlers when npm exits %s', async status => {
    const before = listenerCounts();
    process.env.FAKE_NPM_EXIT = status;
    await run().catch(() => {});
    expect(listenerCounts()).toEqual(before);
  });

  it('can run twice in a row, even after a failure', async () => {
    process.env.FAKE_NPM_EXIT = '1';
    await expect(run()).rejects.toThrow();
    await expect(run()).rejects.toThrow();
    expect(context.project.npmCalls()).toHaveLength(2);
    expectUntouched();
  });

  it('names the stranded backup if it cannot restore, and restores the rest', async () => {
    process.env.FAKE_NPM_MODE = 'delete-backup';
    await expect(run()).rejects.toMatchObject({
      code: 'RESTORE_FAILED',
      message: expect.stringContaining('package.json.pici.backup'),
    });
    expect(context.project.read('yarn.lock')).toBe(ORIGINAL_FILES['yarn.lock']);
    expect(context.project.read('package-lock.json')).toBe(ORIGINAL_FILES['package-lock.json']);
  });
});

describe('installPackages preconditions', () => {
  it('does nothing for an empty list', async () => {
    await run([]);
    expect(context.project.npmCalls()).toEqual([]);
    expectUntouched();
  });

  it.each(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'])(
    'refuses to run over a leftover %s backup',
    async name => {
      context.project.write(`${name}.pici.backup`, 'only good copy');
      const before = context.project.snapshot();

      await expect(run()).rejects.toMatchObject({ code: 'RESTORE_REQUIRED' });

      expect(context.project.snapshot()).toEqual(before);
      expect(context.project.npmCalls()).toEqual([]);
    }
  );

  it('refuses to run next to another live pici process', async () => {
    context.project.write('.pici.lock', `${process.pid}`);
    await expect(run()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(context.project.npmCalls()).toEqual([]);
  });

  it('works without any files and leaves none behind', async () => {
    Object.keys(ORIGINAL_FILES).forEach(name => fs.rmSync(name));
    await run();
    expect(context.project.snapshot()).toEqual({});
  });
});

describe('installPackages in a workspace member', () => {
  const MEMBER = 'packages/app';
  const ROOT_FILES: Record<string, string> = {
    'package.json':
      '{"name": "root", "private": true, "workspaces": ["packages/*"],\n' +
      ' "dependencies": {"direct": "^1.0.0"},\n' +
      ' "overrides": {"foo": "9.0.0", "direct": "1.0.0", "deep": "1.0.0"}}',
    'package-lock.json':
      '{"name": "root", "lockfileVersion": 3, "packages": {"": {"name": "root"},\n' +
      ' "packages/app": {"name": "precious", "dependencies": {"foo": "^1.0.0"}}}}\n',
    'yarn.lock': '# yarn lockfile v1\n',
  };
  const files = () => ({
    root: context.project.snapshot(),
    member: snapshot(context.project.resolve(MEMBER)),
    other: snapshot(context.project.resolve('packages/other')),
  });
  const ORIGINAL = { root: ROOT_FILES, member: ORIGINAL_FILES, other: { 'package.json': '{}' } };
  const workspaceRun = () =>
    withWorkspace(workspace =>
      installPackages(PACKAGES, {
        npmOutputToStderr: true,
        workspace,
        lockfile: loadLockfile(undefined, workspace),
      })
    );

  beforeEach(() => {
    Object.keys(ORIGINAL_FILES).forEach(name => fs.rmSync(context.project.resolve(name)));
    Object.entries(ROOT_FILES).forEach(([name, content]) => context.project.write(name, content));
    Object.entries(ORIGINAL_FILES).forEach(([name, content]) =>
      context.project.write(`${MEMBER}/${name}`, content)
    );
    context.project.write('packages/other/package.json', '{}');
    process.env.FAKE_NPM_ROOT = context.project.dir;
    process.chdir(MEMBER);
  });

  it("swaps the member's and the root's files, and restores them", async () => {
    context.project.write(`${MEMBER}/node_modules/kept/package.json`, {
      name: 'kept',
      version: '2.0.0',
    });

    await workspaceRun();

    const [call] = context.project.npmCalls();
    expect(JSON.parse(call.files['package.json'])).toEqual({
      name: 'precious',
      version: '1.0.0',
      private: true,
      piciTemp: true,
      dependencies: { foo: '^1.0.0', kept: '2.0.0' },
    });
    expect(JSON.parse(call.rootFiles!['package.json'])).toEqual({
      name: 'root',
      private: true,
      workspaces: ['packages/*'],
      dependencies: { direct: '^1.0.0' },
      piciTemp: true,
      overrides: { foo: '^1.0.0', direct: '1.0.0', deep: '1.0.0' },
    });
    const lock = JSON.parse(call.rootFiles!['package-lock.json']);
    expect(lock).toMatchObject({ name: 'root', piciTemp: true });
    expect(lock.packages['packages/app'].dependencies).toEqual({ foo: '^1.0.0', kept: '2.0.0' });
    expect(lock.packages['packages/app/node_modules/kept']).toEqual({ version: '2.0.0' });
    expect(Object.keys(call.rootFiles!).sort()).toEqual([
      '.pici.lock',
      'package-lock.json',
      'package-lock.json.pici.backup',
      'package.json',
      'package.json.pici.backup',
      'yarn.lock.pici.backup',
    ]);
    expect(Object.keys(call.files)).toContain('yarn.lock.pici.backup');
    expect(files()).toEqual(ORIGINAL);
    expect(context.stdout.join('\n')).toContain('Installing into the workspace root at ../..');
  });

  it('leaves a member without a name nameless, so that npm links it under its folder', async () => {
    context.project.write(`${MEMBER}/package.json`, { version: '2.0.0' });
    await workspaceRun();
    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub).not.toHaveProperty('name');
    expect(stub.version).toBe('2.0.0');
  });

  it('restores the root after npm rewrites its files', async () => {
    process.env.FAKE_NPM_MODE = 'rewrite-root';
    await workspaceRun();
    expect(files()).toEqual(ORIGINAL);
  });

  it('restores the root after npm fails', async () => {
    process.env.FAKE_NPM_EXIT = '3';
    await expect(workspaceRun()).rejects.toMatchObject({ code: 'NPM_FAILED', exitCode: 3 });
    expect(files()).toEqual(ORIGINAL);
  });

  it('restores the root after pici is interrupted', async () => {
    process.env.FAKE_NPM_MODE = 'hang';
    const result = workspaceRun().catch(err => err);
    await waitFor(() => fs.existsSync(context.project.readyFile));

    process.emit('SIGTERM', 'SIGTERM');

    await expect(result).resolves.toMatchObject({ code: 'INTERRUPTED' });
    expect(files()).toEqual(ORIGINAL);
  });

  it('creates no lock file in a root that has none', async () => {
    fs.rmSync(context.project.resolve('package-lock.json'));
    fs.rmSync(context.project.resolve('yarn.lock'));
    const before = files();

    await withWorkspace(workspace => installPackages(PACKAGES, { workspace }));

    expect(Object.keys(context.project.npmCalls()[0].rootFiles!)).not.toContain(
      'package-lock.json'
    );
    expect(files()).toEqual(before);
  });

  it.each([['package.json'], ['packages/other/package.json']])(
    'refuses to run over a leftover backup of %s',
    async name => {
      context.project.write(`${name}.pici.backup`, 'only good copy');
      const before = files();

      await expect(workspaceRun()).rejects.toMatchObject({ code: 'RESTORE_REQUIRED' });

      expect(files()).toEqual(before);
      expect(context.project.npmCalls()).toEqual([]);
    }
  );

  it('refuses to run while the root is locked', async () => {
    context.project.write('.pici.lock', `${process.pid}`);
    await expect(workspaceRun()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(context.project.npmCalls()).toEqual([]);
  });
});

describe('installPackages with the registry settings of Yarn 2+', () => {
  const TOKEN = 'npm_s3cr3t';
  const YARN_FILES = {
    'package.json': '{"name":"app","packageManager":"yarn@4.5.0"}',
    'yarn.lock': '__metadata:\n  version: 8\n',
    '.yarnrc.yml': 'npmRegistryServer: https://npm.example.com\nnpmAuthToken: ${PICI_TEST_TOKEN}\n',
  };
  const npmConfig = () => context.project.npmCalls()[0].userconfig;
  const leftovers = () =>
    fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('pici-npmrc-'));
  let before: string[];

  beforeEach(() => {
    Object.keys(ORIGINAL_FILES).forEach(name => fs.rmSync(name));
    Object.entries(YARN_FILES).forEach(([name, content]) => context.project.write(name, content));
    process.env.PICI_TEST_TOKEN = TOKEN;
    before = leftovers();
  });

  /** The config is gone, the project as it was, and the token was never printed. */
  const expectCleanedUp = () => {
    const config = npmConfig();
    expect(config).not.toBeNull();
    expect(fs.existsSync(path.dirname(config!.path))).toBe(false);
    expect(leftovers()).toEqual(before);
    expect(context.project.snapshot()).toEqual(YARN_FILES);
    expect([...context.stdout, ...context.stderr].join('\n')).not.toContain(TOKEN);
  };

  it('points npm at a private user config with them, merged with the user one', async () => {
    fs.writeFileSync(path.join(context.project.home, '.npmrc'), 'fund=false\n');
    await run();

    const config = npmConfig()!;
    expect(config.content).toContain('fund=false\n');
    expect(config.content).toContain('"registry"="https://npm.example.com/"');
    expect(config.content).toContain(`"//npm.example.com/:_authToken"="${TOKEN}"`);
    expect(config.spellings).toBe(1);
    expect(config.path.startsWith(context.project.dir)).toBe(false);
    if (process.platform !== 'win32') {
      expect(config.mode).toBe(0o600);
    }
    expect(context.stdout.join('\n')).toContain(
      `Using the registry settings from ${context.project.resolve('.yarnrc.yml')}.`
    );
    expectCleanedUp();
  });

  it('removes the config after npm fails', async () => {
    process.env.FAKE_NPM_EXIT = '1';
    await expect(run()).rejects.toMatchObject({ code: 'NPM_FAILED' });
    expectCleanedUp();
  });

  it('removes the config after npm is killed', async () => {
    process.env.FAKE_NPM_MODE = 'kill-self';
    await expect(run()).rejects.toMatchObject({ code: 'INTERRUPTED' });
    expectCleanedUp();
  });

  it.each(FORWARDED_SIGNALS.map(signal => [signal]))('removes the config on %s', async signal => {
    process.env.FAKE_NPM_MODE = 'hang';
    const result = run().catch(err => err);
    await waitFor(() => fs.existsSync(context.project.readyFile));

    process.emit(signal, signal);

    await expect(result).resolves.toMatchObject({ code: 'INTERRUPTED' });
    expectCleanedUp();
  });

  it('runs npm without them if they cannot be applied', async () => {
    fs.mkdirSync(path.join(context.project.home, '.npmrc'));
    await run();
    expect(npmConfig()).toBeNull();
    expect(context.stderr.join('\n')).toContain('Not using the registry settings from');
    expect(leftovers()).toEqual(before);
  });

  it('leaves npm alone outside of Yarn projects', async () => {
    context.project.write('package.json', '{"name":"app"}');
    fs.rmSync('yarn.lock');
    await run();
    expect(npmConfig()).toBeNull();
  });
});

describe('installPackages in a workspace with workspace: ranges', () => {
  const BOM = String.fromCharCode(0xfeff);
  // Unusual formatting, so that anything but a byte-for-byte restore shows.
  const FILES: Record<string, string> = {
    'package.json':
      '{"name": "root", "private": true, "workspaces": ["packages/*"],\r\n' +
      ' "devDependencies": {"b": "workspace:*", "tool": "^1.0.0"}}',
    'packages/app/package.json':
      '{\n\t"name": "app", "version": "1.0.0",\n\t"dependencies": {"@ws/utils": "workspace:^"}\n}',
    'packages/utils/package.json': `${BOM}{"name": "@ws/utils", "version": "2.0.0",\n  "dependencies": {"b": "workspace:../b"}}`,
    'packages/b/package.json':
      '{"name":"b","version":"1.0.0","peerDependencies":{"@ws/utils":"workspace:~"},' +
      '"optionalDependencies":{"gone":"workspace:*"}}\n',
    'packages/plain/package.json': '{"name": "plain", "dependencies": {"lib": "^1.0.0"}}',
  };
  const DIRS = ['packages/app', 'packages/utils', 'packages/b', 'packages/plain'];
  const files = () =>
    Object.fromEntries(['', ...DIRS].map(dir => [dir, snapshot(context.project.resolve(dir))]));
  let original: ReturnType<typeof files>;
  const watched = (dir: string) =>
    context.project.npmCalls()[0].watched![context.project.resolve(dir)];
  const watchedJson = (dir: string) => JSON.parse(watched(dir)['package.json']);
  const install = (packages = PACKAGES) =>
    withWorkspace(workspace => installPackages(packages, { npmOutputToStderr: true, workspace }));

  beforeEach(() => {
    Object.keys(ORIGINAL_FILES).forEach(name => fs.rmSync(context.project.resolve(name)));
    Object.entries(FILES).forEach(([name, content]) => context.project.write(name, content));
    original = files();
    process.env.FAKE_NPM_ROOT = context.project.dir;
    process.env.FAKE_NPM_WATCH = ['', ...DIRS]
      .map(dir => context.project.resolve(dir))
      .join(path.delimiter);
  });

  describe('run in a member', () => {
    beforeEach(() => process.chdir('packages/app'));

    it("never writes through a symlink planted where another member's file is prepared", async () => {
      const victim = path.join(context.project.dir, '..', 'victim.txt');
      fs.writeFileSync(victim, 'precious');
      fs.symlinkSync(victim, context.project.resolve('packages/utils/package.json.pici.temp'));

      await install([{ name: '@ws/utils', version: '^2.0.0' }]);

      expect(fs.readFileSync(victim, 'utf-8')).toBe('precious');
      expect(watchedJson('packages/utils')).toMatchObject({ piciTemp: true });
      expect(files()).toEqual(original);
    });

    it('shows npm the ranges rewritten as Yarn publishes them, and restores every file', async () => {
      await install([{ name: '@ws/utils', version: '^2.0.0' }]);

      expect(JSON.parse(context.project.npmCalls()[0].rootFiles!['package.json'])).toEqual({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { b: '1.0.0', tool: '^1.0.0' },
        piciTemp: true,
      });
      expect(watchedJson('packages/app')).toMatchObject({
        dependencies: { '@ws/utils': '^2.0.0' },
        piciTemp: true,
      });
      expect(watchedJson('packages/utils')).toEqual({
        name: '@ws/utils',
        version: '2.0.0',
        dependencies: { b: '1.0.0' },
        piciTemp: true,
      });
      expect(watchedJson('packages/b')).toEqual({
        name: 'b',
        version: '1.0.0',
        peerDependencies: { '@ws/utils': '~2.0.0' },
        optionalDependencies: { gone: '*' },
        piciTemp: true,
      });
      for (const dir of ['packages/utils', 'packages/b']) {
        expect(watched(dir)['package.json.pici.backup'], dir).toBe(FILES[`${dir}/package.json`]);
      }
      // A member without workspace: ranges is left as it is.
      expect(watched('packages/plain')).toEqual({
        'package.json': FILES['packages/plain/package.json'],
      });
      expect(files()).toEqual(original);

      const output = context.stdout.join('\n');
      expect(output).toContain(
        'npm sees the workspace: ranges in ../../package.json, ../b/package.json, ../utils/package.json rewritten.'
      );
      expect(context.stderr.join('\n')).toContain(
        "'gone@workspace:*' in ../b/package.json: there is no workspace package named 'gone'"
      );
    });

    it.each([1, 7])('restores every file after npm exits with %i', async status => {
      process.env.FAKE_NPM_EXIT = String(status);
      await expect(install()).rejects.toMatchObject({ code: 'NPM_FAILED', exitCode: status });
      expect(files()).toEqual(original);
    });

    it('restores every file after npm is killed', async () => {
      process.env.FAKE_NPM_MODE = 'kill-self';
      await expect(install()).rejects.toMatchObject({ code: 'INTERRUPTED', exitCode: 137 });
      expect(files()).toEqual(original);
    });

    it('restores every file after npm cannot be started', async () => {
      process.env.PATH = context.project.resolve('no-bin');
      await expect(install()).rejects.toMatchObject({ code: 'NPM_NOT_FOUND' });
      expect(files()).toEqual(original);
    });

    it('restores every file after npm rewrites them', async () => {
      process.env.FAKE_NPM_MODE = 'rewrite-watched';
      process.env.FAKE_NPM_WATCH = ['', 'packages/utils', 'packages/b']
        .map(dir => context.project.resolve(dir))
        .join(path.delimiter);
      await install();
      expect(files()).toEqual(original);
    });

    it.each(FORWARDED_SIGNALS.map(signal => [signal]))(
      'restores every file after pici receives %s',
      async signal => {
        process.env.FAKE_NPM_MODE = 'hang';
        const result = install().catch(err => err);
        await waitFor(() => fs.existsSync(context.project.readyFile));
        expect(context.project.readJson('packages/b/package.json').piciTemp).toBe(true);

        process.emit(signal, signal);

        await expect(result).resolves.toMatchObject({ code: 'INTERRUPTED' });
        expect(files()).toEqual(original);
      }
    );

    it('refuses to run over a leftover backup of a rewritten member', async () => {
      context.project.write('packages/b/package.json.pici.backup', 'only good copy');
      const before = files();
      await expect(install()).rejects.toMatchObject({ code: 'RESTORE_REQUIRED' });
      expect(files()).toEqual(before);
      expect(context.project.npmCalls()).toEqual([]);
    });
  });

  describe('run in the root', () => {
    it('shows npm file: ranges, since its stub is no workspace, and restores every file', async () => {
      await install([{ name: 'b', version: 'file:packages/b' }]);

      const [call] = context.project.npmCalls();
      expect(JSON.parse(call.files['package.json'])).toMatchObject({
        dependencies: { b: 'file:packages/b' },
      });
      expect(watchedJson('packages/app').dependencies).toEqual({ '@ws/utils': 'file:../utils' });
      expect(watchedJson('packages/utils').dependencies).toEqual({ b: 'file:../b' });
      expect(watchedJson('packages/b')).toMatchObject({
        peerDependencies: { '@ws/utils': 'file:../utils' },
        optionalDependencies: { gone: '*' },
      });
      expect(watched('packages/plain')).toEqual({
        'package.json': FILES['packages/plain/package.json'],
      });
      expect(files()).toEqual(original);
    });

    it('restores every file after npm fails', async () => {
      process.env.FAKE_NPM_EXIT = '2';
      await expect(install()).rejects.toMatchObject({ code: 'NPM_FAILED' });
      expect(files()).toEqual(original);
    });

    it('restores every file after pici is interrupted', async () => {
      process.env.FAKE_NPM_MODE = 'hang';
      const result = install().catch(err => err);
      await waitFor(() => fs.existsSync(context.project.readyFile));

      process.emit('SIGINT', 'SIGINT');

      await expect(result).resolves.toMatchObject({ code: 'INTERRUPTED' });
      expect(files()).toEqual(original);
    });
  });

  it('leaves a member it cannot read to npm', async () => {
    context.project.write('packages/plain/package.json', '{ "dependencies": "workspace:*" ');
    original = files();
    process.chdir('packages/app');
    await install();
    expect(watched('packages/plain')).toEqual({
      'package.json': original['packages/plain']['package.json'],
    });
    expect(watchedJson('packages/b').piciTemp).toBe(true);
    expect(files()).toEqual(original);
  });

  it('swaps nothing more without workspace: ranges', async () => {
    context.project.write('packages/b/package.json', { name: 'b', version: '1.0.0' });
    context.project.write('packages/utils/package.json', { name: '@ws/utils' });
    context.project.write('packages/app/package.json', { name: 'app' });
    process.chdir('packages/app');
    await install();
    const [call] = context.project.npmCalls();
    expect(Object.keys(watched('packages/b'))).toEqual(['package.json']);
    expect(JSON.parse(call.rootFiles!['package.json']).devDependencies).toEqual({
      b: '1.0.0',
      tool: '^1.0.0',
    });
    expect(context.stdout.join('\n')).toContain('ranges in ../../package.json rewritten');
  });
});
