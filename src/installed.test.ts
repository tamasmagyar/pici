import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { readInstalledPackages } from './installed';
import { useProject } from '../test/helpers/in-process';

const context = useProject();
const install = (dir: string, manifest: unknown) =>
  context.project.write(`node_modules/${dir}/package.json`, manifest);
const recordInstalled = (packages: Record<string, unknown>) =>
  context.project.write('node_modules/.package-lock.json', { lockfileVersion: 3, packages });

const REGISTRY = (name: string, version: string) =>
  `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`;

describe('readInstalledPackages', () => {
  it('finds nothing without node_modules', () => {
    expect(readInstalledPackages()).toEqual({});
  });

  it('asks for plain and scoped packages at their installed versions', () => {
    install('a', { name: 'a', version: '1.2.3' });
    install('@s/b', { name: '@s/b', version: '2.0.0' });

    expect(readInstalledPackages()).toEqual({
      a: { spec: '1.2.3', lockEntries: { 'node_modules/a': { version: '1.2.3' } } },
      '@s/b': { spec: '2.0.0', lockEntries: { 'node_modules/@s/b': { version: '2.0.0' } } },
    });
  });

  it('asks for an aliased package under its real name', () => {
    install('alias', { name: 'real', version: '1.0.0' });
    expect(readInstalledPackages().alias.spec).toBe('npm:real@1.0.0');
  });

  it("describes a package with npm's own record, nested dependencies included", () => {
    install('a', { name: 'a', version: '1.2.3' });
    const entry = { version: '1.2.3', resolved: REGISTRY('a', '1.2.3'), integrity: 'sha512-x' };
    const nested = { version: '0.1.0' };
    recordInstalled({
      '': { name: 'app' },
      'node_modules/a': entry,
      'node_modules/a/node_modules/n': nested,
      'node_modules/ab': { version: '9.9.9' },
    });

    expect(readInstalledPackages().a).toEqual({
      spec: '1.2.3',
      lockEntries: { 'node_modules/a': entry, 'node_modules/a/node_modules/n': nested },
    });
  });

  it('ignores a record that no longer matches what is installed', () => {
    install('a', { name: 'a', version: '1.2.3' });
    recordInstalled({
      'node_modules/a': { version: '1.0.0', resolved: 'git+ssh://git@example.com/a.git#abc' },
      'node_modules/a/node_modules/n': { version: '0.1.0' },
    });

    expect(readInstalledPackages().a).toEqual({
      spec: '1.2.3',
      lockEntries: { 'node_modules/a': { version: '1.2.3' } },
    });
  });

  it.each([
    'git+ssh://git@example.com/a.git#abc',
    'https://example.com/downloads/a.tgz',
    'file:../vendor/a-1.2.3.tgz',
  ])('keeps a package that did not come from a registry at %s', resolved => {
    install('a', { name: 'a', version: '1.2.3' });
    recordInstalled({ 'node_modules/a': { version: '1.2.3', resolved } });
    expect(readInstalledPackages().a.spec).toBe(resolved);
  });

  it('skips hidden folders, files, broken links and unusable package.json files', () => {
    install('real', { name: 'real', version: '1.0.0' });
    install('.cache/x', { name: 'x', version: '1.0.0' });
    install('no-version', { name: 'no-version' });
    install('no-name', { version: '1.0.0' });
    install('broken', '{ "name": ');
    install('array', []);
    fs.mkdirSync('node_modules/empty');
    fs.mkdirSync('node_modules/@empty-scope');
    context.project.write('node_modules/@s/file', 'not a folder');
    context.project.write('node_modules/loose-file', 'not a folder');
    fs.symlinkSync('../missing', 'node_modules/broken-link', 'junction');
    context.project.write('loose.txt', 'not a folder');
    fs.symlinkSync('../loose.txt', 'node_modules/file-link');
    context.project.write('node_modules/.package-lock.json', '{ broken');

    expect(Object.keys(readInstalledPackages())).toEqual(['real']);
  });

  it('keeps links, such as workspace members, as links to the same folder', () => {
    install('../packages/member', { name: 'member', version: '1.0.0' });
    fs.mkdirSync('node_modules/@s', { recursive: true });
    fs.symlinkSync('../packages/member', 'node_modules/member', 'junction');
    fs.symlinkSync('../../packages/member', 'node_modules/@s/member', 'junction');
    fs.symlinkSync('..', 'node_modules/self', 'junction');

    expect(readInstalledPackages()).toEqual({
      member: {
        spec: 'file:packages/member',
        lockEntries: { 'node_modules/member': { resolved: 'packages/member', link: true } },
      },
      '@s/member': {
        spec: 'file:packages/member',
        lockEntries: { 'node_modules/@s/member': { resolved: 'packages/member', link: true } },
      },
    });
  });

  it('reads a package.json with a byte order mark', () => {
    install('a', `\uFEFF${JSON.stringify({ name: 'a', version: '1.0.0' })}`);
    expect(readInstalledPackages().a.spec).toBe('1.0.0');
  });
});
