import { describe, it, expect } from 'vitest';
import { checkNpmArgs, redactNpmArg, windowsCommandLine } from './npm-args';

const usage = (message: string) =>
  expect.objectContaining({
    code: 'USAGE',
    exitCode: 2,
    message: expect.stringContaining(message),
  });

describe('checkNpmArgs', () => {
  it.each([
    [[]],
    [['--ignore-scripts']],
    [['--omit=optional', '--omit=dev', '--include=optional']],
    [['--registry=https://example.com/npm/', '--cache=/tmp/cache']],
    [
      [
        '--json',
        '--help',
        '--force',
        '-f',
        '-y',
        '-d',
        '-dd',
        '-s',
        '-q',
        '-p',
        '--loglevel=silly',
      ],
    ],
    // Options that only look like refused ones.
    [['--save-dev', '-D', '--save-exact', '-E', '--save-prefix=~', '--global-style']],
    [['--package=x', '--include=dev', '--local', '--call=x', '-ca']],
    // nopt reads this as -s -a -v, not as an abbreviation of --save.
    [['--sav']],
    [['--install-links', '--legacy-peer-deps=false', '--strict-peer-deps', '--foreground-scripts']],
    [['--node-options=--max-old-space-size=4096', '--tag=-x']],
  ])('passes %j', args => {
    expect(() => checkNpmArgs(args, 'linux')).not.toThrow();
  });

  it.each([
    ['--global', 'this project only'],
    ['-g', 'this project only'],
    ['--no-global', 'this project only'],
    ['--global=false', 'this project only'],
    ['--glob', 'this project only'],
    ['---global', 'this project only'],
    ['--GLOBAL', 'this project only'],
    ['--location=global', 'this project only'],
    ['-L=global', 'this project only'],
    ['--loc=global', 'this project only'],
    // nopt reads a word of one-letter flags as those flags: these all contain -g.
    ['-gf', 'this project only'],
    ['--gl', 'this project only'],
    ['-dg', 'this project only'],
    ['--prefix=/somewhere/else', 'current directory only'],
    ['--prefi=/somewhere/else', 'current directory only'],
    ['-C=/somewhere/else', 'current directory only'],
    ['--workspace=a', 'workspaces'],
    ['-w=a', 'workspaces'],
    ['--workspaces', 'workspaces'],
    ['-ws', 'workspaces'],
    ['--include-workspace-root', 'workspaces'],
    ['-iwr', 'workspaces'],
    ['-i', 'workspaces'],
    ['--save', 'passes --no-save'],
    ['--save=true', 'passes --no-save'],
    ['--no-save', 'passes --no-save'],
    ['-S', 'passes --no-save'],
    ['-fS', 'passes --no-save'],
    ['--no-package-lock', '--no-lockfile'],
    ['--package-lock=false', '--no-lockfile'],
    ['--package-lock-only', '--no-lockfile'],
    ['--no-shrinkwrap', '--no-lockfile'],
    ['--NO-no-package-lock', '--no-lockfile'],
    ['--dry-run', "pici's --dry-run"],
    ['--dry', "pici's --dry-run"],
    // nopt reads a value that looks like an option as that option.
    ['--tag=-g', 'this project only'],
    ['--no-audit=-g', 'this project only'],
    ['--force=-C=/somewhere/else', 'current directory only'],
    ['--force=--prefix=/somewhere/else', 'current directory only'],
  ])('refuses %s', (arg, reason) => {
    expect(() => checkNpmArgs(['--ignore-scripts', arg], 'linux')).toThrow(
      usage(`Cannot pass '${arg}' to npm: `)
    );
    expect(() => checkNpmArgs([arg], 'linux')).toThrow(usage(reason));
  });

  it.each(['react', 'react@18', 'dev', 'false', '', '-', '--=x', '-=x', '---'])(
    'refuses %j, which is not an option',
    arg => {
      expect(() => checkNpmArgs(['--omit', arg], 'linux')).toThrow(usage(''));
    }
  );

  it('asks for values to be joined with =', () => {
    expect(() => checkNpmArgs(['--omit', 'dev'], 'linux')).toThrow(usage("'dev'. Join values"));
  });

  it.each([['--'], ['----'], ['--force=--']])('refuses a second -- in %s', arg => {
    expect(() => checkNpmArgs(['--force', arg, '--global'], 'linux')).toThrow(
      usage("'--' can only be given once")
    );
  });

  it.each(['--force=-', '--force=-=x'])('refuses %s, whose value is not an option', arg => {
    expect(() => checkNpmArgs([arg], 'linux')).toThrow(usage('Only options'));
  });

  it.each([
    '--registry=https://example.com/a&calc',
    '--cache=C:\\Program Files\\npm',
    '--before=%DATE%',
    '--tag=a^b',
    '--tag=a|b',
    '--tag=a>b',
    '--tag="a"',
    "--tag='a'",
    '--tag=!a!',
    '--tag=(a)',
    '--tag=a;b',
    '--tag=a\nb',
  ])('refuses %j on Windows only', arg => {
    expect(() => checkNpmArgs([arg], 'win32')).toThrow(usage('On Windows'));
    expect(() => checkNpmArgs([arg], 'darwin')).not.toThrow();
  });

  it('accepts the usual options on Windows', () => {
    const args = ['--cache=C:\\npm-cache', '--registry=https://r.example.com:8080/x/', '-f'];
    expect(() =>
      checkNpmArgs([...args, '--omit=dev', '--tag=v1.2.3-rc.1+b_2~x@y,z'], 'win32')
    ).not.toThrow();
  });

  it('checks for the current platform by default', () => {
    expect(() => checkNpmArgs(['--ignore-scripts'])).not.toThrow();
    expect(() => checkNpmArgs(['--global'])).toThrow(usage('this project only'));
  });
});

describe('windowsCommandLine', () => {
  it('joins safe arguments after npm', () => {
    expect(windowsCommandLine(['install', '--no-save', '--omit=dev'])).toBe(
      'npm install --no-save --omit=dev'
    );
  });

  it.each(['a b', 'a&b', '%PATH%', ''])('refuses %j', arg => {
    expect(() => windowsCommandLine(['install', arg])).toThrow(usage('On Windows'));
  });
});

describe('redactNpmArg', () => {
  it.each([
    ['--//registry.example.com/:_authToken=s3cret', '--//registry.example.com/:_authToken=***'],
    ['--//host:8080/path/:_auth=dXNlcjpwYXNz', '--//host:8080/path/:_auth=***'],
    ['--//host/:_password=cGFzcw==', '--//host/:_password=***'],
    ['--_authToken=s3cret', '--_authToken=***'],
    ['--otp=123456', '--otp=***'],
    ['--key=-----BEGIN PRIVATE KEY-----', '--key=***'],
    [
      '--registry=https://user:s3cret@registry.example.com/',
      '--registry=https://***@registry.example.com/',
    ],
    ['--proxy=http://user@proxy.example.com:8080', '--proxy=http://***@proxy.example.com:8080'],
  ])('hides the credential in %s', (arg, shown) => {
    expect(redactNpmArg(arg)).toBe(shown);
    expect(redactNpmArg(arg)).not.toMatch(/s3cret|dXNlcjpwYXNz|cGFzcw|123456|PRIVATE|user/);
  });

  it.each([
    '--ignore-scripts',
    '--omit=optional',
    '--registry=https://registry.example.com/',
    '--@scope:registry=https://registry.example.com/@scope/',
    '--keyfile=certs/client.key',
    '--tag=-g',
  ])('leaves %s as it is', arg => {
    expect(redactNpmArg(arg)).toBe(arg);
  });

  it('hides credentials in refusal messages', () => {
    expect(() => checkNpmArgs(['--//host/:_authToken=--global'])).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("global'") })
    );
    expect(() => checkNpmArgs(['--//host/:_authToken=--global'])).toThrow(/_authToken=\*\*\*/);
    expect(() => windowsCommandLine(['--//host/:_authToken=a&b'])).toThrow(/_authToken=\*\*\*/);
  });
});
