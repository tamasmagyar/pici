import { describe, it, expect } from 'vitest';
import { displayPath, loadLockfile } from './lockfile';
import { useProject } from '../test/helpers/in-process';

const context = useProject();
const STUB = { name: 'app', version: '1.0.0', private: true, piciTemp: true, dependencies: {} };

const NPM = {
  name: 'app',
  lockfileVersion: 3,
  packages: {
    '': {
      dependencies: { a: '^1.0.0', linked: '^1.0.0', alias: 'npm:a@^1', gone: '^1.0.0' },
      devDependencies: { '@s/b': '~2.0.0' },
    },
    'node_modules/a': { version: '1.2.3' },
    'node_modules/@s/b': { version: '2.0.9' },
    'node_modules/linked': { resolved: 'packages/linked', link: true },
    'node_modules/alias': { name: 'a', version: '1.2.3' },
    'node_modules/extra': { version: '9.0.0' },
  },
};

const YARN_1 = `# yarn lockfile v1


"@s/b@^1.0.0", "@s/b@^1.1.0":
  version "1.5.0"
  resolved "https://registry.yarnpkg.com/@s/b/-/b-1.5.0.tgz#abc"

a@^1.0.0, "a@>=1 <2":
  version "1.2.3"
  dependencies:
    version "^9.9.9"
`;

const YARN_MODERN = `__metadata:
  version: 8

"@s/b@npm:^1.0.0, @s/b@npm:^1.1.0":
  version: 1.5.0
  resolution: "@s/b@npm:1.5.0"
  dependencies:
    version: "npm:^9.9.9"
  linkType: hard

"al@npm:a@^1.0.0":
  version: 1.2.3
  resolution: "a@npm:1.2.3"

? "a@npm:^1.0.0, a@npm:^1.1.0"
:
  version: 1.2.3
  resolution: "a@npm:1.2.3"

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."

"patched@patch:patched@npm%3A1.0.0#~/.yarn/p.patch":
  version: 1.0.0
  resolution: "patched@patch:patched@npm%3A1.0.0#~/.yarn/p.patch::version=1.0.0"

"private@npm:^1.0.0":
  version: 1.0.0
  resolution: "private@npm:1.0.0::__archiveUrl=https%3A%2F%2Fexample.test%2Fp.tgz"
`;

const PNPM = `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n`;

const BUN = '{\n  "lockfileVersion": 1,\n  "workspaces": {},\n  "packages": {},\n}\n';

describe('loadLockfile', () => {
  it('finds nothing in an empty directory', () => {
    expect(loadLockfile()).toBeNull();
    expect(context.stderr).toEqual([]);
  });

  it('follows npm in preferring shrinkwrap, then package-lock, then yarn.lock', () => {
    context.project.write('yarn.lock', YARN_1);
    expect(loadLockfile()?.file).toBe('yarn.lock');
    context.project.write('package-lock.json', NPM);
    expect(loadLockfile()?.file).toBe('package-lock.json');
    context.project.write('npm-shrinkwrap.json', NPM);
    expect(loadLockfile()?.file).toBe('npm-shrinkwrap.json');
  });

  it('prefers yarn.lock if packageManager says so', () => {
    context.project.write('yarn.lock', YARN_1);
    context.project.write('package-lock.json', NPM);
    expect(loadLockfile('yarn@4.19.0')?.file).toBe('yarn.lock');
    expect(loadLockfile('npm@11.0.0')?.file).toBe('package-lock.json');
    expect(loadLockfile(42)?.file).toBe('package-lock.json');
  });

  it.each([
    ['package-lock.json', '{oops'],
    ['package-lock.json', '[]'],
    ['package-lock.json', '{"keep": "me"}'],
    ['yarn.lock', ''],
    ['yarn.lock', '<<<<<<< HEAD'],
  ])('warns about and ignores an unusable %s: %j', (file, content) => {
    context.project.write(file, content);
    expect(loadLockfile()).toBeNull();
    expect(context.stderr.join()).toContain(`Ignoring ${file}`);
  });

  it('falls back to the next lock file if the first is unusable', () => {
    context.project.write('package-lock.json', '{oops');
    context.project.write('yarn.lock', YARN_1);
    expect(loadLockfile()?.file).toBe('yarn.lock');
  });

  it('reads pnpm-lock.yaml after the others, or first if packageManager says so', () => {
    context.project.write('pnpm-lock.yaml', PNPM);
    expect(loadLockfile()?.file).toBe('pnpm-lock.yaml');
    context.project.write('yarn.lock', YARN_1);
    expect(loadLockfile()?.file).toBe('yarn.lock');
    expect(loadLockfile('pnpm@9.15.9')?.file).toBe('pnpm-lock.yaml');
    context.project.write('package-lock.json', NPM);
    expect(loadLockfile()?.file).toBe('package-lock.json');
    expect(loadLockfile('yarn@4.19.0')?.file).toBe('yarn.lock');
    expect(loadLockfile('pnpm@10.20.0')?.file).toBe('pnpm-lock.yaml');
  });

  it('falls back from an unusable pnpm-lock.yaml to the next lock file', () => {
    context.project.write('pnpm-lock.yaml', '{oops');
    context.project.write('package-lock.json', NPM);
    expect(loadLockfile('pnpm@9.15.9')?.file).toBe('package-lock.json');
    expect(context.stderr.join()).toContain('Ignoring pnpm-lock.yaml');
  });

  it('reads bun.lock after the others, or first if packageManager says so', () => {
    context.project.write('bun.lock', BUN);
    expect(loadLockfile()?.file).toBe('bun.lock');
    context.project.write('pnpm-lock.yaml', PNPM);
    expect(loadLockfile()?.file).toBe('pnpm-lock.yaml');
    expect(loadLockfile('bun@1.2.23')?.file).toBe('bun.lock');
    context.project.write('yarn.lock', YARN_1);
    context.project.write('package-lock.json', NPM);
    expect(loadLockfile()?.file).toBe('package-lock.json');
    expect(loadLockfile('bun@1.3.0')?.file).toBe('bun.lock');
    expect(loadLockfile('yarn@4.19.0')?.file).toBe('yarn.lock');
    expect(loadLockfile('pnpm@10.20.0')?.file).toBe('pnpm-lock.yaml');
    expect(loadLockfile('bunx@1.0.0')?.file).toBe('package-lock.json');
  });

  it('prefers bun.lock to bun.lockb, which it cannot read', () => {
    context.project.write('bun.lockb', '');
    expect(loadLockfile('bun@1.2.23')).toBeNull();
    expect(context.stderr.join()).toContain('bun.lockb is not supported');
    context.stderr.length = 0;
    context.project.write('bun.lock', BUN);
    expect(loadLockfile('bun@1.2.23')?.file).toBe('bun.lock');
    expect(context.stderr).toEqual([]);
  });

  it('falls back from an unusable bun.lock, then says that bun.lockb is not supported', () => {
    context.project.write('bun.lock', '{oops');
    context.project.write('bun.lockb', '');
    expect(loadLockfile('bun@1.2.23')).toBeNull();
    expect(context.stderr.join()).toContain('Ignoring bun.lock');
    expect(context.stderr.join()).toContain('bun.lockb is not supported');
    context.project.write('yarn.lock', YARN_1);
    expect(loadLockfile('bun@1.2.23')?.file).toBe('yarn.lock');
  });
});

describe('npm lock files', () => {
  const load = (content: unknown = NPM) => {
    context.project.write('package-lock.json', content);
    return loadLockfile()!;
  };

  it.each([
    ['a', '^1.0.0', '1.2.3'],
    ['@s/b', '~2.0.0', '2.0.9'],
    ['a', '^2.0.0', undefined], // package.json changed since the lock was written
    ['linked', '^1.0.0', undefined],
    ['alias', 'npm:a@^1', undefined],
    ['gone', '^1.0.0', undefined],
    ['extra', '^9.0.0', undefined], // transitive only
    ['constructor', '^1.0.0', undefined],
  ])('pins %s@%s to %s', (name, range, version) => {
    expect(load().pin(name, range)).toBe(version);
  });

  it('renders a marked copy whose root is the stub', () => {
    const rendered = JSON.parse(load().render!(STUB));
    expect(rendered).toMatchObject({ piciTemp: true, name: 'app', lockfileVersion: 3 });
    expect(rendered.packages['']).toEqual({ name: 'app', version: '1.0.0', dependencies: {} });
    expect(rendered.packages['node_modules/a']).toEqual({ version: '1.2.3' });
  });

  it('describes installed packages as they are, replacing what the lock says', () => {
    const lock = load({
      ...NPM,
      packages: {
        ...NPM.packages,
        'node_modules/a/node_modules/old': { version: '0.1.0' },
        'node_modules/ab': { version: '3.0.0' },
      },
    });
    const rendered = JSON.parse(
      lock.render!(STUB, {
        a: {
          spec: '1.5.0',
          lockEntries: {
            'node_modules/a': { version: '1.5.0' },
            'node_modules/a/node_modules/new': { version: '0.2.0' },
          },
        },
        local: { spec: '1.0.0', lockEntries: { 'node_modules/local': { version: '1.0.0' } } },
      })
    );

    expect(rendered.packages).toMatchObject({
      'node_modules/a': { version: '1.5.0' },
      'node_modules/a/node_modules/new': { version: '0.2.0' },
      'node_modules/ab': { version: '3.0.0' },
      'node_modules/local': { version: '1.0.0' },
      'node_modules/@s/b': { version: '2.0.9' },
    });
    expect(rendered.packages).not.toHaveProperty(['node_modules/a/node_modules/old']);
  });

  it('accepts version 1 locks and a byte order mark', () => {
    const lock = load('\uFEFF{"lockfileVersion":1,"dependencies":{"a":{"version":"1.0.0"}}}');
    expect(lock.pin('a', '^1.0.0')).toBeUndefined();
    expect(JSON.parse(lock.render!(STUB))).toMatchObject({
      piciTemp: true,
      dependencies: { a: { version: '1.0.0' } },
    });
  });
});

describe('npm lock files of a workspace, for a member', () => {
  const WORKSPACE = {
    name: 'root',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'root', workspaces: ['packages/*'], dependencies: { a: '^2.0.0' } },
      'node_modules/a': { version: '2.0.0' },
      'node_modules/b': { version: '1.5.0' },
      'node_modules/app': { resolved: 'packages/app', link: true },
      'node_modules/sibling': { resolved: 'packages/sibling', link: true },
      'packages/app': {
        name: 'app',
        version: '0.1.0',
        license: 'MIT',
        dependencies: { a: '^1.0.0', b: '^1.0.0', sibling: '*' },
        devDependencies: { gone: '1.0.0' },
      },
      'packages/app/node_modules/a': { version: '1.2.0' },
      'packages/app/node_modules/a/node_modules/x': { version: '1.0.0' },
    },
  };
  const MEMBER = { root: '.', member: 'packages/app' };
  const load = () => {
    context.project.write('package-lock.json', WORKSPACE);
    return loadLockfile(undefined, MEMBER)!;
  };

  it.each([
    ['a', '^1.0.0', '1.2.0'], // nested in the member
    ['b', '^1.0.0', '1.5.0'], // hoisted to the root
    ['a', '^2.0.0', undefined], // the root's range, not the member's
    ['sibling', '*', undefined],
    ['gone', '1.0.0', undefined],
  ])('pins %s@%s to %s', (name, range, version) => {
    expect(load().pin(name, range)).toBe(version);
  });

  it("replaces only the member's entry, keeping the root's", () => {
    const stub = { ...STUB, dependencies: { b: '1.5.0' } };
    const installed = {
      c: { spec: '1.0.0', lockEntries: { 'packages/app/node_modules/c': { version: '1.0.0' } } },
    };
    const rendered = JSON.parse(load().render!(stub, installed));

    expect(rendered).toMatchObject({ name: 'root', version: '1.0.0', piciTemp: true });
    expect(rendered.packages['']).toEqual(WORKSPACE.packages['']);
    expect(rendered.packages['packages/app']).toEqual({
      name: 'app',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { b: '1.5.0' },
    });
    expect(rendered.packages['packages/app/node_modules/c']).toEqual({ version: '1.0.0' });
    expect(rendered.packages['packages/app/node_modules/a']).toEqual({ version: '1.2.0' });
  });

  it('describes a member the lock does not know yet', () => {
    context.project.write('package-lock.json', { lockfileVersion: 3, packages: {} });
    const lock = loadLockfile(undefined, MEMBER)!;
    expect(lock.pin('a', '^1.0.0')).toBeUndefined();
    expect(JSON.parse(lock.render!(STUB)).packages['packages/app']).toEqual({
      name: 'app',
      version: '1.0.0',
      dependencies: {},
    });
  });

  it('is looked for in the root and named relative to the current directory', () => {
    context.project.write('root/yarn.lock', '# yarn lockfile v1\n');
    context.project.write('root/bun.lockb', '');
    const lock = loadLockfile(undefined, { root: 'root', member: 'app' })!;
    expect(lock.path).toBe(context.project.resolve('root/yarn.lock'));
    expect(displayPath(lock.path)).toBe('root/yarn.lock');

    context.project.write('root/yarn.lock', '');
    expect(loadLockfile(undefined, { root: 'root' })).toBeNull();
    expect(context.stderr.join()).toContain('Ignoring root/yarn.lock');
    expect(context.stderr.join()).toContain('bun.lockb is not supported');
  });
});

describe('Yarn lock files', () => {
  const load = (content: string) => {
    context.project.write('yarn.lock', content);
    return loadLockfile()!;
  };

  it.each([
    ['1', YARN_1, '@s/b', '^1.1.0', '1.5.0'],
    ['1', YARN_1, 'a', '>=1 <2', '1.2.3'],
    ['1', YARN_1, 'a', '^3.0.0', undefined],
    ['2+', YARN_MODERN, '@s/b', '^1.1.0', '1.5.0'],
    ['2+', YARN_MODERN, 'a', '^1.0.0', '1.2.3'],
    ['2+', YARN_MODERN, 'a', '^1.1.0', '1.2.3'],
    ['2+', YARN_MODERN, 'al', 'npm:a@^1.0.0', undefined],
    ['2+', YARN_MODERN, 'a', '^3.0.0', undefined],
  ])('version %s pins %s', (_version, content, name, range, expected) => {
    expect(load(content).pin(name, range)).toBe(expected);
  });

  it('reads Windows line endings', () => {
    expect(load(YARN_1.replace(/\n/g, '\r\n')).pin('a', '^1.0.0')).toBe('1.2.3');
    expect(load(YARN_MODERN.replace(/\n/g, '\r\n')).pin('a', '^1.0.0')).toBe('1.2.3');
  });

  it('passes Yarn 1 locks to npm as they are, with a marker', () => {
    expect(load(YARN_1).render!(STUB)).toBe(`# pici-temp\n${YARN_1}`);
  });

  it('converts Yarn 2+ locks, leaving out what npm cannot use', () => {
    expect(load(YARN_MODERN).render!(STUB)).toBe(`# pici-temp
# yarn lockfile v1


"@s/b@^1.0.0", "@s/b@^1.1.0":
  version "1.5.0"
  resolved "https://registry.yarnpkg.com/@s/b/-/b-1.5.0.tgz"

"al@npm:a@^1.0.0":
  version "1.2.3"
  resolved "https://registry.yarnpkg.com/a/-/a-1.2.3.tgz"

"a@^1.0.0", "a@^1.1.0":
  version "1.2.3"
  resolved "https://registry.yarnpkg.com/a/-/a-1.2.3.tgz"
`);
  });
});
