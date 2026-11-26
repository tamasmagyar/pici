#!/usr/bin/env node
// Runs the built CLI (dist/index.js) the way users do, with the Node that runs this script and
// the npm on PATH. It needs no dependencies, so it also runs on Node versions that the test
// toolchain does not support. CI uses it to check the oldest Node in package.json "engines".
//
//   yarn build && node scripts/smoke.mjs
//   PATH=/path/to/node-v16/bin:$PATH node scripts/smoke.mjs    # that Node and its npm
//
// Everything happens offline in a temporary directory, with local file: packages.
import { spawn, spawnSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'dist', 'index.js');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));

if (!fs.existsSync(cli)) {
  console.error(`${cli} not found. Run 'yarn build' first.`);
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pici-smoke-'));
const dir = path.join(tmp, 'project');
const npmVersion = spawnSync('npm', ['--version'], {
  encoding: 'utf-8',
  shell: process.platform === 'win32',
}).stdout;
console.log(
  `Node ${process.version}, npm ${(npmVersion || 'not found').trim()}, engines ${JSON.stringify(manifest.engines)}`
);

const write = (file, content) => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    typeof content === 'string' ? content : JSON.stringify(content, null, 2)
  );
};
const read = file => fs.readFileSync(path.join(dir, file), 'utf-8');
const installed = name => fs.existsSync(path.join(dir, 'node_modules', name, 'package.json'));

write('vendor/a/package.json', { name: 'pkg-a', version: '1.0.0' });
write('vendor/b/package.json', { name: 'pkg-b', version: '1.0.0' });
write('package.json', {
  name: 'smoke',
  version: '1.0.0',
  dependencies: { 'pkg-a': 'file:vendor/a' },
  devDependencies: { 'pkg-b': 'file:vendor/b' },
});
write('package-lock.json', {
  name: 'smoke',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': {
      name: 'smoke',
      version: '1.0.0',
      dependencies: { 'pkg-a': 'file:vendor/a' },
      devDependencies: { 'pkg-b': 'file:vendor/b' },
    },
    'node_modules/pkg-a': { resolved: 'vendor/a', link: true },
    'node_modules/pkg-b': { resolved: 'vendor/b', link: true },
    'vendor/a': { name: 'pkg-a', version: '1.0.0' },
    'vendor/b': { name: 'pkg-b', version: '1.0.0', dev: true },
  },
});
const originals = {
  'package.json': read('package.json'),
  'package-lock.json': read('package-lock.json'),
};

const env = {
  ...process.env,
  npm_config_offline: 'true',
  npm_config_cache: path.join(tmp, 'cache'),
  npm_config_update_notifier: 'false',
};

function pici(...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: 'utf-8' });
}

/** Runs pici with --json and returns the parsed result. */
function json(expectedStatus, ...args) {
  const result = pici(...args, '--json');
  assert.equal(result.status, expectedStatus, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, expectedStatus === 0, result.stdout);
  return output;
}

function assertOriginals() {
  for (const [file, content] of Object.entries(originals)) {
    assert.equal(read(file), content, `${file} changed`);
  }
}

/** Starts an install with a stand-in npm that never finishes, then sends `signal` to pici. */
async function interrupt(signal) {
  const bin = path.join(tmp, 'hanging-npm');
  const ready = path.join(tmp, 'npm-started');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho started > "${ready}"\nexec sleep 60\n`, {
    mode: 0o755,
  });
  const child = spawn(process.execPath, [cli, 'install', 'pkg-a', '--json'], {
    cwd: dir,
    env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` },
  });
  let stdout = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.resume();
  const exited = new Promise(resolve => child.on('close', code => resolve(code)));
  for (let waited = 0; !fs.existsSync(ready); waited += 50) {
    if (waited >= 20000) {
      child.kill('SIGKILL');
      throw new Error('npm stand-in did not start');
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  child.kill(signal);
  const code = await exited;
  fs.rmSync(ready, { force: true });
  return { code, output: JSON.parse(stdout) };
}

const steps = [
  [
    '--version prints the version',
    () => {
      const result = pici('--version');
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), manifest.version);
    },
  ],
  [
    '--help prints usage',
    () => {
      const result = pici('--help');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout + result.stderr, /Usage:/);
    },
  ],
  [
    'install --dry-run changes nothing',
    () => {
      const output = json(0, 'install', 'pkg-a', '--dry-run');
      assert.deepEqual(output.packages, [{ name: 'pkg-a', version: 'file:vendor/a' }]);
      assert.equal(output.lockfile, 'package-lock.json');
      assert.ok(!fs.existsSync(path.join(dir, 'node_modules')));
      assertOriginals();
    },
  ],
  [
    'install runs npm and restores the originals',
    () => {
      json(0, 'install', 'pkg-a');
      assert.ok(installed('pkg-a'), 'pkg-a not installed');
      assert.ok(!installed('pkg-b'), 'pkg-b installed');
      assertOriginals();
    },
  ],
  [
    'add writes a custom file',
    () => {
      const output = json(0, 'add', 'pkg-b');
      assert.equal(output.file, 'package.custom.json');
      assert.deepEqual(JSON.parse(read('package.custom.json')), { dependencies: { 'pkg-b': '' } });
    },
  ],
  [
    'install from the custom file keeps installed packages',
    () => {
      json(0, 'install');
      assert.ok(installed('pkg-a') && installed('pkg-b'), 'pkg-a or pkg-b missing');
      assertOriginals();
    },
  ],
  [
    'errors are reported as JSON',
    () => {
      const output = json(1, 'install', 'missing');
      assert.equal(output.error.code, 'PACKAGE_NOT_FOUND');
    },
  ],
  [
    'restore recovers from a killed run',
    () => {
      fs.renameSync(path.join(dir, 'package.json'), path.join(dir, 'package.json.pici.backup'));
      write('package.json', { name: 'pici-temp', piciTemp: true });
      assert.equal(json(1, 'install', 'pkg-a').error.code, 'RESTORE_REQUIRED');
      assert.deepEqual(json(0, 'restore').restored, ['package.json']);
      assertOriginals();
    },
  ],
];
if (process.platform !== 'win32') {
  steps.push([
    'SIGTERM stops npm and restores the originals',
    async () => {
      const { code, output } = await interrupt('SIGTERM');
      assert.equal(code, 143);
      assert.equal(output.error.code, 'INTERRUPTED');
      assertOriginals();
    },
  ]);
}

let failed = 0;
for (const [name, step] of steps) {
  try {
    await step();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed++;
    console.log(`not ok - ${name}\n${String(error && error.stack ? error.stack : error)}`);
  }
}

if (failed > 0) {
  console.log(`${failed} of ${steps.length} failed; project left in ${dir}`);
  process.exitCode = 1;
} else {
  console.log(`all ${steps.length} passed`);
  fs.rmSync(tmp, { recursive: true, force: true });
}
