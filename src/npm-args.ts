import { usageError } from './errors';

/**
 * npm's one-letter flags. npm's option parser, nopt, reads a word made only of these as
 * several flags: `-gf`, and even `--gf`, mean `-g -f`.
 */
const NPM_SHORT_FLAGS = 'acdfghlmnpqsvwy?BCDEHLOPS';

interface Refusal {
  /** Long names, refused in every form: negated, with a value, or abbreviated. */
  names: readonly string[];
  /** npm's shorthands for them. */
  short: readonly string[];
  reason: string;
}

/** npm options that would break what pici promises. */
const REFUSED: readonly Refusal[] = [
  {
    names: ['global', 'location'],
    short: ['g', 'L'],
    reason: 'pici installs into this project only',
  },
  {
    names: ['prefix'],
    short: ['C'],
    reason: 'pici installs into the current directory only',
  },
  {
    names: ['workspace', 'workspaces', 'include-workspace-root'],
    short: ['w', 'ws', 'iwr'],
    reason: 'npm would install workspaces that pici did not select',
  },
  {
    names: ['save'],
    short: ['S'],
    reason:
      'pici passes --no-save, since with --save npm writes a lock file that pici may not remove',
  },
  {
    names: ['package-lock', 'package-lock-only', 'shrinkwrap'],
    short: [],
    reason: "pici decides which lock file npm reads; use pici's --no-lockfile to ignore lock files",
  },
  {
    names: ['dry-run'],
    short: [],
    reason: "npm would install nothing; put pici's --dry-run before '--'",
  },
];

/** npm options that are the start of a refused name, so not abbreviations of it. */
const ALLOWED_PREFIXES: readonly string[] = ['include', 'package'];

/** Characters that mean nothing to cmd.exe, which runs npm on Windows. */
const WINDOWS_SAFE = /^[A-Za-z0-9@+=:,./\\_~-]+$/;
const WINDOWS_SAFE_LIST = String.raw`letters, digits and @ + = : , . / \ _ ~ -`;

/** Returns why npm must not get the option `name`, reading it the way nopt does. */
function refusal(name: string): string | undefined {
  // A shorthand, or several glued together, wins over an abbreviation.
  const chars = [...name];
  if (chars.every(char => NPM_SHORT_FLAGS.includes(char))) {
    return REFUSED.find(({ short }) => chars.some(char => short.includes(char)))?.reason;
  }

  // nopt accepts `no-` before any option, and any unambiguous abbreviation of it.
  const option = name.toLowerCase().replace(/^(no-)+/, '');
  if (!option || ALLOWED_PREFIXES.includes(option)) {
    return undefined;
  }
  return REFUSED.find(({ names, short }) =>
    [...names, ...short].some(refused => refused.startsWith(option))
  )?.reason;
}

/** npm options whose values are credentials, as in --//registry.example.com/:_authToken=… */
const SECRET_OPTION = /^(?:_auth|_authtoken|_password|password|token|otp|key)$/i;

/**
 * The argument as it may be shown in logs, messages and --json output: the values of
 * credential options, and passwords in URLs, become `***`.
 */
export function redactNpmArg(arg: string): string {
  const shown = arg.replace(/([a-z][\w+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
  const option = /^(-+([^=]*)=)/.exec(shown);
  if (!option) {
    return shown;
  }
  const name = option[2].slice(option[2].lastIndexOf(':') + 1);
  return SECRET_OPTION.test(name) ? `${option[1]}***` : shown;
}

export const redactNpmArgs = (args: readonly string[]): string[] => args.map(redactNpmArg);

function checkOption(option: string, arg: string): void {
  if (/^-{2,}$/.test(option)) {
    throw usageError(`'--' can only be given once: '${redactNpmArg(arg)}'.`);
  }
  if (!/^-+[^-=]/.test(option)) {
    throw usageError(
      `Only options can be passed to npm, such as --omit=dev, not '${redactNpmArg(arg)}'. ` +
        "Join values with '=' and list packages before '--'."
    );
  }
  const [name, ...rest] = option.replace(/^-+/, '').split('=');
  const reason = refusal(name);
  if (reason) {
    throw usageError(`Cannot pass '${redactNpmArg(arg)}' to npm: ${reason}.`);
  }
  // nopt reads a value that looks like an option, as in --tag=-g, as that option.
  const value = rest.join('=');
  if (value.startsWith('-')) {
    checkOption(value, arg);
  }
}

/**
 * Checks the arguments given after `--`, which npm gets unchanged after pici's own.
 * They must be options, so that npm installs nothing pici did not resolve.
 */
export function checkNpmArgs(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform
): void {
  for (const arg of args) {
    if (platform === 'win32') {
      windowsCommandLine([arg]);
    }
    checkOption(arg, arg);
  }
}

/**
 * The command that runs npm through cmd.exe on Windows, where npm is a .cmd file and
 * Node runs those only in a shell. Every argument must be one cmd.exe leaves alone.
 */
export function windowsCommandLine(args: readonly string[]): string {
  for (const arg of args) {
    if (!WINDOWS_SAFE.test(arg)) {
      throw usageError(
        `On Windows, npm arguments can only contain ${WINDOWS_SAFE_LIST}, not '${redactNpmArg(arg)}'. ` +
          'Set other values in .npmrc or npm_config_* environment variables.'
      );
    }
  }
  return ['npm', ...args].join(' ');
}
