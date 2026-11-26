import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { findMembers, findWorkspace, isMember, readWorkspacePatterns } from './workspace';
import { useProject } from '../test/helpers/in-process';

const context = useProject();
const at = (...parts: string[]) => path.join(context.project.dir, ...parts);

describe('readWorkspacePatterns', () => {
  it.each([
    [{ workspaces: ['a/*', 'b'] }, ['a/*', 'b']],
    [{ workspaces: { packages: ['a/*'], nohoist: ['**/x'] } }, ['a/*']],
    [{ workspaces: ['a/*', 42] }, ['a/*']],
    [{ workspaces: 'a/*' }, undefined],
    [{ workspaces: { nohoist: [] } }, undefined],
    [{}, undefined],
    [[], undefined],
    [undefined, undefined],
  ])('reads %j', (manifest, patterns) => {
    expect(readWorkspacePatterns(manifest)).toEqual(patterns);
  });
});

describe('isMember', () => {
  it.each([
    [['packages/*'], 'packages/app', true],
    [['packages/*'], 'packages/app/sub', false],
    [['packages/*'], 'packages', false],
    [['packages/*'], 'other/app', false],
    [['./packages/*/'], 'packages/app', true],
    [['packages\\*'], 'packages/app', true],
    [['packages/app'], 'packages/app', true],
    [['packages/a?p'], 'packages/app', true],
    [['packages/a?p'], 'packages/ap', false],
    [['packages/app-*'], 'packages/app-web', true],
    [['packages/app.*'], 'packages/appxweb', false],
    [['packages/**'], 'packages/app', true],
    [['packages/**'], 'packages/group/app', true],
    [['**/app'], 'packages/group/app', true],
    [['**'], 'app', true],
    [['packages/**/app'], 'packages/app', true],
    [['packages/**/app'], 'packages/.hidden/app', false],
    [['packages/*'], 'packages/.hidden', false],
    [['packages/.*'], 'packages/.hidden', true],
    [['packages/**'], 'packages/app/node_modules/x', false],
    [['packages/*', '!packages/app'], 'packages/app', false],
    [['packages/*', '!packages/app'], 'packages/web', true],
    [['!packages/app', 'packages/*'], 'packages/app', true],
    [['packages/*'], '', false],
    [[], 'packages/app', false],
  ])('%j includes %j: %s', (patterns, relative, expected) => {
    expect(isMember(patterns, relative)).toBe(expected);
  });
});

describe('findMembers', () => {
  it('finds the directories with a package.json, or a backup of one', () => {
    context.project.write('packages/a/package.json', '{}');
    context.project.write('packages/b/package.json.pici.backup', '{}');
    context.project.write('packages/c/README.md', '');
    context.project.write('packages/a/node_modules/x/package.json', '{}');
    context.project.write('tools/deep/er/package.json', '{}');
    context.project.write('tools/.hidden/package.json', '{}');
    context.project.write('loose', '');

    expect(findMembers(context.project.dir, ['packages/*']).sort()).toEqual([
      at('packages/a'),
      at('packages/b'),
    ]);
    expect(findMembers(context.project.dir, ['tools/**', '!tools/deep'])).toEqual([
      at('tools/deep/er'),
    ]);
    expect(findMembers(context.project.dir, [])).toEqual([]);
  });

  it('survives a directory it cannot read', () => {
    expect(findMembers(at('missing'), ['*'])).toEqual([]);
  });
});

describe('findWorkspace', () => {
  const ROOT = { private: true, workspaces: ['packages/*'] };

  it('is the project alone outside a workspace', () => {
    context.project.write('package.json', '{}');
    expect(findWorkspace()).toEqual({
      project: context.project.dir,
      root: context.project.dir,
      member: '',
      dirs: [context.project.dir],
    });
  });

  it('finds the root of a member and every other member', () => {
    context.project.write('package.json', ROOT);
    context.project.write('packages/app/package.json', '{}');
    context.project.write('packages/web/package.json', '{}');

    const workspace = findWorkspace(at('packages/app'));

    expect(workspace).toMatchObject({
      project: at('packages/app'),
      root: context.project.dir,
      member: 'packages/app',
    });
    expect(workspace.dirs.sort()).toEqual(
      [context.project.dir, at('packages/app'), at('packages/web')].sort()
    );
  });

  it('lists the members when run in the root', () => {
    context.project.write('package.json', ROOT);
    context.project.write('packages/app/package.json', '{}');
    expect(findWorkspace()).toMatchObject({
      root: context.project.dir,
      member: '',
      dirs: [context.project.dir, at('packages/app')],
    });
  });

  it('counts a member without a package.json, since pici will write one', () => {
    context.project.write('package.json', ROOT);
    expect(findWorkspace(at('packages/new'))).toMatchObject({ member: 'packages/new' });
  });

  it('skips ancestors that do not include the project, as npm does', () => {
    context.project.write('package.json', { workspaces: ['apps/*'] });
    context.project.write('apps/package.json', { workspaces: ['other/*'] });
    context.project.write('apps/web/package.json', '{}');
    context.project.write('apps/web/sub/package.json', '{}');
    expect(findWorkspace(at('apps/web'))).toMatchObject({ root: context.project.dir });
    expect(findWorkspace(at('apps/web/sub'))).toMatchObject({ root: at('apps/web/sub') });
  });

  it('uses the nearest root that includes the project', () => {
    context.project.write('package.json', { workspaces: ['**'] });
    context.project.write('inner/package.json', { workspaces: ['app'] });
    expect(findWorkspace(at('inner/app'))).toMatchObject({ root: at('inner'), member: 'app' });
  });

  it('reads the backup of a root whose package.json a killed run moved aside', () => {
    context.project.write('package.json.pici.backup', `\uFEFF${JSON.stringify(ROOT)}`);
    expect(findWorkspace(at('packages/app'))).toMatchObject({ root: context.project.dir });
  });

  it('ignores an ancestor package.json that cannot be read', () => {
    context.project.write('package.json', '{ "workspaces": ');
    context.project.write('package.json.pici.backup', ROOT);
    expect(findWorkspace(at('packages/app'))).toMatchObject({ member: '' });
  });
});
