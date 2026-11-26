import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { installPackages, FORWARDED_SIGNALS } from './package-manager';
import { withWorkspace } from './restore';
import { NPM_INSTALL_ARGS } from './constants';
import { useProject } from '../test/helpers/in-process';
import { ORIGINAL_FILES, waitFor } from '../test/helpers/project';

const context = useProject();
const PACKAGES = [{ name: 'foo', version: '^1.0.0' }];
const listenerCounts = () => FORWARDED_SIGNALS.map(signal => process.listenerCount(signal));
const run = (packages = PACKAGES) =>
  withWorkspace(() => installPackages(packages, { npmOutputToStderr: true }));

beforeEach(() => {
  Object.entries(ORIGINAL_FILES).forEach(([name, content]) => context.project.write(name, content));
});

const expectUntouched = () => expect(context.project.snapshot()).toEqual(ORIGINAL_FILES);

describe('installPackages while npm runs', () => {
  it('shows npm only a minimal package.json and no lock files', async () => {
    await run([
      { name: 'foo', version: '^1.0.0' },
      { name: '@s/bar', version: '' },
    ]);

    const [call] = context.project.npmCalls();
    expect(call.args).toEqual(NPM_INSTALL_ARGS);
    expect(JSON.parse(call.files['package.json'])).toEqual({
      name: 'precious',
      version: '1.0.0',
      private: true,
      piciTemp: true,
      dependencies: { foo: '^1.0.0', '@s/bar': '*' },
    });
    expect(Object.keys(call.files).sort()).toEqual([
      '.pici.lock',
      'npm-shrinkwrap.json.pici.backup',
      'package-lock.json.pici.backup',
      'package.json',
      'package.json.pici.backup',
      'yarn.lock.pici.backup',
    ]);
  });

  it.each([
    ['a requested package', { name: 'foo', version: '3.0.0' }, 'pici-temp', '3.0.0'],
    ['nothing', {}, 'pici-temp', '1.0.0'],
    ['something invalid', { name: 1, version: 2 }, 'pici-temp', '1.0.0'],
  ])('names the stub safely if package.json is named after %s', async (_l, main, name, version) => {
    context.project.write('package.json', main);
    await run();
    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub).toMatchObject({ name, version });
  });

  it('passes overrides on', async () => {
    context.project.write('package.json', { overrides: { foo: '9', deep: '1' } });
    await run();
    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub.overrides).toEqual({ foo: '^1.0.0', deep: '1' });
  });

  it('asks npm to keep the packages already in node_modules', async () => {
    context.project.write('package.json', { name: 'app', overrides: { pinned: '2.0.0' } });
    for (const [name, version] of [
      ['foo', '0.9.0'],
      ['other', '1.0.0'],
      ['pinned', '1.0.0'],
    ]) {
      context.project.write(`node_modules/${name}/package.json`, { name, version });
    }

    await run();

    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub.dependencies).toEqual({ foo: '^1.0.0', other: '1.0.0' });
    expect(context.stdout.join('\n')).toContain('Keeping the 1 other package(s)');
  });

  it('renders the lock with the packages it keeps', async () => {
    context.project.write('node_modules/other/package.json', { name: 'other', version: '1.0.0' });
    const render = vi.fn(() => '{}');
    const lockfile = {
      file: 'package-lock.json',
      manager: 'npm' as const,
      pin: () => undefined,
      render,
    };

    await withWorkspace(() => installPackages(PACKAGES, { npmOutputToStderr: true, lockfile }));

    expect(render).toHaveBeenCalledWith(expect.objectContaining({ name: 'precious' }), {
      other: { spec: '1.0.0', lockEntries: { 'node_modules/other': { version: '1.0.0' } } },
    });
    expect(context.project.npmCalls()[0].files['package-lock.json']).toBe('{}');
    expectUntouched();
  });

  it('does not name the stub after an installed package', async () => {
    context.project.write('node_modules/precious/package.json', {
      name: 'precious',
      version: '1.0.0',
    });
    await run();
    const stub = JSON.parse(context.project.npmCalls()[0].files['package.json']);
    expect(stub).toMatchObject({ name: 'pici-temp', dependencies: { precious: '1.0.0' } });
  });

  it("gives npm the options after -- after pici's own", async () => {
    const npmArgs = ['--ignore-scripts', '--omit=optional', '--json'];
    await withWorkspace(() => installPackages(PACKAGES, { npmOutputToStderr: true, npmArgs }));
    expect(context.project.npmCalls()[0].args).toEqual([...NPM_INSTALL_ARGS, ...npmArgs]);
    expect(context.stdout).toContain(
      '[INFO]   : Passing to npm: --ignore-scripts --omit=optional --json'
    );
    expectUntouched();
  });

  it('lets npm write to the terminal by default', async () => {
    await withWorkspace(() => installPackages(PACKAGES));
    expect(context.project.npmCalls()).toHaveLength(1);
    expectUntouched();
  });
});

describe('installPackages restores every file byte for byte', () => {
  it('after success', async () => {
    await run();
    expectUntouched();
  });

  it.each([1, 7, 254])('after npm exits with %i, propagating the code', async status => {
    process.env.FAKE_NPM_EXIT = String(status);
    await expect(run()).rejects.toMatchObject({ code: 'NPM_FAILED', exitCode: status });
    expectUntouched();
  });

  it('after npm fails with options from after --', async () => {
    process.env.FAKE_NPM_EXIT = '3';
    const npmArgs = ['--ignore-scripts', '--registry=http://127.0.0.1:9/'];
    await expect(
      withWorkspace(() => installPackages(PACKAGES, { npmOutputToStderr: true, npmArgs }))
    ).rejects.toMatchObject({ code: 'NPM_FAILED', exitCode: 3 });
    expect(context.project.npmCalls()[0].args).toEqual([...NPM_INSTALL_ARGS, ...npmArgs]);
    expectUntouched();
  });

  it('after npm is killed', async () => {
    process.env.FAKE_NPM_MODE = 'kill-self';
    await expect(run()).rejects.toMatchObject({ code: 'INTERRUPTED', exitCode: 137 });
    expectUntouched();
  });

  it('after npm cannot be started', async () => {
    process.env.PATH = context.project.resolve('no-bin');
    await expect(run()).rejects.toMatchObject({ code: 'NPM_NOT_FOUND', exitCode: 1 });
    expectUntouched();
  });

  it('after something rewrites package.json during the install', async () => {
    process.env.FAKE_NPM_MODE = 'rewrite-package-json';
    await run();
    expectUntouched();
  });

  it.each(FORWARDED_SIGNALS.map(signal => [signal]))('after pici receives %s', async signal => {
    process.env.FAKE_NPM_MODE = 'hang';
    const result = run().catch(err => err);
    await waitFor(() => fs.existsSync(context.project.readyFile));

    process.emit(signal, signal);

    await expect(result).resolves.toMatchObject({ code: 'INTERRUPTED' });
    expectUntouched();
  });

  it('and reports interruption even if npm then exits successfully', async () => {
    process.env.FAKE_NPM_MODE = 'ignore-and-succeed';
    const result = run().catch(err => err);
    await waitFor(() => fs.existsSync(context.project.readyFile));

    process.emit('SIGINT', 'SIGINT');

    await expect(result).resolves.toMatchObject({ code: 'INTERRUPTED', exitCode: 130 });
    expectUntouched();
  });
});

describe('installPackages cleanup', () => {
  it.each(['0', '1'])('removes its signal handlers when npm exits %s', async status => {
    const before = listenerCounts();
    process.env.FAKE_NPM_EXIT = status;
    await run().catch(() => {});
    expect(listenerCounts()).toEqual(before);
  });

  it('can run twice in a row, even after a failure', async () => {
    process.env.FAKE_NPM_EXIT = '1';
    await expect(run()).rejects.toThrow();
    await expect(run()).rejects.toThrow();
    expect(context.project.npmCalls()).toHaveLength(2);
    expectUntouched();
  });

  it('names the stranded backup if it cannot restore, and restores the rest', async () => {
    process.env.FAKE_NPM_MODE = 'delete-backup';
    await expect(run()).rejects.toMatchObject({
      code: 'RESTORE_FAILED',
      message: expect.stringContaining('package.json.pici.backup'),
    });
    expect(context.project.read('yarn.lock')).toBe(ORIGINAL_FILES['yarn.lock']);
    expect(context.project.read('package-lock.json')).toBe(ORIGINAL_FILES['package-lock.json']);
  });
});

describe('installPackages preconditions', () => {
  it('does nothing for an empty list', async () => {
    await run([]);
    expect(context.project.npmCalls()).toEqual([]);
    expectUntouched();
  });

  it.each(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'])(
    'refuses to run over a leftover %s backup',
    async name => {
      context.project.write(`${name}.pici.backup`, 'only good copy');
      const before = context.project.snapshot();

      await expect(run()).rejects.toMatchObject({ code: 'RESTORE_REQUIRED' });

      expect(context.project.snapshot()).toEqual(before);
      expect(context.project.npmCalls()).toEqual([]);
    }
  );

  it('refuses to run next to another live pici process', async () => {
    context.project.write('.pici.lock', `${process.pid}`);
    await expect(run()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(context.project.npmCalls()).toEqual([]);
  });

  it('works without any files and leaves none behind', async () => {
    Object.keys(ORIGINAL_FILES).forEach(name => fs.rmSync(name));
    await run();
    expect(context.project.snapshot()).toEqual({});
  });
});
