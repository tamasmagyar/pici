// Makes individual filesystem calls fail to prove that no failure point loses user files.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { installPackages } from '../src/package-manager';
import { restoreBackups, withWorkspace } from '../src/restore';
import { useProject } from './helpers/in-process';
import { ORIGINAL_FILES, snapshot } from './helpers/project';
import { loadLockfile } from '../src/lockfile';

const fault = vi.hoisted(() => ({
  shouldFail: (_operation: string, _target: string): boolean => false,
}));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const guard = (operation: string, target: unknown) => {
    if (fault.shouldFail(operation, String(target))) {
      throw new Error(`injected ${operation} failure`);
    }
  };
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      guard('rename', to);
      actual.renameSync(from, to);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      guard('write', args[0]);
      actual.writeFileSync(...args);
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      guard('rm', args[0]);
      actual.rmSync(...args);
    },
  };
});

const context = useProject();
const run = () =>
  withWorkspace(() =>
    installPackages([{ name: 'foo', version: '1' }], { npmOutputToStderr: true })
  );

beforeEach(() => {
  fault.shouldFail = () => false;
  Object.entries(ORIGINAL_FILES).forEach(([name, content]) => context.project.write(name, content));
});

describe('a filesystem failure never loses files', () => {
  it.each([
    ['writing the temporary file', 'write', 'package.json.pici.temp'],
    ['backing up package-lock.json', 'rename', 'package-lock.json.pici.backup'],
    ['backing up npm-shrinkwrap.json', 'rename', 'npm-shrinkwrap.json.pici.backup'],
    ['backing up yarn.lock', 'rename', 'yarn.lock.pici.backup'],
    ['backing up package.json', 'rename', 'package.json.pici.backup'],
  ])('when %s fails', async (_label, operation, suffix) => {
    fault.shouldFail = (op, target) => op === operation && target.endsWith(suffix);

    await expect(run()).rejects.toThrow('injected');

    expect(context.project.snapshot()).toEqual(ORIGINAL_FILES);
    expect(context.project.npmCalls()).toEqual([]);
  });

  it('when moving the stub into place fails', async () => {
    let injected = false;
    fault.shouldFail = (op, target) => {
      const hit = !injected && op === 'rename' && target.endsWith('/package.json');
      injected = injected || hit;
      return hit;
    };

    await expect(run()).rejects.toThrow('injected');

    expect(context.project.snapshot()).toEqual(ORIGINAL_FILES);
  });

  it('when one restore fails, the others still happen and the backup is kept', async () => {
    fault.shouldFail = (op, target) => op === 'rename' && target.endsWith('/yarn.lock');

    await expect(run()).rejects.toMatchObject({ code: 'RESTORE_FAILED' });

    const { 'yarn.lock': yarnLock, ...others } = ORIGINAL_FILES;
    expect(context.project.snapshot()).toEqual({ ...others, 'yarn.lock.pici.backup': yarnLock });
  });
});

describe('with a bun.lock, a filesystem failure never loses files', () => {
  const BUN_LOCK = '{"lockfileVersion": 1, "packages": {},}\n';
  const runWithBunLock = () =>
    withWorkspace(workspace =>
      installPackages([{ name: 'foo', version: '1' }], {
        npmOutputToStderr: true,
        workspace,
        lockfile: loadLockfile('bun@1.2.23', workspace),
      })
    );
  const failOnce = (operation: string, suffix: string) => {
    let injected = false;
    fault.shouldFail = (op, target) => {
      const hit = !injected && op === operation && target.endsWith(suffix);
      injected = injected || hit;
      return hit;
    };
    return () => injected;
  };

  beforeEach(() => context.project.write('bun.lock', BUN_LOCK));

  it.each([
    ['writing the temporary yarn.lock', 'write', 'yarn.lock.pici.temp'],
    ['backing up yarn.lock', 'rename', 'yarn.lock.pici.backup'],
    ['moving the temporary yarn.lock into place', 'rename', '/yarn.lock'],
  ])('when %s fails', async (_label, operation, suffix) => {
    const injected = failOnce(operation, suffix);

    await expect(runWithBunLock()).rejects.toThrow('injected');

    expect(injected()).toBe(true);
    expect(context.project.snapshot()).toEqual({ ...ORIGINAL_FILES, 'bun.lock': BUN_LOCK });
  });

  it('when the temporary yarn.lock cannot be removed, pici restore removes it', async () => {
    fs.rmSync(context.project.resolve('yarn.lock'));
    const before = context.project.snapshot();
    const injected = failOnce('rm', '/yarn.lock');

    await expect(runWithBunLock()).rejects.toThrow('injected');

    expect(injected()).toBe(true);
    await expect(runWithBunLock()).rejects.toMatchObject({ code: 'RESTORE_REQUIRED' });
    expect(restoreBackups()).toEqual([]);
    expect(context.project.snapshot()).toEqual(before);
  });
});

describe('in a workspace member, a filesystem failure never loses files', () => {
  const ROOT_FILES: Record<string, string> = {
    'package.json': '{"workspaces": ["packages/*"], "resolutions": {"deep": "1"}}',
    'package-lock.json': '{"lockfileVersion": 3}\r\n',
    'yarn.lock': '# yarn lockfile v1\n',
  };
  const files = () => ({
    root: context.project.snapshot(),
    member: snapshot(context.project.resolve('packages/app')),
  });
  const ORIGINAL = { root: ROOT_FILES, member: ORIGINAL_FILES };
  const runInMember = () =>
    withWorkspace(workspace =>
      installPackages([{ name: 'foo', version: '1' }], {
        npmOutputToStderr: true,
        workspace,
        lockfile: loadLockfile(undefined, workspace),
      })
    );

  beforeEach(() => {
    Object.entries(ROOT_FILES).forEach(([name, content]) => context.project.write(name, content));
    fs.rmSync(context.project.resolve('npm-shrinkwrap.json'));
    Object.entries(ORIGINAL_FILES).forEach(([name, content]) =>
      context.project.write(`packages/app/${name}`, content)
    );
    process.chdir('packages/app');
  });

  it.each([
    ['writing the root stub', 'write', 'project/package.json.pici.temp'],
    ['backing up the root package.json', 'rename', 'project/package.json.pici.backup'],
    ['backing up the root lock', 'rename', 'project/package-lock.json.pici.backup'],
    ['backing up the member package.json', 'rename', 'app/package.json.pici.backup'],
    ['moving the root stub into place', 'rename', 'project/package.json'],
    ['moving the temporary lock into place', 'rename', 'project/package-lock.json'],
    ['moving the member stub into place', 'rename', 'app/package.json'],
  ])('when %s fails', async (_label, operation, suffix) => {
    let injected = false;
    fault.shouldFail = (op, target) => {
      const hit = !injected && op === operation && target.endsWith(suffix);
      injected = injected || hit;
      return hit;
    };

    await expect(runInMember()).rejects.toThrow('injected');

    expect(injected).toBe(true);
    expect(files()).toEqual(ORIGINAL);
  });

  it('when restoring the root package.json fails, the rest is restored and the backup kept', async () => {
    let renames = 0;
    fault.shouldFail = (op, target) =>
      op === 'rename' && target.endsWith('project/package.json') && ++renames === 2;

    await expect(runInMember()).rejects.toMatchObject({ code: 'RESTORE_FAILED' });

    const { 'package.json': main, ...others } = ROOT_FILES;
    expect(files()).toEqual({
      root: { ...others, 'package.json': expect.any(String), 'package.json.pici.backup': main },
      member: ORIGINAL_FILES,
    });
  });
});

describe('in a workspace with workspace: ranges, a filesystem failure never loses files', () => {
  const FILES: Record<string, string> = {
    'package.json': '{"workspaces": ["packages/*"], "devDependencies": {"b": "workspace:*"}}',
    'yarn.lock': '# yarn lockfile v1\n',
    'packages/app/package.json': '{"name": "app", "dependencies": {"foo": "1"}}',
    'packages/b/package.json':
      '{"name": "b", "version": "1.0.0",\r\n "dependencies": {"c": "workspace:^"}}',
    'packages/c/package.json':
      '{"name": "c", "version": "2.0.0", "dependencies": {"b": "workspace:~"}}',
  };
  const DIRS = ['', 'packages/app', 'packages/b', 'packages/c'];
  const files = () => DIRS.map(dir => snapshot(context.project.resolve(dir)));
  let original: ReturnType<typeof files>;
  const runInMember = () =>
    withWorkspace(workspace =>
      installPackages([{ name: 'foo', version: '1' }], { npmOutputToStderr: true, workspace })
    );

  beforeEach(() => {
    Object.keys(ORIGINAL_FILES).forEach(name => fs.rmSync(context.project.resolve(name)));
    Object.entries(FILES).forEach(([name, content]) => context.project.write(name, content));
    original = files();
    process.chdir('packages/app');
  });

  it.each([
    ['writing the rewritten member', 'write', 'packages/b/package.json.pici.temp'],
    ['backing up the rewritten member', 'rename', 'packages/b/package.json.pici.backup'],
    ['backing up another rewritten member', 'rename', 'packages/c/package.json.pici.backup'],
    ['moving the rewritten member into place', 'rename', 'packages/b/package.json'],
    ['moving another rewritten member into place', 'rename', 'packages/c/package.json'],
    ['removing the temporary files', 'rm', 'packages/c/package.json.pici.temp'],
  ])('when %s fails', async (_label, operation, file) => {
    let injected = false;
    fault.shouldFail = (op, target) => {
      const hit = !injected && op === operation && target === context.project.resolve(file);
      injected = injected || hit;
      return hit;
    };

    await expect(runInMember()).rejects.toThrow('injected');

    expect(injected).toBe(true);
    expect(files()).toEqual(original);
  });

  it('when restoring a rewritten member fails, the rest is restored and the backup kept', async () => {
    let renames = 0;
    fault.shouldFail = (op, target) =>
      op === 'rename' &&
      target === context.project.resolve('packages/b/package.json') &&
      ++renames === 2;

    await expect(runInMember()).rejects.toMatchObject({
      code: 'RESTORE_FAILED',
      message: expect.stringContaining(path.join('packages', 'b', 'package.json.pici.backup')),
    });

    const [root, app, b, c] = files();
    expect([root, app, c]).toEqual([original[0], original[1], original[3]]);
    expect(b).toEqual({
      'package.json': expect.stringContaining('"piciTemp": true'),
      'package.json.pici.backup': FILES['packages/b/package.json'],
    });
  });
});

describe('the temporary npm config', () => {
  const FILES = {
    'package.json': '{"packageManager":"yarn@4.5.0"}',
    '.yarnrc.yml': 'npmRegistryServer: https://npm.example.com\n',
  };
  const leftovers = () =>
    fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('pici-npmrc-'));
  let before: string[];

  beforeEach(() => {
    Object.keys(ORIGINAL_FILES).forEach(name => fs.rmSync(context.project.resolve(name)));
    Object.entries(FILES).forEach(([name, content]) => context.project.write(name, content));
    before = leftovers();
  });

  it('is not used, and leaves nothing behind, if it cannot be written', async () => {
    fault.shouldFail = (op, target) =>
      op === 'write' && /pici-npmrc-[^/\\]+[/\\]npmrc$/.test(target);

    await run();

    expect(context.stderr.join('\n')).toContain('Not using the registry settings');
    expect(context.project.npmCalls()[0].userconfig).toBeNull();
    expect(leftovers()).toEqual(before);
    expect(context.project.snapshot()).toEqual(FILES);
  });

  it('is reported if it cannot be deleted, and the files are still restored', async () => {
    fault.shouldFail = (op, target) => op === 'rm' && /pici-npmrc-[^/\\]+$/.test(target);

    await run();

    const { path: file } = context.project.npmCalls()[0].userconfig!;
    expect(context.stderr.join('\n')).toContain(`Could not delete ${file}: injected rm failure`);
    expect(context.project.snapshot()).toEqual(FILES);
    fault.shouldFail = () => false;
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    expect(leftovers()).toEqual(before);
  });
});
