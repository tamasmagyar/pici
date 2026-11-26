import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadLockfile } from './lockfile';
import { parseJsonc } from './bun-lock';
import { useProject } from '../test/helpers/in-process';

const context = useProject();

/*
 * Written by real Bun for the same package.json, 1.1.45 with --save-text-lockfile
 * (lockfileVersion 0), 1.2.23 (1) and 1.4.5 (2):
 *
 *   "dependencies": {
 *     "debug": "2.6.9", "ms": "^2.1.3", "@hapi/topo": "^5.1.0", "my-ms": "npm:ms@2.1.2",
 *     "is-number": "github:jonschlinkert/is-number#7.0.0",
 *     "left-pad": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
 *     "local-pkg": "file:./local-pkg"
 *   },
 *   "devDependencies": { "is-odd": "~3.0.1" },
 *   "optionalDependencies": { "is-even": "1.0.0" },
 *   "peerDependencies": { "once": "^1.4.0" }
 *
 * local-pkg depends on ms ^2.1.0. The workspace locks are of a root that depends on
 * ms ^2.1.3 and overrides wrappy, with members @me/a (packages/a: ms 2.0.0, once ^1.4.0,
 * @me/b workspace:*) and @me/b (packages/b: debug ^4.3.0, dev ms 2.1.1).
 */
const fixture = (name: string) =>
  fs.readFileSync(path.resolve(__dirname, '../test/fixtures/bun', name), 'utf-8');
const VERSIONS = [
  ['1.1', fixture('single-1.1.lock')],
  ['1.2', fixture('single-1.2.lock')],
  ['1.4', fixture('single-1.4.lock')],
];

const load = (content: string, member = '') => {
  context.project.write('bun.lock', content);
  return loadLockfile('bun@1.2.23', { member })!;
};

/** The blocks of the Yarn 1 lock that npm gets, by their keys, without the integrity. */
function rendered(content: string, member = ''): Record<string, string> {
  const header = '# pici-temp\n# yarn lockfile v1\n\n\n';
  const text = load(content, member).render!({});
  expect(text.startsWith(header)).toBe(true);
  return Object.fromEntries(
    text
      .slice(header.length)
      .split('\n\n')
      .filter(Boolean)
      .map(block => {
        const [keys, version] = block.split('\n');
        return [keys.slice(0, -1), version.trim()];
      })
  );
}

describe.each(VERSIONS)('bun.lock written by Bun %s', (_version, content) => {
  it.each([
    ['debug', '2.6.9', '2.6.9'],
    ['ms', '^2.1.3', '2.1.3'],
    ['@hapi/topo', '^5.1.0', '5.1.0'],
    ['is-odd', '~3.0.1', '3.0.1'], // devDependencies
    ['is-even', '1.0.0', '1.0.0'], // optionalDependencies
    ['once', '^1.4.0', '1.4.0'], // peerDependencies, which Bun installs
    ['my-ms', 'npm:ms@2.1.2', undefined],
    ['is-number', 'github:jonschlinkert/is-number#7.0.0', undefined],
    ['left-pad', 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', undefined],
    ['local-pkg', 'file:./local-pkg', undefined],
    ['ms', '^2.0.0', undefined], // package.json changed since the lock was written
    ['wrappy', '1', undefined], // transitive only
    ['constructor', '^1.0.0', undefined],
  ])('pins %s@%s to %s', (name, range, expected) => {
    expect(load(content).pin(name, range)).toBe(expected);
  });

  it('is read as a Bun lock that npm gets as a yarn.lock', () => {
    expect(load(content)).toMatchObject({
      file: 'bun.lock',
      manager: 'bun',
      renderAs: 'yarn.lock',
    });
  });

  it('gives npm every range with the version it resolved to, nested ones included', () => {
    expect(rendered(content)).toEqual({
      '"@hapi/topo@^5.1.0"': 'version "5.1.0"',
      '"@hapi/hoek@^9.0.0"': 'version "9.3.0"',
      '"debug@2.6.9"': 'version "2.6.9"',
      '"ms@2.0.0"': 'version "2.0.0"', // debug/ms
      '"ms@^2.1.3", "ms@^2.1.0"': 'version "2.1.3"', // the second from local-pkg
      '"my-ms@npm:ms@2.1.2"': 'version "2.1.2"',
      '"is-odd@~3.0.1"': 'version "3.0.1"',
      '"is-odd@^0.1.2"': 'version "0.1.2"', // is-even/is-odd
      '"is-number@^6.0.0"': 'version "6.0.0"', // is-odd/is-number
      '"is-number@^3.0.0"': 'version "3.0.0"', // is-even/is-odd/is-number
      '"is-even@1.0.0"': 'version "1.0.0"',
      '"is-buffer@^1.1.5"': 'version "1.1.6"',
      '"kind-of@^3.0.2"': 'version "3.2.2"',
      '"once@^1.4.0"': 'version "1.4.0"',
      '"wrappy@1"': 'version "1.0.2"',
    });
  });

  it('takes the tarball from the configured registry and checks its integrity', () => {
    expect(load(content).render!({})).toContain(
      '"debug@2.6.9":\n  version "2.6.9"\n' +
        '  resolved "https://registry.yarnpkg.com/debug/-/debug-2.6.9.tgz"\n' +
        '  integrity sha512-bC7ElrdJaJnPbAP+1EotYvqZsb3ecl5wi6Bfi6BJTUcNowp6cvspg0jXznRTKDjm/E7AdgFBVeAPVMNcKGsHMA==\n'
    );
    expect(load(content).render!({})).toContain(
      '"@hapi/hoek@^9.0.0":\n  version "9.3.0"\n' +
        '  resolved "https://registry.yarnpkg.com/@hapi/hoek/-/hoek-9.3.0.tgz"\n'
    );
  });
});

describe.each([
  ['1.2', fixture('workspace-1.2.lock')],
  ['1.4', fixture('workspace-1.4.lock')],
])('bun.lock of a workspace, written by Bun %s', (_version, content) => {
  it.each([
    ['', 'ms', '^2.1.3', '2.1.3'],
    ['', 'ms', '2.0.0', undefined], // the member's range, not the root's
    ['packages/a', 'ms', '2.0.0', '2.0.0'], // nested in the member
    ['packages/a', 'once', '^1.4.0', '1.4.0'], // hoisted to the root
    ['packages/a', 'ms', '^2.1.3', undefined],
    ['packages/a', '@me/b', 'workspace:*', undefined],
    ['packages/b', 'debug', '^4.3.0', '4.4.3'],
    ['packages/b', 'ms', '2.1.1', '2.1.1'],
    ['packages/missing', 'ms', '^2.1.3', undefined],
  ])('in %j pins %s@%s to %s', (member, name, range, expected) => {
    expect(load(content, member).pin(name, range)).toBe(expected);
  });

  it('gives npm the ranges of every workspace and of what they depend on', () => {
    expect(rendered(content, 'packages/a')).toEqual({
      '"ms@^2.1.3"': 'version "2.1.3"',
      '"ms@2.0.0"': 'version "2.0.0"',
      '"ms@2.1.1"': 'version "2.1.1"',
      '"once@^1.4.0"': 'version "1.4.0"',
      '"debug@^4.3.0"': 'version "4.4.3"',
      '"wrappy@1"': 'version "1.0.1"', // overridden
    });
  });
});

describe('bun.lock entries', () => {
  const lock = (packages: Record<string, unknown>, dependencies: Record<string, string>) =>
    JSON.stringify({ lockfileVersion: 1, workspaces: { '': { dependencies } }, packages });

  it('are found nested in scoped packages', () => {
    const content = lock(
      {
        '@s/a': ['@s/a@1.0.0', '', { dependencies: { '@s/b': '^2.0.0', c: '^1.0.0' } }],
        '@s/b': ['@s/b@1.0.0', '', {}],
        c: ['c@1.0.0', '', {}],
        '@s/a/@s/b': ['@s/b@2.1.0', '', { dependencies: { c: '^2.0.0' } }],
        '@s/a/@s/b/c': ['c@2.0.0', '', {}],
      },
      { '@s/a': '^1.0.0', '@s/b': '^1.0.0' }
    );
    expect(rendered(content)).toEqual({
      '"@s/a@^1.0.0"': 'version "1.0.0"',
      '"@s/b@^1.0.0"': 'version "1.0.0"',
      '"@s/b@^2.0.0"': 'version "2.1.0"',
      '"c@^1.0.0"': 'version "1.0.0"',
      '"c@^2.0.0"': 'version "2.0.0"',
    });
  });

  it('leave out what npm cannot take from the registry or that is not what was asked for', () => {
    const content = lock(
      {
        a: ['a@1.0.0', '', { dependencies: { b: '^1.0.0', w: '*', bad: 1 } }, 'sha1-x y'],
        b: ['other@1.0.0', '', {}], // not b
        w: ['w@workspace:packages/w'],
        quoted: ['quoted@1.0.0', '', {}],
        git: ['git@git+https://example.test/g.git#abc', {}, 'g'],
        broken: 'not an entry',
        empty: [],
        pre: ['pre@1.0.0-rc.1', 'https://registry.example.test/pre.tgz', {}, 'sha512-abc='],
      },
      {
        a: '^1.0.0',
        gone: '^1.0.0',
        quoted: '"1"',
        git: 'git+https://example.test/g.git',
        pre: '^1.0.0-rc',
      }
    );
    expect(load(content).pin('a', '^1.0.0')).toBe('1.0.0');
    expect(load(content).pin('gone', '^1.0.0')).toBeUndefined();
    expect(load(content).pin('broken', '^1.0.0')).toBeUndefined();
    expect(load(content).render!({})).toBe(
      '# pici-temp\n# yarn lockfile v1\n\n\n' +
        '"a@^1.0.0":\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/a/-/a-1.0.0.tgz"\n\n' +
        '"pre@^1.0.0-rc":\n  version "1.0.0-rc.1"\n' +
        '  resolved "https://registry.yarnpkg.com/pre/-/pre-1.0.0-rc.1.tgz"\n' +
        '  integrity sha512-abc=\n'
    );
  });

  it('may be missing altogether', () => {
    const lock = load('{"lockfileVersion": 1}');
    expect(lock.pin('a', '^1.0.0')).toBeUndefined();
    expect(lock.render!({})).toBe('# pici-temp\n# yarn lockfile v1\n\n\n');
  });

  it('are read with a byte order mark and Windows line endings', () => {
    const content = `\uFEFF${fixture('single-1.2.lock').replace(/\n/g, '\r\n')}`;
    expect(load(content).pin('debug', '2.6.9')).toBe('2.6.9');
  });

  it.each(['', '{oops', '[]', '{"packages": {}}', '{"lockfileVersion": "1"}'])(
    'are not read from an unusable bun.lock: %j',
    content => {
      context.project.write('bun.lock', content);
      expect(loadLockfile()).toBeNull();
      expect(context.stderr.join()).toContain('Ignoring bun.lock');
    }
  );
});

describe('parseJsonc', () => {
  it.each([
    ['{"a": [1, 2,], "b": {"c": 3,},}', { a: [1, 2], b: { c: 3 } }],
    ['{"a": 1, // one\n /* two, */ }', { a: 1 }],
    ['// header\n{"a": 1}', { a: 1 }],
    ['{"a": 1} // end', { a: 1 }],
    ['{"a": "// not, a comment },", "b": "\\",]"}', { a: '// not, a comment },', b: '",]' }],
    ['{"a": "\\\\", "b": "/*"}', { a: '\\', b: '/*' }],
    ['[]', []],
  ])('reads %j', (text, expected) => {
    expect(parseJsonc(text)).toEqual(expected);
  });

  it.each(['{"a": 1,,}', '[,]', '{"a": 1},', '{"a": /* open', '{"a": "open'])(
    'rejects %j',
    text => {
      expect(() => parseJsonc(text)).toThrow();
    }
  );
});
