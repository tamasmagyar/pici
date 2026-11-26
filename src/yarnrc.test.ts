import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  detectYarn,
  parseYarnrc,
  readRegistrySettings,
  replaceEnvVariables,
  translateYarnSettings,
} from './yarnrc';
import { parseYaml } from './yaml';
import { useProject } from '../test/helpers/in-process';

const context = useProject();
const MODERN_LOCK = '__metadata:\n  version: 8\n';
const SECRET = 'npm_s3cr3t';

const warnings = () => context.stderr.join('\n');
const translate = (lines: string[], env: NodeJS.ProcessEnv = {}) =>
  Object.fromEntries(translateYarnSettings(parseYaml(lines.join('\n')).data, env));

describe('replaceEnvVariables', () => {
  const env = { SET: 'value', EMPTY: '', OTHER: 'other' };

  it.each([
    ['plain', 'plain'],
    ['${SET}', 'value'],
    ['a-${SET}-b', 'a-value-b'],
    ['${EMPTY}', ''],
    ['${UNSET:-fallback}', 'fallback'],
    ['${EMPTY:-fallback}', 'fallback'],
    ['${SET:-fallback}', 'value'],
    ['${UNSET-fallback}', 'fallback'],
    ['${EMPTY-fallback}', ''],
    ['${UNSET:-${OTHER}}', 'other'],
    ['${SET:-${UNSET}}', 'value'],
    ['${UNSET:-}', ''],
    ['\\${SET}', '${SET}'],
    ['a\\}b\\\\c', 'a}b\\c'],
    ['}', '}'],
    ['${SET:-unterminated', 'value'],
    ['${SET:-a}-${UNSET:-b}-${OTHER}', 'value-b-other'],
  ])('turns %s into %j', (input, expected) => {
    expect(replaceEnvVariables(input, env)).toBe(expected);
  });

  it('names a variable that is not set', () => {
    expect(() => replaceEnvVariables('${MISSING}', env)).toThrow(
      'environment variable MISSING is not set'
    );
  });

  it('rejects invalid syntax', () => {
    expect(() => replaceEnvVariables('${1}', env)).toThrow('invalid ${...} syntax');
  });
});

describe('translateYarnSettings', () => {
  it('sets the registry and its token', () => {
    expect(
      translate(['npmRegistryServer: "https://npm.example.com/"', `npmAuthToken: ${SECRET}`])
    ).toEqual({
      registry: 'https://npm.example.com/',
      '//npm.example.com/:_authToken': SECRET,
    });
  });

  it("gives a token without a registry to Yarn's and npm's default one", () => {
    expect(translate(['npmAuthToken: "${TOKEN}"'], { TOKEN: SECRET })).toEqual({
      '//registry.yarnpkg.com/:_authToken': SECRET,
      '//registry.npmjs.org/:_authToken': SECRET,
    });
  });

  it('gives each scope its registry and the credentials Yarn would use for it', () => {
    const npm = translate([
      'npmRegistryServer: https://main.example.com/npm',
      'npmAuthToken: main-token',
      'npmScopes:',
      '  own:',
      '    npmRegistryServer: https://own.example.com',
      '    npmAuthToken: own-token',
      '  "@listed":',
      '    npmRegistryServer: http://listed.example.com:8080/path/',
      '  fallback:',
      '    npmRegistryServer: https://fallback.example.com',
      '  same:',
      '    npmAlwaysAuth: true',
      'npmRegistries:',
      '  "//listed.example.com:8080/path":',
      '    npmAuthIdent: user:pass',
    ]);
    expect(npm).toEqual({
      registry: 'https://main.example.com/npm/',
      '@own:registry': 'https://own.example.com/',
      '@listed:registry': 'http://listed.example.com:8080/path/',
      '@fallback:registry': 'https://fallback.example.com/',
      '//main.example.com/npm/:_authToken': 'main-token',
      '//own.example.com/:_authToken': 'own-token',
      '//listed.example.com:8080/path/:_auth': Buffer.from('user:pass').toString('base64'),
      '//fallback.example.com/:_authToken': 'main-token',
    });
  });

  it('lets an entry in npmRegistries without credentials stop the top-level ones', () => {
    const npm = translate([
      'npmRegistryServer: https://public.example.com',
      'npmAuthToken: top-token',
      'npmRegistries:',
      '  https://public.example.com/:',
      '    npmAlwaysAuth: false',
    ]);
    expect(npm).toEqual({ registry: 'https://public.example.com/' });
  });

  it('keeps an npmAuthIdent that is already encoded', () => {
    expect(translate(['npmAuthIdent: dXNlcjpwYXNz'])).toMatchObject({
      '//registry.npmjs.org/:_auth': 'dXNlcjpwYXNz',
    });
  });

  it('lets a scope token win over the top-level one on a shared registry', () => {
    const npm = translate([
      'npmAuthToken: top-token',
      'npmScopes:',
      '  org:',
      '    npmAuthToken: org-token',
    ]);
    expect(npm['//registry.npmjs.org/:_authToken']).toBe('org-token');
  });

  it('translates the network settings', () => {
    const npm = translate([
      'httpProxy: http://proxy:3128',
      'httpsProxy: http://proxy:3129',
      'caFilePath: certs/ca.pem',
      'enableStrictSsl: 0',
    ]);
    expect(npm).toEqual({
      proxy: 'http://proxy:3128',
      'https-proxy': 'http://proxy:3129',
      cafile: path.resolve('certs/ca.pem'),
      'strict-ssl': 'false',
    });
    expect(translate(['enableStrictSsl: "true"'])).toEqual({ 'strict-ssl': 'true' });
  });

  it('warns about and ignores what it cannot use, never showing a value', () => {
    const npm = translate([
      `npmRegistryServer: ftp://${SECRET}@example.com`,
      'npmAuthToken: ${NOT_SET}',
      'npmAuthIdent:',
      '  nested: map',
      'enableStrictSsl: sometimes',
      `npmScopes: ${SECRET}`,
      'npmRegistries:',
      '  "not a url":',
      '    npmAuthToken: x',
      `  "https://example.com": ${SECRET}`,
    ]);
    expect(npm).toEqual({});
    expect(warnings()).toContain('npmRegistryServer: not an http or https URL');
    expect(warnings()).toContain('npmAuthToken: environment variable NOT_SET is not set');
    expect(warnings()).toContain('npmAuthIdent: expected a single value');
    expect(warnings()).toContain('enableStrictSsl: expected true or false');
    expect(warnings()).toContain('npmScopes: expected a mapping');
    expect(warnings()).toContain('npmRegistries["https://example.com"]: expected a mapping');
    expect(warnings()).toContain('npmRegistries["not a url"]: not an http or https URL');
    expect(warnings()).not.toContain(SECRET);
  });

  it('ignores a scope that is not a mapping', () => {
    expect(translate(['npmScopes:', '  org: oops'])).toEqual({});
    expect(warnings()).toContain('npmScopes.org: expected a mapping');
  });
});

describe('detectYarn', () => {
  const detect = () => detectYarn(context.project.dir);

  it.each([
    [{ 'package.json': { packageManager: 'yarn@4.5.0' } }, 4],
    [{ 'package.json': { packageManager: 'yarn@1.22.22' }, 'yarn.lock': MODERN_LOCK }, 1],
    [{ 'package.json': { packageManager: 'npm@10.0.0' }, 'yarn.lock': MODERN_LOCK }, undefined],
    [{ 'package.json': {}, 'yarn.lock': MODERN_LOCK }, 2],
    [{ 'package.json': {}, 'yarn.lock': '# yarn lockfile v1\n' }, 1],
    [{ 'package.json': '{ not json', 'yarn.lock': MODERN_LOCK }, 2],
    [{ 'package.json': {}, 'package-lock.json': '{}' }, undefined],
  ])('detects %j as Yarn %s', (files, expected) => {
    Object.entries(files).forEach(([name, content]) => context.project.write(name, content));
    expect(detect()).toBe(expected);
  });

  it('looks in the directories above, as from a workspace member', () => {
    context.project.write('package.json', { packageManager: 'yarn@3.6.0' });
    context.project.write('packages/member/package.json', { name: 'member' });
    expect(detectYarn(context.project.resolve('packages/member'))).toBe(3);
  });
});

describe('readRegistrySettings', () => {
  const home = (name: string, content: string) =>
    fs.writeFileSync(path.join(context.project.home, name), content);
  const read = () => readRegistrySettings();
  const settingsOf = () => Object.fromEntries(read()?.settings || []);

  describe('in a Yarn 2+ project', () => {
    beforeEach(() => {
      context.project.write('package.json', { name: 'app' });
      context.project.write('yarn.lock', MODERN_LOCK);
    });

    it('reads nothing without settings', () => {
      context.project.write('.yarnrc.yml', 'nodeLinker: node-modules\n');
      expect(read()).toBeUndefined();
    });

    it('reads the project file and names it', () => {
      context.project.write('.yarnrc.yml', 'npmRegistryServer: https://npm.example.com\n');
      expect(read()).toEqual({
        sources: [context.project.resolve('.yarnrc.yml')],
        settings: [['registry', 'https://npm.example.com/']],
      });
    });

    it('merges the home file and those above, the closest winning', () => {
      home(
        '.yarnrc.yml',
        'npmRegistryServer: https://home.example.com\nnpmScopes:\n  a:\n    npmAuthToken: home-a\n'
      );
      fs.writeFileSync(
        path.join(context.project.dir, '..', '.yarnrc.yml'),
        'npmScopes:\n  a:\n    npmRegistryServer: https://parent.example.com\n  b:\n' +
          '    npmRegistryServer: https://b.example.com\n'
      );
      context.project.write(
        '.yarnrc.yml',
        'npmScopes:\n  b:\n    npmRegistryServer: https://project.example.com\n'
      );
      expect(settingsOf()).toEqual({
        registry: 'https://home.example.com/',
        '@a:registry': 'https://parent.example.com/',
        '@b:registry': 'https://project.example.com/',
        '//parent.example.com/:_authToken': 'home-a',
      });
      expect(read()?.sources).toEqual([
        path.join(context.project.home, '.yarnrc.yml'),
        path.join(context.project.dir, '..', '.yarnrc.yml'),
        context.project.resolve('.yarnrc.yml'),
      ]);
    });

    it('reads the file YARN_RC_FILENAME names, and YARN_* variables over it', () => {
      context.project.write('.yarnrc.yml', 'npmRegistryServer: https://ignored.example.com\n');
      context.project.write('custom.yml', 'npmRegistryServer: https://custom.example.com\n');
      process.env.yarn_rc_filename = 'custom.yml';
      expect(settingsOf()).toEqual({ registry: 'https://custom.example.com/' });

      process.env.YARN_NPM_REGISTRY_SERVER = 'https://env.example.com';
      process.env.YARN_NPM_AUTH_TOKEN = SECRET;
      process.env.YARN_ENABLE_TELEMETRY = '0';
      expect(settingsOf()).toEqual({
        registry: 'https://env.example.com/',
        '//env.example.com/:_authToken': SECRET,
      });
      expect(read()?.sources).toEqual([context.project.resolve('custom.yml'), 'YARN_* variables']);
    });

    it('warns about unsupported content only in the settings it uses', () => {
      context.project.write(
        '.yarnrc.yml',
        [
          'plugins:',
          '  - path: plugin.cjs',
          'packageExtensions:',
          '  "a@*":',
          '    peerDependencies: { b: "*" }',
          'npmScopes:',
          `  org: [${SECRET}]`,
          'npmRegistryServer: https://npm.example.com',
        ].join('\n')
      );
      expect(settingsOf()).toEqual({ registry: 'https://npm.example.com/' });
      expect(context.stderr).toEqual([
        expect.stringContaining(
          `Ignoring line 7 of ${context.project.resolve('.yarnrc.yml')}: lists and inline`
        ),
      ]);
      expect(warnings()).not.toContain(SECRET);
    });

    it('warns and carries on if a file cannot be read', () => {
      fs.mkdirSync(context.project.resolve('.yarnrc.yml'));
      context.project.write('package.json', { packageManager: 'yarn@4.0.0' });
      expect(read()).toBeUndefined();
      process.env.YARN_RC_FILENAME = '.yarnrc.yml';
      home('.yarnrc.yml', '');
      fs.chmodSync(path.join(context.project.home, '.yarnrc.yml'), 0);
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        expect(read()).toBeUndefined();
        expect(warnings()).toContain('Ignoring the Yarn registry settings: EACCES');
      }
    });
  });

  it('reads nothing outside of Yarn projects', () => {
    context.project.write('package.json', { name: 'app' });
    context.project.write('.yarnrc.yml', 'npmRegistryServer: https://npm.example.com\n');
    context.project.write('.yarnrc', 'registry "https://npm.example.com"\n');
    expect(read()).toBeUndefined();
  });

  describe('in a Yarn 1 project', () => {
    beforeEach(() => {
      context.project.write('package.json', { packageManager: 'yarn@1.22.22' });
    });

    it('reads the registries of .yarnrc, the project winning over home and parents', () => {
      home('.yarnrc', 'registry "https://home.example.com"\n"@a:registry" "https://a.example.com"');
      fs.writeFileSync(
        path.join(context.project.dir, '..', '.yarnrc'),
        '"@a:registry" https://parent.example.com\n@b:registry "https://b.example.com/"\n'
      );
      context.project.write(
        '.yarnrc',
        '\uFEFF# comment\nregistry "https://project.example.com/"\nyarn-path ".yarn/yarn.js"\n'
      );
      expect(read()).toEqual({
        sources: [
          context.project.resolve('.yarnrc'),
          path.join(context.project.home, '.yarnrc'),
          path.join(context.project.dir, '..', '.yarnrc'),
        ],
        settings: [
          ['registry', 'https://project.example.com/'],
          ['@a:registry', 'https://a.example.com/'],
          ['@b:registry', 'https://b.example.com/'],
        ],
      });
    });

    it('reads nothing without a .yarnrc', () => {
      expect(read()).toBeUndefined();
    });
  });
});

describe('parseYarnrc', () => {
  it('ignores what it does not understand', () => {
    expect(
      parseYarnrc('registry "unterminated\nregistry "\\q"\nregistry ftp://x\n"registry"\n')
    ).toEqual([]);
  });
});
