// Real npm against private registries that only Yarn's own configuration points to.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { createProject, type Project } from '../helpers/project';
import { startRegistry } from '../helpers/registry';

const CLI = path.resolve(__dirname, '../../dist/index.js');
const MAIN_TOKEN = 'main-s3cr3t';
const SCOPE_TOKEN = 'scope-s3cr3t';
let main: Awaited<ReturnType<typeof startRegistry>>;
let scoped: Awaited<ReturnType<typeof startRegistry>>;
let project: Project;
let tmp: string;

beforeAll(async () => {
  const at = (name: string, versions: string[], dependencies = {}) =>
    versions.map(version => ({ name, version, dependencies }));
  main = await startRegistry(
    [...at('lib', ['1.0.0', '1.1.0'], { deep: '^1.0.0' }), ...at('deep', ['1.0.0', '1.1.0'])],
    { token: MAIN_TOKEN }
  );
  scoped = await startRegistry(at('@scope/lib', ['1.0.0', '1.1.0'], { deep: '^1.0.0' }), {
    token: SCOPE_TOKEN,
  });
});
afterAll(async () => {
  await main.close();
  await scoped.close();
});

beforeEach(() => {
  project = createProject({
    'package.json': {
      name: 'app',
      version: '1.0.0',
      packageManager: 'yarn@4.5.0',
      dependencies: { lib: '^1.0.0', '@scope/lib': '^1.0.0' },
    },
    'yarn.lock': YARN_LOCK,
  });
  tmp = path.join(project.dir, '..', 'tmp');
  fs.mkdirSync(tmp);
  main.requests.length = 0;
  scoped.requests.length = 0;
});
afterEach(() => project.cleanup());

/**
 * Runs pici with no registry settings but the project's: none of the npm_config_* and YARN_*
 * variables of the test run (Yarn 1 sets npm_config_registry), its own home, and its own
 * temporary directory to check for leftovers.
 */
function pici(...args: string[]) {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(npm_config_|yarn_|home$|userprofile$|tmpdir$|tmp$|temp$)/i.test(name)) {
      env[name] = value;
    }
  }
  const child = spawn(process.execPath, [CLI, 'install', ...args, '--json'], {
    cwd: project.dir,
    env: {
      ...env,
      HOME: project.home,
      USERPROFILE: project.home,
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      npm_config_cache: path.join(project.dir, '..', 'cache'),
      MAIN_TOKEN,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(done =>
    child.on('close', status => done({ status, stdout, stderr }))
  );
}

/** Installs, checking that nothing is left behind and no token is shown. */
async function install(...args: string[]) {
  const before = project.snapshot();
  const result = await pici(...args);
  expect(result.status, result.stderr).toBe(0);
  expect(project.snapshot()).toEqual(before);
  expect(fs.readdirSync(tmp).filter(name => name.startsWith('pici-'))).toEqual([]);
  for (const token of [MAIN_TOKEN, SCOPE_TOKEN]) {
    expect(result.stdout + result.stderr).not.toContain(token);
  }
  return JSON.parse(result.stdout);
}

const installed = (name: string): string | undefined =>
  project.exists(`node_modules/${name}/package.json`)
    ? project.readJson(`node_modules/${name}/package.json`).version
    : undefined;

const tarballs = (registry: typeof main) => registry.requests.filter(url => url.endsWith('.tgz'));

// Converted to a Yarn 1 lock whose registry.yarnpkg.com URLs npm reads as "this version from
// the configured registry", so the locked versions come from the private registries.
const YARN_LOCK = `__metadata:
  version: 8
  cacheKey: 10c0

"@scope/lib@npm:^1.0.0":
  version: 1.0.0
  resolution: "@scope/lib@npm:1.0.0"
  dependencies:
    deep: "npm:^1.0.0"

"deep@npm:^1.0.0":
  version: 1.0.0
  resolution: "deep@npm:1.0.0"

"lib@npm:^1.0.0":
  version: 1.0.0
  resolution: "lib@npm:1.0.0"
  dependencies:
    deep: "npm:^1.0.0"
`;

describe('registries configured in .yarnrc.yml', { timeout: 60000 }, () => {
  it('serve the locked versions, a scope from its own registry, with their tokens', async () => {
    project.write(
      '.yarnrc.yml',
      `nodeLinker: node-modules\nnpmRegistryServer: "${main.url}"\nnpmAuthToken: "\${MAIN_TOKEN}"\n`
    );
    fs.writeFileSync(
      path.join(project.home, '.yarnrc.yml'),
      `npmScopes:\n  scope:\n    npmRegistryServer: "${scoped.url}"\n` +
        `    npmAuthToken: "\${SCOPE_TOKEN:-${SCOPE_TOKEN}}"\n`
    );

    const output = await install('lib', '@scope/lib');

    expect(output).toMatchObject({ ok: true, lockfile: 'yarn.lock' });
    expect([installed('lib'), installed('@scope/lib'), installed('deep')]).toEqual([
      '1.0.0',
      '1.0.0',
      '1.0.0',
    ]);
    expect(tarballs(main).sort()).toEqual(['/deep/-/deep-1.0.0.tgz', '/lib/-/lib-1.0.0.tgz']);
    expect(tarballs(scoped)).toEqual(['/@scope/lib/-/lib-1.0.0.tgz']);
  });

  it("are used with the user's own ~/.npmrc, which keeps the token", async () => {
    project.write('.yarnrc.yml', `npmRegistryServer: "${main.url}"\n`);
    const dart = main.url.replace(/^http:/, '');
    fs.writeFileSync(path.join(project.home, '.npmrc'), `${dart}:_authToken=${MAIN_TOKEN}\n`);

    await install('lib@1.1.0', '--no-lockfile');

    expect([installed('lib'), installed('deep')]).toEqual(['1.1.0', '1.1.0']);
  });

  it("lose to the project's .npmrc", async () => {
    project.write('.yarnrc.yml', 'npmRegistryServer: "http://127.0.0.1:9/"\n');
    const dart = main.url.replace(/^http:/, '');
    project.write('.npmrc', `registry=${main.url}\n${dart}:_authToken=\${MAIN_TOKEN}\n`);

    await install('lib');

    expect([installed('lib'), installed('deep')]).toEqual(['1.0.0', '1.0.0']);
  });

  it('are needed: without them npm is refused', async () => {
    project.write('.yarnrc.yml', `npmRegistryServer: "${main.url}"\n`);
    const result = await pici('lib');
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout).error.code).toBe('NPM_FAILED');
    expect(main.requests.length).toBeGreaterThan(0);
    expect(tarballs(main)).toEqual([]);
  });
});
