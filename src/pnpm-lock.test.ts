import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadLockfile } from './lockfile';
import { useProject } from '../test/helpers/in-process';

const context = useProject();

/** Written by real pnpm for the same package.json: 7.33 (v5.4), 8.15 (v6.0), 9.15 and 10.20 (v9.0). */
const fixture = (name: string) =>
  fs.readFileSync(path.resolve(__dirname, '../test/fixtures/pnpm', name), 'utf-8');
const VERSIONS = [
  ['5.4', fixture('v5.yaml')],
  ['6.0', fixture('v6.yaml')],
  ['9.0', fixture('v9.yaml')],
];

const load = (content: string) => {
  context.project.write('pnpm-lock.yaml', content);
  return loadLockfile()!;
};

describe.each(VERSIONS)('pnpm lock files of version %s', (_version, content) => {
  it.each([
    ['debug', '^2.6.9', '2.6.9'],
    ['ms', '^2.1.0', '2.1.3'],
    ['react-dom', '^18.2.0', '18.3.1'], // recorded with its peers
    ['@types/ms', '^0.7.0', '0.7.34'],
    ['ms-alias', 'npm:ms@^2.0.0', undefined],
    ['local-pkg', 'link:./local', undefined],
    ['react', '^18.0.0', undefined], // package.json changed since the lock was written
    ['scheduler', '^0.23.0', undefined], // transitive only
    ['constructor', '^1.0.0', undefined],
  ])('pins %s@%s to %s', (name, range, expected) => {
    expect(load(content).pin(name, range)).toBe(expected);
  });

  it('is read as a pnpm lock that npm gets as overrides, not as a file', () => {
    const lock = load(content);
    expect(lock).toMatchObject({ file: 'pnpm-lock.yaml', manager: 'pnpm' });
    expect(lock.render).toBeUndefined();
  });

  it('pins the dependencies of the requested packages', () => {
    const lock = load(content);
    expect(lock.overrides!({ debug: '2.6.9' }, new Set())).toEqual({ 'ms@2.0.0': '2.0.0' });
    expect(lock.overrides!({ 'react-dom': '18.3.1' }, new Set())).toEqual({
      'js-tokens@4.0.0': '4.0.0',
      'loose-envify@1.4.0': '1.4.0',
      'react@18.3.1': '18.3.1',
      'scheduler@0.23.2': '0.23.2',
    });
  });
});

describe('pnpm workspaces', () => {
  const lock = () => load(fixture('workspace-v9.yaml'));

  it('pins from the root project when run in the root', () => {
    expect(lock().pin('debug', '^4.0.0')).toBe('4.4.3');
  });

  it("pins from a member's own importer when run in that member", () => {
    context.project.write('pnpm-lock.yaml', fixture('workspace-v9.yaml'));
    const member = (name: string) => loadLockfile(undefined, { root: '.', member: name })!;
    expect(member('packages/a').pin('ms', '2.0.0')).toBe('2.0.0');
    expect(member('packages/a').pin('debug', '^4.0.0')).toBeUndefined();
    expect(member('packages/unknown').pin('ms', '2.0.0')).toBeUndefined();
  });

  it('pins nothing for a member from a lock without importers', () => {
    context.project.write('pnpm-lock.yaml', fixture('v5.yaml'));
    const lock = loadLockfile(undefined, { root: '.', member: 'packages/a' })!;
    expect(lock.pin('debug', '^2.6.9')).toBeUndefined();
  });

  it('records overridden dependencies with the override as their specifier', () => {
    expect(lock().pin('ms', '^2.0.0')).toBeUndefined();
    expect(lock().pin('ms', '2.0.0')).toBe('2.0.0');
  });

  it('pins what the overrides resolved to', () => {
    expect(lock().overrides!({ debug: '4.4.3' }, new Set())).toEqual({ 'ms@2.1.2': '2.1.2' });
  });
});

describe('pnpm dependency pins', () => {
  const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      app:
        specifier: ^1.0.0
        version: 1.0.0

snapshots:

  app@1.0.0:
    dependencies:
      '@s/util': 1.0.0
      lib: 1.1.0
      old: 1.0.0
      alias: other@3.0.0
      linked: link:../linked
      from-git: https://codeload.github.com/u/from-git/tar.gz/abc
    optionalDependencies:
      native: 1.0.0

  app@0.9.0:
    dependencies:
      legacy: 0.1.0

  lib@1.1.0(peer@1.0.0)(patch_hash=abc):
    dependencies:
      deep: 2.0.0(peer@1.0.0)

  lib@1.1.0(peer@2.0.0):
    dependencies:
      deep: 2.0.0
      extra: 1.0.0

  old@1.0.0:
    dependencies:
      deep: 1.10.0
      app: 1.0.0

  '@s/util@1.0.0': {}
  deep@1.10.0: {}
  deep@2.0.0: {}
  deep@2.0.0-rc.1: {}
  deep@1.9.0: {}
  other@3.0.0:
    dependencies:
      leaf: 1.0.0
  leaf@1.0.0: {}
  native@1.0.0: {}
  extra@1.0.0: {}
  legacy@0.1.0: {}
  unrelated@1.0.0: {}
  'from-git@https://codeload.github.com/u/from-git/tar.gz/abc': {}
`;

  it('lists every locked version below every locked version of the requested ones', () => {
    expect(Object.entries(load(LOCK).overrides!({ app: '1.0.0' }, new Set()))).toEqual([
      ['@s/util@1.0.0', '1.0.0'],
      // Newest first, so that npm picks the newest one that a range allows.
      ['deep@2.0.0', '2.0.0'],
      ['deep@1.10.0', '1.10.0'],
      ['extra@1.0.0', '1.0.0'],
      ['leaf@1.0.0', '1.0.0'],
      ['legacy@0.1.0', '0.1.0'],
      ['lib@1.1.0', '1.1.0'],
      ['native@1.0.0', '1.0.0'],
      ['old@1.0.0', '1.0.0'],
      ['other@3.0.0', '3.0.0'], // installed under an alias, but its dependencies are locked
    ]);
  });

  it('also uses the lock for a version that it does not have', () => {
    expect(load(LOCK).overrides!({ app: '2.0.0' }, new Set())).toHaveProperty(['lib@1.1.0']);
  });

  it('leaves out what it is told to skip', () => {
    const overrides = load(LOCK).overrides!({ lib: '1.1.0' }, new Set(['deep']));
    expect(overrides).toEqual({ 'extra@1.0.0': '1.0.0' });
  });

  it('orders versions as semver does, leaving out prereleases', () => {
    const lock = `lockfileVersion: '9.0'
snapshots:
  app@1.0.0:
    dependencies:
      a: 1.0.0
      b: 2.0.0-rc.1
      c: 2.0.0-rc.2
      d: 2.0.0-rc.10
      e: 2.0.0
      f: 10.0.0
      odd:
  a@1.0.0:
    dependencies:
      x: 2.0.0-rc.1
  b@2.0.0-rc.1:
    dependencies:
      x: 2.0.0-rc.10
  c@2.0.0-rc.2:
    dependencies:
      x: 2.0.0
  d@2.0.0-rc.10:
    dependencies:
      x: 2.0.0-rc.2
  e@2.0.0:
    dependencies:
      x: 10.0.0
  f@10.0.0:
    dependencies:
      x: 9.0.0+build.1
`;
    const pins = Object.keys(load(lock).overrides!({ app: '1.0.0' }, new Set()));
    // Prereleases are left out: npm would apply them even where a range excludes them.
    expect(pins.filter(id => id.startsWith('x@'))).toEqual([
      'x@10.0.0',
      'x@9.0.0+build.1',
      'x@2.0.0',
    ]);
  });

  it('pins nothing for a package that is not in the lock', () => {
    expect(load(LOCK).overrides!({ unknown: '1.0.0' }, new Set())).toEqual({});
  });
});

describe('unusable pnpm lock files', () => {
  it.each([
    ['', 'not a pnpm lock file'],
    ['lockfileVersion: 3.9\n', 'lockfileVersion 3.9 is not supported'],
    ["lockfileVersion: '9.0'\nimporters:\n\t.: {}\n", 'line 3: tabs are not allowed'],
  ])('are reported and ignored: %j', (content, message) => {
    context.project.write('pnpm-lock.yaml', content);
    expect(loadLockfile()).toBeNull();
    expect(context.stderr.join()).toContain(`Ignoring pnpm-lock.yaml: ${message}`);
  });

  it('may have no importers or packages', () => {
    const lock = load("lockfileVersion: '9.0'\nimporters:\n  .:\n");
    expect(lock.pin('a', '^1.0.0')).toBeUndefined();
    expect(lock.overrides!({ a: '1.0.0' }, new Set())).toEqual({});
  });
});
