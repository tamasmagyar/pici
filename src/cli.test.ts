import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import { parseArgs, run, main, getVersion, HELP_TEXT } from './cli';
import { DEFAULT_FIELDS, NPM_INSTALL_ARGS } from './constants';
import { useProject } from '../test/helpers/in-process';

const context = useProject();
const usage = expect.objectContaining({ code: 'USAGE', exitCode: 2 });
const MAIN = { dependencies: { foo: '1.2.3', bar: '2.0.0' }, devDependencies: { dev: '3' } };

beforeEach(() => {
  context.project.write('package.json', MAIN);
});

const installed = () =>
  context.project.npmCalls().map(call => JSON.parse(call.files['package.json']).dependencies);

/** Runs with --json and returns the single object printed to stdout. */
async function runJson(...args: string[]) {
  // First, since anything after `--` belongs to npm.
  const code = await run(['--json', ...args]);
  expect(context.stdout).toHaveLength(1);
  return { code, output: JSON.parse(context.stdout.pop()!) };
}

describe('parseArgs', () => {
  it('has defaults', () => {
    expect(parseArgs([])).toEqual({
      command: 'help',
      operands: [],
      fields: DEFAULT_FIELDS,
      json: false,
      dryRun: false,
      useLockfile: true,
      npmArgs: [],
    });
  });

  it.each([
    [['install'], 'install', []],
    [['install', 'a', 'b'], 'install', ['a', 'b']],
    [['custom.json'], 'install', ['custom.json']],
    [['add', 'a', 'c.json'], 'add', ['a', 'c.json']],
    [['restore'], 'restore', []],
    [['help'], 'help', []],
    [['-h'], 'help', []],
    [['install', '--help'], 'help', []],
    [['--version'], 'version', []],
    [['-v'], 'version', []],
    [['--help', '--version'], 'help', []],
    [['--version', '--help'], 'help', []],
    [['--dry-run'], 'help', []],
    [[''], 'help', []],
  ])('parses %j', (args, command, operands) => {
    expect(parseArgs(args)).toMatchObject({ command, operands });
  });

  it('accepts options anywhere', () => {
    expect(parseArgs(['--json', 'install', '--dry-run', 'a'])).toMatchObject({
      command: 'install',
      operands: ['a'],
      json: true,
      dryRun: true,
    });
  });

  it.each([
    [['install', '--fields=dependencies, devDependencies']],
    [['install', '--fields', 'dependencies,devDependencies,']],
  ])('parses fields from %j', args => {
    expect(parseArgs(args)).toMatchObject({
      fields: ['dependencies', 'devDependencies'],
      operands: [],
    });
  });

  it.each([
    [['--fields=']],
    [['--fields']],
    [['--fields=dependancies']],
    [['--fields=dependencies,scripts']],
    [['--force']],
    [['--dryrun']],
    [['-x']],
  ])('rejects %j', args => {
    expect(() => parseArgs(['install', ...args])).toThrow(usage);
  });

  it.each(['instal', 'remove', 'react'])('rejects unknown command %s', command => {
    expect(() => parseArgs([command])).toThrow(usage);
  });
});

describe('parseArgs: options for npm', () => {
  it.each([
    [['install', 'a', '--', '--ignore-scripts', '--omit=optional'], ['a']],
    [['install', '--', '--registry=https://example.com'], []],
    [['install', 'c.json', '--dry-run', '--', '-f'], ['c.json']],
    [['c.json', '--', '-f'], ['c.json']],
  ])('passes on what follows -- in %j', (args, operands) => {
    const end = args.indexOf('--');
    expect(parseArgs(args)).toMatchObject({
      command: 'install',
      operands,
      npmArgs: args.slice(end + 1),
    });
  });

  it('accepts -- with nothing after it', () => {
    expect(parseArgs(['install', 'a', '--'])).toMatchObject({ operands: ['a'], npmArgs: [] });
  });

  it('does not read the options after -- itself', () => {
    expect(parseArgs(['install', 'a', '--', '--json', '--help', '-v', '--fields=x'])).toEqual({
      command: 'install',
      operands: ['a'],
      fields: DEFAULT_FIELDS,
      json: false,
      dryRun: false,
      useLockfile: true,
      npmArgs: ['--json', '--help', '-v', '--fields=x'],
    });
  });

  it.each([
    [['install', '--', '--force', '--', '--global']],
    [['install', '--', '--global']],
    [['install', 'a', '--', '-g']],
    [['install', 'a', '--', '--save']],
    [['install', 'a', '--', '--no-package-lock']],
    [['install', 'a', '--', '--dry-run']],
    [['install', 'a', '--', 'b']],
    [['install', 'a', '--', '--omit', 'dev']],
  ])('refuses %j', args => {
    expect(() => parseArgs(args)).toThrow(usage);
  });

  it.each([
    [['add', 'a', '--', '--force']],
    [['add', 'a', '--']],
    [['restore', '--', '--force']],
    [['help', '--']],
    [['--', '--force']],
    [['install', '--help', '--', '--force']],
    [['install', '--version', '--']],
  ])('only lets install pass options to npm: %j', args => {
    expect(() => parseArgs(args)).toThrow(
      expect.objectContaining({ message: "Only 'install' passes options to npm after '--'." })
    );
  });

  it('reports an unknown command before anything else', () => {
    expect(() => parseArgs(['instal', '--', '--global'])).toThrow(/Unknown command: 'instal'/);
  });
});

describe('run: install', () => {
  it('installs named packages together', async () => {
    expect(await run(['install', 'foo', 'bar'])).toBe(0);
    expect(installed()).toEqual([{ foo: '1.2.3', bar: '2.0.0' }]);
    expect(context.stdout).toContain('[SUCCESS]: Installed 2 package(s).');
  });

  it.each([
    [['install'], 'package.custom.json'],
    [['install', 'c.json'], 'c.json'],
    [['c.json'], 'c.json'],
  ])('installs from a file with %j', async (args, file) => {
    context.project.write(file, { dependencies: { foo: '' } });
    expect(await run(args)).toBe(0);
    expect(installed()).toEqual([{ foo: '1.2.3' }]);
  });

  it('passes --fields through', async () => {
    expect(await run(['install', 'dev', '--fields=dependencies'])).toBe(1);
    expect(await run(['install', 'dev', '--fields=devDependencies'])).toBe(0);
    expect(installed()).toEqual([{ dev: '3' }]);
  });

  it('warns about skipped packages and installs the rest', async () => {
    context.project.write('c.json', { dependencies: { foo: '', nope: '' } });
    expect(await run(['c.json'])).toBe(0);
    expect(context.stderr.join()).toContain("No version specified for 'nope'");
    expect(installed()).toEqual([{ foo: '1.2.3' }]);
  });

  it('does not run npm when there is nothing to install', async () => {
    context.project.write('c.json', { dependencies: {} });
    expect(await run(['c.json'])).toBe(0);
    expect(context.stdout).toContain('[INFO]   : No packages to install.');
    expect(installed()).toEqual([]);
  });

  it('changes nothing on a dry run', async () => {
    const before = context.project.snapshot();
    expect(await run(['install', 'foo', '--dry-run'])).toBe(0);
    expect(context.stdout).toContain('[INFO]   : Would install: foo@1.2.3');
    expect(context.project.snapshot()).toEqual(before);
    expect(installed()).toEqual([]);
  });

  it.each([[['install', 'a.json', 'b.json']], [['install', 'foo', 'a.json']]])(
    'rejects ambiguous operands %j',
    async args => {
      expect(await run(args)).toBe(2);
      expect(installed()).toEqual([]);
    }
  );

  it.each([
    [['install', 'foo', '--', '--ignore-scripts', '--omit=optional'], 'foo'],
    [['c.json', '--', '--ignore-scripts', '--omit=optional'], 'c.json'],
  ])("appends the options after -- to npm's arguments with %j", async args => {
    context.project.write('c.json', { dependencies: { foo: '' } });
    expect(await run(args)).toBe(0);
    const [call] = context.project.npmCalls();
    expect(call.args).toEqual([...NPM_INSTALL_ARGS, '--ignore-scripts', '--omit=optional']);
    expect(context.stdout).toContain('[INFO]   : Passing to npm: --ignore-scripts --omit=optional');
  });

  it('gives npm a --json that follows --, and keeps logging', async () => {
    expect(await run(['install', 'foo', '--', '--json'])).toBe(0);
    expect(context.project.npmCalls()[0].args).toEqual([...NPM_INSTALL_ARGS, '--json']);
    expect(context.stdout).toContain('[SUCCESS]: Installed 1 package(s).');
  });

  it('runs nothing and changes nothing when it refuses an npm option', async () => {
    const before = context.project.snapshot();
    const { code, output } = await runJson('install', 'foo', '--', '--global');
    expect(code).toBe(2);
    expect(output).toEqual({
      ok: false,
      command: null,
      exitCode: 2,
      error: {
        code: 'USAGE',
        message: "Cannot pass '--global' to npm: pici installs into this project only.",
      },
    });
    expect(context.project.snapshot()).toEqual(before);
    expect(installed()).toEqual([]);
  });

  it('shows the options for npm on a dry run', async () => {
    const before = context.project.snapshot();
    const { code, output } = await runJson('install', 'foo', '--dry-run', '--', '--ignore-scripts');
    expect(code).toBe(0);
    expect(output).toEqual({
      ok: true,
      command: 'install',
      dryRun: true,
      packages: [{ name: 'foo', version: '1.2.3' }],
      skipped: [],
      lockfile: null,
      npmArgs: ['--ignore-scripts'],
    });
    expect(context.stderr).toContain('[INFO]   : Would pass to npm: --ignore-scripts');
    expect(context.project.snapshot()).toEqual(before);
    expect(installed()).toEqual([]);
  });

  it('passes credentials to npm but never shows them', async () => {
    const token = '--//registry.example.com/:_authToken=s3cret';
    const dry = await runJson('install', 'foo', '--dry-run', '--', token);
    expect(dry.output.npmArgs).toEqual(['--//registry.example.com/:_authToken=***']);

    const { code, output } = await runJson('install', 'foo', '--', token);
    expect(code).toBe(0);
    expect(output.npmArgs).toEqual(['--//registry.example.com/:_authToken=***']);
    expect(context.project.npmCalls()[0].args).toContain(token);
    expect([...context.stdout, ...context.stderr].join('\n')).not.toContain('s3cret');
  });

  it("returns npm's exit code", async () => {
    process.env.FAKE_NPM_EXIT = '42';
    expect(await run(['install', 'foo', '--json'])).toBe(42);
  });

  it.each(['instal', 'isntall'])('never installs anything for the typo %s', async typo => {
    context.project.write('package.custom.json', { dependencies: { foo: '' } });
    expect(await run([typo])).toBe(2);
    expect(installed()).toEqual([]);
  });
});

describe('run: install with a lock file', () => {
  const lock = {
    lockfileVersion: 3,
    packages: { '': { dependencies: { foo: '1.2.3' } }, 'node_modules/foo': { version: '1.2.3' } },
  };

  it('gives npm a temporary lock and restores the original', async () => {
    context.project.write('package-lock.json', lock);
    const { output } = await runJson('install', 'foo');
    expect(output.lockfile).toBe('package-lock.json');
    const [call] = context.project.npmCalls();
    expect(JSON.parse(call.files['package-lock.json']).piciTemp).toBe(true);
    expect(context.project.readJson('package-lock.json')).toEqual(lock);
  });

  it('hides the lock from npm with --no-lockfile', async () => {
    context.project.write('package-lock.json', lock);
    expect((await runJson('install', 'foo', '--no-lockfile')).output.lockfile).toBeNull();
    expect(Object.keys(context.project.npmCalls()[0].files)).not.toContain('package-lock.json');
    expect(context.project.readJson('package-lock.json')).toEqual(lock);
  });

  it('warns if package.json has changed since the lock was written', async () => {
    context.project.write('package-lock.json', lock);
    expect(await run(['install', 'bar'])).toBe(0);
    expect(context.stderr.join()).toContain("package-lock.json has no version for 'bar@2.0.0'");
    expect(installed()).toEqual([{ bar: '2.0.0' }]);
  });

  it('uses the forced version of a package that Yarn resolutions pin', async () => {
    context.project.write('package.json', {
      dependencies: { foo: '^1.0.0' },
      resolutions: { foo: '1.1.1' },
    });
    context.project.write(
      'yarn.lock',
      '__metadata:\n  version: 8\n\n"foo@npm:1.1.1":\n  version: 1.1.1\n  resolution: "foo@npm:1.1.1"\n'
    );
    expect((await runJson('install', 'foo')).output.packages).toEqual([
      { name: 'foo', version: '1.1.1' },
    ]);
  });
});

describe('run: install in a workspace member', () => {
  const ROOT = {
    private: true,
    workspaces: ['packages/*'],
    packageManager: 'yarn@1.22.22',
    dependencies: { foo: '9.9.9' },
    resolutions: { deep: '1.0.0' },
  };
  const YARN = '# yarn lockfile v1\n\nfoo@1.2.3:\n  version "1.2.3"\n';

  beforeEach(() => {
    context.project.write('package.json', ROOT);
    context.project.write('package-lock.json', { lockfileVersion: 3 });
    context.project.write('yarn.lock', YARN);
    context.project.write('packages/app/package.json', MAIN);
    process.chdir('packages/app');
  });

  it("takes versions from the member's package.json and the root's lock", async () => {
    const { output } = await runJson('install', 'foo');
    expect(output).toMatchObject({
      ok: true,
      packages: [{ name: 'foo', version: '1.2.3' }],
      lockfile: '../../yarn.lock',
    });
    const [call] = context.project.npmCalls();
    expect(JSON.parse(call.files['package.json']).dependencies).toEqual({ foo: '1.2.3' });
    expect(context.project.readJson('package.json')).toEqual(ROOT);
    expect(context.project.read('yarn.lock')).toBe(YARN);
  });

  it('names the lock of the root in warnings', async () => {
    expect(await run(['install', 'bar'])).toBe(0);
    expect(context.stderr.join()).toContain("../../yarn.lock has no version for 'bar@2.0.0'");
  });

  it('restores the files of the root and the members, from either', async () => {
    context.project.write('npm-shrinkwrap.json.pici.backup', 's');
    context.project.write('packages/web/package.json.pici.backup', 'w');
    expect((await runJson('install', 'foo')).output.error.code).toBe('RESTORE_REQUIRED');

    expect((await runJson('restore', '--dry-run')).output.restored).toEqual([
      '../../npm-shrinkwrap.json',
      '../web/package.json',
    ]);
    process.chdir(context.project.dir);
    expect((await runJson('restore')).output.restored).toEqual([
      'npm-shrinkwrap.json',
      'packages/web/package.json',
    ]);
    expect(context.project.read('packages/web/package.json')).toBe('w');
  });
});

describe('run: install of versions npm cannot use', () => {
  it.each(['workspace:*', 'catalog:'])('explains %s and does not run npm', async version => {
    context.project.write('package.json', { dependencies: { foo: version } });
    const { code, output } = await runJson('install', 'foo');
    expect(code).toBe(1);
    expect(output.error.code).toBe('UNSUPPORTED_VERSION');
    expect(installed()).toEqual([]);
  });

  it('understands npm: ranges from Yarn 2+', async () => {
    context.project.write('package.json', { dependencies: { foo: 'npm:^1.0.0' } });
    expect(await run(['install', 'foo'])).toBe(0);
    expect(installed()).toEqual([{ foo: '^1.0.0' }]);
  });
});

describe('run: install without a package.json', () => {
  beforeEach(() => fs.rmSync('package.json'));

  it('only works for explicit versions', async () => {
    expect((await runJson('install', 'foo')).output.error.code).toBe('FILE_NOT_FOUND');
    expect(await run(['install', 'foo@1'])).toBe(0);
    expect(installed()).toEqual([{ foo: '1' }]);
    expect(context.project.snapshot()).toEqual({});
  });
});

describe('run: install over another run', () => {
  // The stub contains 'foo' at a version that must never be read as the user's own.
  const STUB = { name: 'pici-temp', dependencies: { foo: '0.0.0-stub' } };

  it.each([[[]], [['--dry-run']]])('asks for a restore after a crash %j', async flags => {
    context.project.write('package.json', STUB);
    context.project.write('package.json.pici.backup', MAIN);
    const before = context.project.snapshot();

    for (const name of ['foo', 'bar']) {
      const { output } = await runJson('install', name, ...flags);
      expect(output.error.code).toBe('RESTORE_REQUIRED');
    }
    expect(context.project.snapshot()).toEqual(before);
  });

  it.each([[[]], [['--dry-run']]])('waits its turn while another runs %j', async flags => {
    context.project.write('package.json', STUB);
    context.project.write('package.json.pici.backup', MAIN);
    context.project.write('.pici.lock', `${process.pid}`);

    for (const name of ['foo', 'bar']) {
      const { output } = await runJson('install', name, ...flags);
      expect(output.error.code).toBe('LOCKED');
    }
    expect(installed()).toEqual([]);
  });

  it('releases the lock when resolving fails', async () => {
    expect(await run(['install', 'nope'])).toBe(1);
    expect(context.project.exists('.pici.lock')).toBe(false);
  });
});

describe('run: add', () => {
  it('adds to the default file', async () => {
    expect(await run(['add', 'foo'])).toBe(0);
    expect(context.stdout).toContain('[SUCCESS]: Added foo to package.custom.json');
  });

  it('accepts the file in any position', async () => {
    expect(await run(['add', 'c.json', 'a', 'b@2'])).toBe(0);
    expect(context.project.readJson('c.json').dependencies).toEqual({ a: '', b: '2' });
  });

  it('supports a dry run', async () => {
    expect(await run(['add', 'a@1', '--dry-run'])).toBe(0);
    expect(context.stdout).toContain('[INFO]   : Would add a@1 to package.custom.json');
    expect(context.project.exists('package.custom.json')).toBe(false);
  });

  it.each([[['add']], [['add', 'c.json']], [['add', 'a', 'b.json', 'c.json']]])(
    'rejects %j',
    async args => {
      expect(await run(args)).toBe(2);
    }
  );
});

describe('run: restore', () => {
  const strand = () => context.project.write('yarn.lock.pici.backup', 'y');

  it('reports a clean directory', async () => {
    expect(await run(['restore'])).toBe(0);
    expect(context.stdout).toContain('[INFO]   : Nothing to restore.');
  });

  it('previews and then restores', async () => {
    strand();
    expect(await run(['restore', '--dry-run'])).toBe(0);
    expect(context.stdout).toContain('[INFO]   : Would restore: yarn.lock');
    expect(await run(['restore'])).toBe(0);
    expect(context.stdout).toContain('[SUCCESS]: Restored: yarn.lock');
    expect(context.project.read('yarn.lock')).toBe('y');
  });

  it('takes no operands', async () => {
    expect(await run(['restore', 'yarn.lock'])).toBe(2);
  });
});

describe('run: help and version', () => {
  it.each([[[]], [['help']], [['--help']]])('prints help for %j', async args => {
    expect(await run(args)).toBe(0);
    expect(context.stdout).toEqual([`[INFO]   : ${HELP_TEXT}`]);
  });

  it('prints the bare version', async () => {
    expect(await run(['--version'])).toBe(0);
    expect(context.stdout).toEqual([getVersion()]);
    expect(getVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('run: --json', () => {
  it('describes an install', async () => {
    context.project.write('c.json', { dependencies: { foo: '', nope: '' } });
    const { code, output } = await runJson('c.json');
    expect(code).toBe(0);
    expect(output).toEqual({
      ok: true,
      command: 'install',
      dryRun: false,
      packages: [{ name: 'foo', version: '1.2.3' }],
      skipped: ['nope'],
      lockfile: null,
      npmArgs: [],
    });
  });

  it('describes an add', async () => {
    const { output } = await runJson('add', 'a@1', '--dry-run');
    expect(output).toEqual({
      ok: true,
      command: 'add',
      dryRun: true,
      file: 'package.custom.json',
      added: [{ name: 'a', version: '1' }],
    });
  });

  it('describes a restore', async () => {
    expect((await runJson('restore')).output).toMatchObject({ ok: true, restored: [] });
  });

  it('returns help and version as data', async () => {
    expect((await runJson('help')).output.help).toBe(HELP_TEXT);
    expect((await runJson('--version')).output.version).toBe(getVersion());
  });

  it.each([
    [['install', 'nope'], 'install', 'PACKAGE_NOT_FOUND', 1],
    [['missing.json'], 'install', 'FILE_NOT_FOUND', 1],
    [['add', 'bad name'], 'add', 'INVALID_PACKAGE', 1],
    [['--wat'], null, 'USAGE', 2],
  ])('describes the failure of %j', async (args, command, errorCode, exitCode) => {
    const { code, output } = await runJson(...args);
    expect(code).toBe(exitCode);
    expect(output).toEqual({
      ok: false,
      command,
      exitCode,
      error: { code: errorCode, message: expect.any(String) },
    });
  });

  it('reports unexpected errors in the same shape', async () => {
    fs.chmodSync(context.project.dir, 0o500);
    try {
      const { code, output } = await runJson('add', 'a', 'new.json');
      expect(code).toBe(1);
      expect(output.error.code).toBe('UNEXPECTED');
    } finally {
      fs.chmodSync(context.project.dir, 0o700);
    }
  });

  it('does not leak stderr-only mode into the next run', async () => {
    await runJson('help');
    await run(['help']);
    expect(context.stdout).toHaveLength(1);
  });
});

describe('main', () => {
  it('sets process.exitCode instead of exiting', async () => {
    const { argv, exitCode } = process;
    process.argv = ['node', 'pici', 'nonsense'];
    await main();
    expect(process.exitCode).toBe(2);
    process.argv = argv;
    process.exitCode = exitCode;
  });
});
