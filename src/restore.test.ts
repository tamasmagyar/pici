import { describe, it, expect } from 'vitest';
import { restoreBackups, findLeftoverBackups } from './restore';
import { useProject } from '../test/helpers/in-process';

const context = useProject();
const conflict = expect.objectContaining({ code: 'RESTORE_CONFLICT' });
const STUB = { name: 'pici-temp', version: '1.0.0', dependencies: {} };

function leaveBehind(files: Record<string, unknown>) {
  Object.entries(files).forEach(([name, content]) => context.project.write(name, content));
}

describe('restoreBackups', () => {
  it('does nothing in a clean directory', () => {
    leaveBehind({ 'package.json': '{}' });
    expect(findLeftoverBackups()).toEqual([]);
    expect(restoreBackups()).toEqual([]);
    expect(context.project.snapshot()).toEqual({ 'package.json': '{}' });
  });

  it('replaces the stub and brings back every lock file', () => {
    leaveBehind({
      'package.json': STUB,
      'package.json.pici.backup': 'main',
      'package-lock.json.pici.backup': 'npm',
      'npm-shrinkwrap.json.pici.backup': 'shrink',
      'yarn.lock.pici.backup': 'yarn',
    });

    expect(restoreBackups()).toEqual([
      'package.json',
      'package-lock.json',
      'npm-shrinkwrap.json',
      'yarn.lock',
    ]);
    expect(context.project.snapshot()).toEqual({
      'package.json': 'main',
      'package-lock.json': 'npm',
      'npm-shrinkwrap.json': 'shrink',
      'yarn.lock': 'yarn',
    });
  });

  it('restores a missing package.json and removes the temp file', () => {
    leaveBehind({ 'package.json.pici.backup': 'main', 'package.json.pici.temp': 'temp' });
    restoreBackups();
    expect(context.project.snapshot()).toEqual({ 'package.json': 'main' });
  });

  it.each([
    ['an edited package.json', { 'package.json': { name: 'mine' } }],
    ['an unparseable package.json', { 'package.json': '{oops' }],
    ['a regenerated lock file', { 'yarn.lock': 'new', 'yarn.lock.pici.backup': 'old' }],
  ])('changes nothing at all if there is %s', (_label, extra) => {
    leaveBehind({
      'package.json': STUB,
      'package.json.pici.backup': 'main',
      'package-lock.json.pici.backup': 'npm',
      ...extra,
    });
    const before = context.project.snapshot();

    expect(() => restoreBackups()).toThrow(conflict);
    expect(context.project.snapshot()).toEqual(before);
  });

  it('replaces temporary lock files', () => {
    leaveBehind({
      'package.json': { name: 'app', piciTemp: true },
      'package.json.pici.backup': 'main',
      'package-lock.json': { piciTemp: true },
      'package-lock.json.pici.backup': 'npm',
      'yarn.lock': '# pici-temp\n# yarn lockfile v1\n',
      'yarn.lock.pici.backup': 'yarn',
      'yarn.lock.pici.temp': 'temp',
    });
    restoreBackups();
    expect(context.project.snapshot()).toEqual({
      'package.json': 'main',
      'package-lock.json': 'npm',
      'yarn.lock': 'yarn',
    });
  });

  it('removes a stub left in a directory that had no package.json', () => {
    leaveBehind({ 'package.json': { name: 'pici-temp', piciTemp: true } });
    restoreBackups();
    expect(context.project.snapshot()).toEqual({});
  });

  it('only reports on a dry run', () => {
    leaveBehind({ 'package.json': STUB, 'package.json.pici.backup': 'main' });
    const before = context.project.snapshot();

    expect(restoreBackups({ dryRun: true })).toEqual(['package.json']);
    expect(context.project.snapshot()).toEqual(before);
  });

  it('refuses while another pici process is running', () => {
    leaveBehind({ '.pici.lock': `${process.pid}`, 'package.json.pici.backup': 'main' });
    expect(() => restoreBackups()).toThrow(expect.objectContaining({ code: 'LOCKED' }));
    expect(context.project.exists('package.json.pici.backup')).toBe(true);
  });

  it('restores the root and every member of a workspace, from a member', () => {
    const root = { workspaces: ['packages/*'] };
    leaveBehind({
      'package.json': { ...root, piciTemp: true },
      'package.json.pici.backup': root,
      'package-lock.json': { piciTemp: true },
      'packages/app/package.json': STUB,
      'packages/app/package.json.pici.backup': 'app',
      'packages/app/package.json.pici.temp': 'temp',
      'packages/web/package.json': '{}',
    });
    process.chdir('packages/app');

    expect(restoreBackups()).toEqual(['package.json', '../../package.json']);
    process.chdir(context.project.dir);
    expect(context.project.snapshot()).toEqual({
      'package.json': JSON.stringify(root, null, 2) + '\n',
    });
    expect(context.project.read('packages/app/package.json')).toBe('app');
    expect(context.project.exists('packages/app/package.json.pici.temp')).toBe(false);
  });

  it.each([
    ['the root', ''],
    ['the member', 'packages/app'],
    ['another member', 'packages/b'],
  ])('restores members whose workspace: ranges were rewritten, from %s', (_label, dir) => {
    const root = { workspaces: ['packages/*'] };
    const b = '{"name": "b", "dependencies": {"c": "workspace:^"}}';
    leaveBehind({
      'package.json': { ...root, piciTemp: true },
      'package.json.pici.backup': root,
      'packages/app/package.json': STUB,
      'packages/app/package.json.pici.backup': 'app',
      'packages/b/package.json': { name: 'b', dependencies: { c: '^2.0.0' }, piciTemp: true },
      'packages/b/package.json.pici.backup': b,
      'packages/c/package.json.pici.temp': 'temp',
      'packages/c/package.json': '{"name": "c", "version": "2.0.0"}',
    });
    process.chdir(dir || '.');

    expect(restoreBackups()).toHaveLength(3);
    expect(context.project.read('packages/b/package.json')).toBe(b);
    expect(context.project.read('packages/app/package.json')).toBe('app');
    expect(context.project.exists('packages/b/package.json.pici.backup')).toBe(false);
    expect(context.project.exists('packages/c/package.json.pici.temp')).toBe(false);
    expect(findLeftoverBackups()).toEqual([]);
  });

  it('changes nothing if a rewritten member was edited since', () => {
    leaveBehind({
      'package.json': { workspaces: ['packages/*'] },
      'packages/app/package.json': STUB,
      'packages/app/package.json.pici.backup': 'app',
      'packages/b/package.json': { name: 'b', dependencies: { c: '^2.0.0' } },
      'packages/b/package.json.pici.backup': 'b',
    });
    const before = context.project.snapshot();
    expect(() => restoreBackups()).toThrow(conflict);
    expect(context.project.snapshot()).toEqual(before);
    expect(context.project.read('packages/b/package.json.pici.backup')).toBe('b');
  });

  it('takes the lock of the workspace root', () => {
    leaveBehind({
      'package.json': { workspaces: ['packages/*'] },
      '.pici.lock': `${process.pid}`,
      'packages/app/package.json': '{}',
    });
    process.chdir('packages/app');
    expect(() => restoreBackups()).toThrow(expect.objectContaining({ code: 'LOCKED' }));
  });
});
