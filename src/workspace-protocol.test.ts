import { describe, it, expect, beforeEach } from 'vitest';
import * as path from 'node:path';
import {
  isWorkspaceRange,
  readWorkspacePackages,
  resolveRequestedRange,
  resolveWorkspaceRange,
  rewriteWorkspaceRanges,
  type WorkspacePackage,
} from './workspace-protocol';
import { findWorkspace } from './workspace';
import { useProject } from '../test/helpers/in-process';

const context = useProject();
const ROOT = path.resolve('/repo');
const at = (dir: string) => path.resolve(ROOT, dir);
const PACKAGES: WorkspacePackage[] = [
  { dir: ROOT, name: 'root', version: '0.0.0' },
  { dir: at('packages/app'), name: 'app', version: '1.0.0' },
  { dir: at('packages/utils'), name: '@ws/utils', version: '2.0.0' },
  { dir: at('packages/group/nested/deep'), name: '@ws/deep', version: '3.1.4-beta.1' },
  { dir: at('packages/bare'), name: 'bare' },
];
const resolve = (name: string, range: string, from = at('packages/app')) =>
  resolveWorkspaceRange(name, range, from, PACKAGES, ROOT);

describe('isWorkspaceRange', () => {
  it.each([
    ['workspace:*', true],
    [' workspace:^', true],
    ['^1.0.0', false],
    ['npm:workspace@1', false],
    ['catalog:', false],
  ])('%j is %s', (range, expected) => {
    expect(isWorkspaceRange(range)).toBe(expected);
  });
});

describe('resolveWorkspaceRange', () => {
  it.each([
    ['workspace:*', '2.0.0'],
    ['workspace:', '2.0.0'],
    ['workspace:^', '^2.0.0'],
    ['workspace:~', '~2.0.0'],
    [' workspace: ^ ', '^2.0.0'],
    ['workspace:^1.2.3', '^1.2.3'],
    ['workspace:~2.0.0', '~2.0.0'],
    ['workspace:2.0.0', '2.0.0'],
    ['workspace:>=1 <3', '>=1 <3'],
    ['workspace:1.x || 2.x', '1.x || 2.x'],
    ['workspace:x', 'x'],
    ['workspace:v2', 'v2'],
  ])('resolves %j by name to %j', (range, expected) => {
    expect(resolve('@ws/utils', range)).toEqual({ range: expected, target: PACKAGES[2] });
  });

  it.each([
    ['workspace:../utils', 'relative to the package.json'],
    ['workspace:./../utils/', 'with a trailing slash'],
    ['workspace:packages/utils', 'relative to the root, as Yarn has it'],
    [`workspace:${at('packages/utils')}`, 'absolute'],
  ])('resolves the path in %j, %s, to the exact version', range => {
    expect(resolve('@ws/utils', range)).toEqual({ range: '2.0.0', target: PACKAGES[2] });
  });

  it('prefers a path relative to the package.json over one relative to the root', () => {
    const shadow = { dir: at('packages/app/packages/utils'), name: 'x', version: '9.0.0' };
    const packages = [...PACKAGES, shadow];
    expect(
      resolveWorkspaceRange('x', 'workspace:packages/utils', at('packages/app'), packages, ROOT)
    ).toEqual({ range: '9.0.0', target: shadow });
  });

  it('finds scoped packages nested deep in the workspace, prereleases included', () => {
    expect(resolve('@ws/deep', 'workspace:^')).toEqual({
      range: '^3.1.4-beta.1',
      target: PACKAGES[3],
    });
    expect(resolve('@ws/deep', 'workspace:../group/nested/deep')).toMatchObject({
      range: '3.1.4-beta.1',
    });
    expect(resolve('@ws/deep', 'workspace:*', at('packages/group/nested/deep'))).toMatchObject({
      range: '3.1.4-beta.1',
    });
  });

  it('finds the root', () => {
    expect(resolve('root', 'workspace:*')).toEqual({ range: '0.0.0', target: PACKAGES[0] });
    expect(resolve('whatever', 'workspace:.', ROOT)).toMatchObject({ target: PACKAGES[0] });
  });

  it.each([
    ['@ws/missing', 'workspace:^', "there is no workspace package named '@ws/missing'"],
    ['utils', 'workspace:*', "there is no workspace package named 'utils'"],
    ['@ws/utils', 'workspace:../nope', "there is no workspace package at '../nope'"],
    ['@ws/utils', 'workspace:@ws/utils@*', "there is no workspace package at '@ws/utils@*'"],
  ])('falls back to * for %s@%s', (name, range, problem) => {
    expect(resolve(name, range)).toEqual({ range: '*', problem });
  });

  it.each(['workspace:*', 'workspace:^', 'workspace:~', 'workspace:../bare'])(
    'falls back to * for %s of a package without a version',
    range => {
      expect(resolve('bare', range)).toEqual({
        range: '*',
        target: PACKAGES[4],
        problem: `${path.relative(process.cwd(), at('packages/bare')).split(path.sep).join('/')} has no version`,
      });
    }
  );

  it('keeps an explicit range of a package without a version', () => {
    expect(resolve('bare', 'workspace:^1.0.0')).toEqual({ range: '^1.0.0', target: PACKAGES[4] });
  });

  it('finds nothing outside a workspace', () => {
    expect(resolveWorkspaceRange('a', 'workspace:*', ROOT, [], ROOT)).toMatchObject({
      range: '*',
    });
  });
});

describe('rewriteWorkspaceRanges', () => {
  const MANIFEST = {
    name: 'b',
    version: '1.0.0',
    scripts: { test: 'workspace:*' },
    dependencies: { lib: '^1.0.0', '@ws/utils': 'workspace:^', app: 'workspace:*' },
    devDependencies: { '@ws/deep': 'workspace:~' },
    optionalDependencies: { bare: 'workspace:../bare' },
    peerDependencies: { '@ws/utils': 'workspace:^2.0.0', react: '*' },
  };
  const rewrite = (manifest: Record<string, unknown>, asFile = false) =>
    rewriteWorkspaceRanges(manifest, at('packages/b'), PACKAGES, { root: ROOT, asFile });
  const warnings = () => context.stderr.filter(line => line.includes('[WARN]'));

  it('rewrites every dependency field as Yarn publishes, keeping all else and the order', () => {
    const copy = rewrite(MANIFEST);
    expect(copy).toEqual({
      ...MANIFEST,
      dependencies: { lib: '^1.0.0', '@ws/utils': '^2.0.0', app: '1.0.0' },
      devDependencies: { '@ws/deep': '~3.1.4-beta.1' },
      optionalDependencies: { bare: '*' },
      peerDependencies: { '@ws/utils': '^2.0.0', react: '*' },
    });
    expect(Object.keys(copy!.dependencies as object)).toEqual(['lib', '@ws/utils', 'app']);
    expect(MANIFEST.dependencies['@ws/utils']).toBe('workspace:^');
    const shown = (dir: string) => path.relative(process.cwd(), at(dir)).split(path.sep).join('/');
    expect(warnings()).toEqual([
      expect.stringContaining(
        `'bare@workspace:../bare' in ${shown('packages/b/package.json')}: ` +
          `${shown('packages/bare')} has no version, so npm gets '*'.`
      ),
    ]);
  });

  it('turns them into file: ranges for npm outside a workspace', () => {
    expect(rewrite(MANIFEST, true)).toMatchObject({
      dependencies: { lib: '^1.0.0', '@ws/utils': 'file:../utils', app: 'file:../app' },
      devDependencies: { '@ws/deep': 'file:../group/nested/deep' },
      optionalDependencies: { bare: 'file:../bare' },
      peerDependencies: { '@ws/utils': 'file:../utils', react: '*' },
    });
    expect(warnings()).toEqual([]);
  });

  it.each([[false], [true]])('warns that * may come from the registry (file: %s)', asFile => {
    expect(rewrite({ dependencies: { gone: 'workspace:^' } }, asFile)).toEqual({
      dependencies: { gone: '*' },
    });
    expect(warnings()).toEqual([
      expect.stringContaining(
        "there is no workspace package named 'gone', so npm may install 'gone@*' from the registry."
      ),
    ]);
  });

  it.each([[false], [true]])('warns that npm cannot link the root (file: %s)', asFile => {
    expect(rewrite({ devDependencies: { root: 'workspace:^' } }, asFile)).toEqual({
      devDependencies: { root: '^0.0.0' },
    });
    expect(warnings()).toEqual([
      expect.stringContaining(
        "npm cannot link the workspace root, so npm may install 'root@^0.0.0'"
      ),
    ]);
  });

  it.each([
    ['no workspace: ranges', { dependencies: { lib: '^1.0.0' }, peerDependencies: {} }],
    ['no dependencies', { name: 'x' }],
    ['fields that are not objects', { dependencies: ['workspace:*'], devDependencies: 'x' }],
    ['values that are not strings', { dependencies: { a: 1, b: null } }],
  ])('leaves a manifest with %s alone', (_label, manifest) => {
    expect(rewrite(manifest)).toBeUndefined();
  });
});

describe('readWorkspacePackages', () => {
  beforeEach(() => {
    context.project.write('package.json', { name: 'root', workspaces: ['packages/**'] });
    context.project.write('packages/a/package.json', { name: '@s/a', version: '1.0.0' });
    context.project.write('packages/x/y/package.json', `\uFEFF{"name": "y", "version": ""}`);
    context.project.write('packages/broken/package.json', '{ oops');
    context.project.write('packages/list/package.json', '[]');
  });

  it('reads the name and version of the root and of every member', () => {
    const packages = readWorkspacePackages(findWorkspace());
    const byDir = Object.fromEntries(
      packages.map(({ dir, ...rest }) => [path.relative(context.project.dir, dir), rest])
    );
    expect(byDir).toEqual({
      '': { name: 'root', version: undefined },
      'packages/a': { name: '@s/a', version: '1.0.0' },
      'packages/x/y': { name: 'y', version: undefined },
      'packages/broken': { name: undefined, version: undefined },
      'packages/list': { name: undefined, version: undefined },
    });
  });

  it('is empty outside a workspace', () => {
    expect(readWorkspacePackages({ dirs: [context.project.dir] })).toEqual([]);
  });
});

describe('resolveRequestedRange', () => {
  beforeEach(() => {
    context.project.write('package.json', { name: 'root', workspaces: ['packages/*'] });
    context.project.write('packages/app/package.json', { name: 'app', version: '1.0.0' });
    context.project.write('packages/utils/package.json', { name: '@ws/utils', version: '2.0.0' });
    context.project.write('packages/bare/package.json', { name: 'bare' });
  });
  const unsupported = expect.objectContaining({
    code: 'UNSUPPORTED_VERSION',
    message: expect.stringContaining('does not refer to another package of this workspace'),
  });

  it('gives the version in a member, which npm links', () => {
    process.chdir('packages/app');
    const workspace = findWorkspace();
    expect(resolveRequestedRange('@ws/utils', 'workspace:^', workspace)).toBe('^2.0.0');
    expect(resolveRequestedRange('@ws/utils', 'workspace:../utils', workspace)).toBe('2.0.0');
    expect(resolveRequestedRange('bare', 'workspace:*', workspace)).toBe('*');
  });

  it('gives a file: range in the root, where npm sees no workspace', () => {
    const workspace = findWorkspace();
    expect(resolveRequestedRange('@ws/utils', 'workspace:^', workspace)).toBe(
      'file:packages/utils'
    );
  });

  it.each([
    ['a missing package', 'packages/app', 'missing'],
    ['the project itself', 'packages/app', 'app'],
    ['the root', 'packages/app', 'root'],
    ['the root, from the root', '.', 'root'],
  ])('refuses %s', (_label, dir, name) => {
    process.chdir(dir);
    expect(() => resolveRequestedRange(name, 'workspace:*', findWorkspace())).toThrow(unsupported);
  });

  it('refuses outside a workspace', () => {
    context.project.write('package.json', { name: 'solo' });
    expect(() => resolveRequestedRange('x', 'workspace:*', findWorkspace())).toThrow(unsupported);
  });
});
