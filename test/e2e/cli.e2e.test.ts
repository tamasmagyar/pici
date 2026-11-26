// Black-box tests of the built CLI in a separate process, with the fake npm.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createProject, snapshot, waitFor, ORIGINAL_FILES, type Project } from '../helpers/project';

const CLI = path.resolve(__dirname, '../../dist/index.js');
const { version: ownVersion } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf-8')
);
let project: Project;
const running: ChildProcess[] = [];

beforeEach(() => {
  project = createProject(ORIGINAL_FILES);
});

afterEach(() => {
  for (const child of running.splice(0)) {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // The whole process group has already exited.
    }
  }
  project.cleanup();
});

function pici(args: string[], env: Record<string, string> = {}, cwd = project.dir) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: project.fakeNpmEnv(env),
    encoding: 'utf-8',
  });
}

/** Starts pici in its own process group and waits until npm is running. */
async function startHanging(mode = 'hang', cwd = project.dir) {
  const child = spawn(process.execPath, [CLI, 'install', 'foo'], {
    cwd,
    env: project.fakeNpmEnv({ FAKE_NPM_MODE: mode }),
    detached: true,
    stdio: 'ignore',
  });
  running.push(child);
  const exited = new Promise<{ status: number | null; signal: string | null }>(done =>
    child.on('exit', (status, signal) => done({ status, signal }))
  );
  await waitFor(() => fs.existsSync(project.readyFile));
  return { child, exited };
}

describe('exit codes and streams', () => {
  it('succeeds and restores the project', () => {
    const result = pici(['install', 'foo', '@scope/dev']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('fake-npm output');
    expect(result.stdout).toContain('[SUCCESS]: Installed 2 package(s).');
    expect(project.snapshot()).toEqual(ORIGINAL_FILES);
  });

  it("exits with npm's code and restores the project", () => {
    const result = pici(['install', 'foo'], { FAKE_NPM_EXIT: '7' });
    expect(result.status).toBe(7);
    expect(result.stderr).toContain('Package installation failed with exit code 7');
    expect(project.snapshot()).toEqual(ORIGINAL_FILES);
  });

  it.each([
    [['--version'], 0],
    [['help'], 0],
    [['nonsense'], 2],
    [['add'], 2],
    [['install', 'nope'], 1],
  ])('exits correctly for %j', (args, status) => {
    expect(pici(args).status).toBe(status);
    expect(project.snapshot()).toEqual(ORIGINAL_FILES);
  });

  it.each([
    ['0', 0, true],
    ['3', 3, false],
  ])('keeps stdout pure JSON when npm exits %s', (npmExit, status, ok) => {
    const result = pici(['install', 'foo', '--json'], { FAKE_NPM_EXIT: npmExit });
    expect(result.status).toBe(status);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok, command: 'install' });
    expect(result.stderr).toContain('fake-npm output');
  });

  it('gives npm a --json after --, keeping stdout pure JSON from pici', () => {
    const result = pici(['install', 'foo', '--json', '--', '--json', '--ignore-scripts']);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      npmArgs: ['--json', '--ignore-scripts'],
    });
    expect(result.stderr).toContain('fake-npm output');
    expect(project.npmCalls()[0].args.slice(-2)).toEqual(['--json', '--ignore-scripts']);
    expect(project.snapshot()).toEqual(ORIGINAL_FILES);
  });

  it('runs through a bin symlink, as installed by npm', () => {
    const link = project.resolve('pici-bin');
    fs.symlinkSync(CLI, link);
    const result = spawnSync(link, ['--version'], { encoding: 'utf-8' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(ownVersion);
  });
});

describe('signals', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('restores everything on %s to the process group', async (signal, status) => {
    const { child, exited } = await startHanging();

    process.kill(-child.pid!, signal); // A negative pid signals the group, like a terminal does.

    expect(await exited).toEqual({ status, signal: null });
    expect(project.snapshot()).toEqual(ORIGINAL_FILES);
  });

  it('forwards a signal sent only to pici', async () => {
    const { child, exited } = await startHanging();

    child.kill('SIGTERM');

    expect(await exited).toEqual({ status: 143, signal: null });
    expect(project.snapshot()).toEqual(ORIGINAL_FILES);
  });

  it('recovers from SIGKILL through restore', async () => {
    const { child, exited } = await startHanging();
    process.kill(-child.pid!, 'SIGKILL');
    await exited;
    expect(project.readJson('package.json').piciTemp).toBe(true);
    expect(project.exists('yarn.lock') || project.exists('npm-shrinkwrap.json')).toBe(true);

    // A second install must not back up the stub over the real package.json.
    const retry = pici(['install', 'foo', '--json']);
    expect(JSON.parse(retry.stdout).error.code).toBe('RESTORE_REQUIRED');

    expect(pici(['restore']).status).toBe(0);
    expect(project.snapshot()).toEqual(ORIGINAL_FILES);
  });

  it('blocks a concurrent run in the same directory', async () => {
    const { child, exited } = await startHanging();

    const second = pici(['install', 'bar', '--json']);
    const restore = pici(['restore', '--json']);

    expect(JSON.parse(second.stdout).error.code).toBe('LOCKED');
    expect(JSON.parse(restore.stdout).error.code).toBe('LOCKED');
    child.kill('SIGINT');
    await exited;
    expect(project.snapshot()).toEqual(ORIGINAL_FILES);
  });
});

describe('in a workspace member', () => {
  const MEMBER = 'packages/app';
  const ROOT_FILES: Record<string, string> = {
    'package.json': '{ "private": true,\r\n  "workspaces": { "packages": ["packages/*"] } }',
    'package-lock.json': '{"lockfileVersion": 3, "packages": {}}\n',
    'yarn.lock': ORIGINAL_FILES['yarn.lock'],
  };
  const files = () => ({
    root: project.snapshot(),
    member: snapshot(project.resolve(MEMBER)),
    other: snapshot(project.resolve('packages/other')),
  });
  const ORIGINAL = { root: ROOT_FILES, member: ORIGINAL_FILES, other: { 'package.json': '{}' } };

  beforeEach(() => {
    project.cleanup();
    project = createProject(ROOT_FILES);
    Object.entries(ORIGINAL_FILES).forEach(([name, content]) =>
      project.write(`${MEMBER}/${name}`, content)
    );
    project.write('packages/other/package.json', '{}');
  });

  it('restores the root and the member', () => {
    const result = pici(['install', 'foo', '--json'], {}, project.resolve(MEMBER));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).lockfile).toBe('../../package-lock.json');
    expect(files()).toEqual(ORIGINAL);
  });

  it.each([
    ['the root', ''],
    ['the member', MEMBER],
    ['another member', 'packages/other'],
  ])('recovers from SIGKILL through restore in %s', async (_label, dir) => {
    const { child, exited } = await startHanging('hang', project.resolve(MEMBER));
    process.kill(-child.pid!, 'SIGKILL');
    await exited;
    expect(project.readJson('package.json').piciTemp).toBe(true);
    expect(project.readJson(`${MEMBER}/package.json`).piciTemp).toBe(true);

    for (const cwd of ['', MEMBER, 'packages/other']) {
      const retry = pici(['install', 'foo', '--json'], {}, project.resolve(cwd));
      expect(JSON.parse(retry.stdout).error.code, cwd).toBe('RESTORE_REQUIRED');
    }

    const restore = pici(['restore', '--json'], {}, project.resolve(dir));
    expect(restore.status, restore.stderr).toBe(0);
    expect(JSON.parse(restore.stdout).restored).toHaveLength(7);
    expect(files()).toEqual(ORIGINAL);
  });

  it('blocks a concurrent run in another member', async () => {
    const { child, exited } = await startHanging('hang', project.resolve(MEMBER));

    const second = pici(['install', 'bar', '--json'], {}, project.resolve('packages/other'));

    expect(JSON.parse(second.stdout).error.code).toBe('LOCKED');
    child.kill('SIGINT');
    await exited;
    expect(files()).toEqual(ORIGINAL);
  });
});

describe('in a workspace with workspace: ranges', () => {
  const FILES: Record<string, string> = {
    'package.json':
      '{"private": true, "workspaces": ["packages/*"],\r\n "devDependencies": {"b": "workspace:*"}}',
    'packages/app/package.json':
      '{"name": "app", "dependencies": {"foo": "^1.0.0", "b": "workspace:^"}}',
    'packages/b/package.json':
      '{\n\t"name": "b",\n\t"version": "1.0.0",\n\t"dependencies": {"c": "workspace:~"}\n}',
    'packages/c/package.json':
      '{"name": "c", "version": "2.0.0", "peerDependencies": {"b": "workspace:../b"}}\n',
  };
  const DIRS = ['', 'packages/app', 'packages/b', 'packages/c'];
  const files = () => DIRS.map(dir => snapshot(project.resolve(dir)));
  let original: ReturnType<typeof files>;

  beforeEach(() => {
    project.cleanup();
    project = createProject(FILES);
    original = files();
  });

  it.each([
    ['the root', '', 'file:packages/b'],
    ['a member', 'packages/app', '^1.0.0'],
  ])('restores every member after installing a workspace package in %s', (_l, dir, version) => {
    const result = pici(['install', 'b', '--json'], {}, project.resolve(dir));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).packages).toEqual([{ name: 'b', version }]);
    expect(files()).toEqual(original);
  });

  it.each([
    ['the root', ''],
    ['the member', 'packages/app'],
    ['a rewritten member', 'packages/b'],
  ])('recovers from SIGKILL through restore in %s', async (_label, dir) => {
    const { child, exited } = await startHanging('hang', project.resolve('packages/app'));
    process.kill(-child.pid!, 'SIGKILL');
    await exited;
    for (const member of DIRS) {
      expect(project.readJson(`${member}${member && '/'}package.json`).piciTemp, member).toBe(true);
    }

    for (const cwd of DIRS) {
      const retry = pici(['install', 'foo', '--json'], {}, project.resolve(cwd));
      expect(JSON.parse(retry.stdout).error.code, cwd).toBe('RESTORE_REQUIRED');
    }

    const restore = pici(['restore', '--json'], {}, project.resolve(dir));
    expect(restore.status, restore.stderr).toBe(0);
    expect(JSON.parse(restore.stdout).restored).toHaveLength(4);
    expect(files()).toEqual(original);
  });
});

describe('files planted in the project', () => {
  it('never make pici write outside the project', () => {
    const victim = path.join(project.dir, '..', 'victim.txt');
    fs.writeFileSync(victim, 'precious');
    fs.symlinkSync(victim, path.join(project.dir, 'package.json.pici.temp'));

    const result = pici(['install', 'foo', '--json']);

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(victim, 'utf-8')).toBe('precious');
    expect(snapshot(project.dir)).toEqual(ORIGINAL_FILES);
  });
});
