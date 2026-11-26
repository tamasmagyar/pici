import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { logInfo, logWarn } from './logger';
import {
  DEFAULT_FIELDS,
  LOCK_FILES,
  MAIN_PACKAGE_FILE,
  NPM_INSTALL_ARGS,
  TEMP_MARKER,
  TEMP_PACKAGE_NAME,
  TEMP_SUFFIX,
} from './constants';
import {
  isPlainObject,
  readJsonFile,
  stashFile,
  unstashFile,
  type FileBackup,
  writeNewFile,
} from './file-utils';
import {
  alignOverrides,
  keyName,
  overriddenNames,
  readOverrides,
  type Overrides,
} from './overrides';
import { readInstalledPackages, type InstalledPackages } from './installed';
import { displayPath, type Lockfile } from './lockfile';
import { PiciError, errorMessage } from './errors';
import { formatPackageSpec } from './package-spec';
import { redactNpmArgs, windowsCommandLine } from './npm-args';
import { findWorkspace, type Workspace } from './workspace';
import type { PackageJson, PackageSpec } from './types';
import { readRegistrySettings, type RegistrySettings } from './yarnrc';
import { createNpmConfig, type NpmConfig } from './npm-config';
import { readWorkspacePackages, rewriteWorkspaceRanges } from './workspace-protocol';

export const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export interface InstallOptions {
  /** Send npm's stdout to stderr, keeping stdout clean for machine-readable output. */
  npmOutputToStderr?: boolean;
  /** Where the versions of transitive dependencies come from. */
  lockfile?: Lockfile | null;
  /** Arguments for npm after pici's own, as given after `--`. */
  npmArgs?: readonly string[];
  /** Where to install; found from the current directory if not given. */
  workspace?: Workspace;
}

interface SignalTrap {
  readonly received: NodeJS.Signals | undefined;
  attach(child: ChildProcess): void;
  dispose(): void;
}

/**
 * Keeps pici alive on Ctrl+C and similar, forwarding the signal to npm. Without this,
 * Node would exit immediately and the original files would never be restored.
 */
function trapSignals(): SignalTrap {
  let received: NodeJS.Signals | undefined;
  let child: ChildProcess | undefined;

  const handlers = FORWARDED_SIGNALS.map(signal => {
    const handler = () => {
      received = signal;
      child?.kill(signal);
    };
    process.on(signal, handler);
    return { signal, handler };
  });

  return {
    get received() {
      return received;
    },
    attach(next) {
      child = next;
    },
    dispose() {
      for (const { signal, handler } of handlers) {
        process.removeListener(signal, handler);
      }
    },
  };
}

function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (os.constants.signals[signal] || 0);
}

function runNpmInstall(
  trap: SignalTrap,
  options: InstallOptions,
  env: NodeJS.ProcessEnv | undefined
): Promise<void> {
  const stdio: StdioOptions = options.npmOutputToStderr ? ['inherit', 2, 'inherit'] : 'inherit';
  const args = [...NPM_INSTALL_ARGS, ...(options.npmArgs || [])];

  return new Promise((resolve, reject) => {
    // On Windows npm is a .cmd file, which Node only runs in a shell.
    const child =
      process.platform === 'win32'
        ? spawn(windowsCommandLine(args), { stdio, env, shell: true })
        : spawn('npm', args, { stdio, env });
    trap.attach(child);

    child.on('error', err => {
      reject(new PiciError('NPM_NOT_FOUND', `Failed to execute npm: ${err.message}`));
    });

    child.on('close', (status, signal) => {
      const interrupt = trap.received || signal;
      if (interrupt) {
        reject(
          new PiciError('INTERRUPTED', `Interrupted by ${interrupt}`, signalExitCode(interrupt))
        );
      } else if (status !== 0) {
        reject(
          new PiciError(
            'NPM_FAILED',
            `Package installation failed with exit code ${status}`,
            status || 1
          )
        );
      } else {
        resolve();
      }
    });
  });
}

function readPackage(dir: string): PackageJson {
  const file = path.join(dir, MAIN_PACKAGE_FILE);
  return fs.existsSync(file) ? readJsonFile<PackageJson>(file) : {};
}

const withOverrides = (overrides: Overrides) =>
  Object.keys(overrides).length > 0 ? { overrides } : {};

function directDependencies(manifest: PackageJson): Set<string> {
  return new Set(
    DEFAULT_FIELDS.flatMap(field => {
      const deps = manifest[field];
      return isPlainObject(deps) ? Object.keys(deps) : [];
    })
  );
}

interface TemporaryPackages {
  /** The minimal package.json of the project. */
  stub: Record<string, unknown>;
  /** In a workspace member, the root's package.json as npm is to see it. */
  rootStub?: Record<string, unknown>;
  /** Other package.json files of the workspace that npm is to see rewritten, by path. */
  rewritten: Map<string, Record<string, unknown>>;
  /** Every package.json whose `workspace:` ranges were rewritten, the root's included. */
  rewrittenFiles: string[];
  kept: InstalledPackages;
}

/**
 * npm reads the package.json of every workspace member, and of every package it links, and
 * fails on any `workspace:` range. Those of the root and of members other than the project are
 * rewritten. In a member, as Yarn would publish them: npm links the workspace packages that
 * satisfy them. In the root, npm does not see a workspace, since its stub has no `workspaces`,
 * so they become `file:` ranges, which npm links too.
 */
function rewriteWorkspace(workspace: Workspace): Map<string, Record<string, unknown>> {
  const packages = readWorkspacePackages(workspace);
  const rewritten = new Map<string, Record<string, unknown>>();
  for (const dir of workspace.dirs) {
    if (dir === workspace.project) {
      continue;
    }
    const file = path.join(dir, MAIN_PACKAGE_FILE);
    let manifest: PackageJson;
    try {
      manifest = readJsonFile<PackageJson>(file);
    } catch {
      continue; // Missing or broken: npm decides what to make of it.
    }
    const copy = rewriteWorkspaceRanges(manifest, dir, packages, {
      root: workspace.root,
      asFile: !workspace.member,
    });
    if (copy) {
      rewritten.set(file, copy);
    }
  }
  return rewritten;
}

/**
 * The minimal package.json npm sees: the requested packages, plus those already in
 * node_modules at their current versions, since npm deletes anything not asked for.
 *
 * In a workspace member npm installs only what the member asks for, but takes overrides from
 * the root. The root's package.json is then replaced by a copy that differs only in those.
 */
function createTemporaryPackages(
  packages: readonly PackageSpec[],
  lockfile: Lockfile | null,
  installed: InstalledPackages,
  workspace: Workspace
): TemporaryPackages {
  const main = readPackage(workspace.project);
  const root = workspace.member ? readPackage(workspace.root) : main;
  const requested = packages.reduce<Record<string, string>>((deps, { name, version }) => {
    deps[name] = version || '*';
    return deps;
  }, {});
  // npm rejects an override that differs from a direct dependency of the root, so the
  // overrides of the root's own dependencies stay as they are.
  const rootDependencies = workspace.member ? directDependencies(root) : new Set<string>();
  const aligned = Object.fromEntries(
    Object.entries(requested).filter(([name]) => !rootDependencies.has(name))
  );
  const own = alignOverrides(readOverrides(root, lockfile?.manager), aligned);
  // Pins from the lock leave alone what the user overrides, what is installed already and,
  // for the same reason as above, the root's own dependencies.
  const skip = overriddenNames(own);
  Object.keys(installed).forEach(name => skip.add(name));
  rootDependencies.forEach(name => skip.add(name));
  const overrides = { ...own, ...lockfile?.overrides?.(requested, skip) };
  // A package that is overridden must not also be a dependency with another version.
  const overridden = new Set(Object.keys(overrides).map(keyName));
  const kept = Object.fromEntries(
    Object.entries(installed).filter(([name]) => !(name in requested) && !overridden.has(name))
  );
  const dependencies = {
    ...requested,
    ...Object.fromEntries(Object.entries(kept).map(([name, { spec }]) => [name, spec])),
  };
  // Keeping the name stops npm from renaming this package's link in a workspace.
  const name = typeof main.name === 'string' ? main.name : '';
  const keepName = name !== '' && !(name in dependencies);
  // npm links a member without a name under the name of its folder, so it stays nameless.
  const nameless = workspace.member !== '' && name === '';

  const rewritten = rewriteWorkspace(workspace);
  const rewrittenFiles = [...rewritten.keys()];
  const stub = {
    ...(nameless ? {} : { name: keepName ? name : TEMP_PACKAGE_NAME }),
    version: typeof main.version === 'string' ? main.version : '1.0.0',
    private: true,
    [TEMP_MARKER]: true,
    dependencies,
    ...(workspace.member ? {} : withOverrides(overrides)),
  };
  if (!workspace.member) {
    return { stub, rewritten, rewrittenFiles, kept };
  }

  const rootFile = path.join(workspace.root, MAIN_PACKAGE_FILE);
  const { overrides: _overrides, ...rest } = rewritten.get(rootFile) || root;
  rewritten.delete(rootFile);
  const rootStub = { ...rest, [TEMP_MARKER]: true, ...withOverrides(overrides) };
  return { stub, rootStub, rewritten, rewrittenFiles, kept };
}

/** Directories in node_modules that mark it as another package manager's, and its name. */
const STORES: ReadonlyArray<[dir: string, manager: string]> = [
  ['.pnpm', 'pnpm'],
  ['.bun', 'Bun'],
];

const toJson = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

/** Restores every file even if some fail, then reports the failures. */
function restoreAll(backups: readonly FileBackup[]): void {
  const failures: string[] = [];

  for (const backup of backups) {
    try {
      unstashFile(backup);
    } catch (err) {
      failures.push(`${backup.originalPath} (backup: ${backup.backupPath}): ${errorMessage(err)}`);
    }
  }

  if (failures.length > 0) {
    throw new PiciError('RESTORE_FAILED', `Could not restore: ${failures.join('; ')}`);
  }
}

/** Yarn's registry settings for npm, or nothing if they cannot be applied, which is reported. */
function applyRegistrySettings(registry: RegistrySettings | undefined): NpmConfig | undefined {
  if (!registry) {
    return undefined;
  }
  try {
    const config = createNpmConfig(registry);
    logInfo(`Using the registry settings from ${registry.sources.join(', ')}.`);
    return config;
  } catch (err) {
    logWarn(
      `Not using the registry settings from ${registry.sources.join(', ')}: ${errorMessage(err)}`
    );
    return undefined;
  }
}

/**
 * Installs only `packages` by temporarily replacing package.json with a minimal one.
 * The original package.json and lock files are restored whether npm succeeds, fails
 * or is interrupted. Call it inside `withWorkspace`.
 */
export async function installPackages(
  packages: readonly PackageSpec[],
  options: InstallOptions = {}
): Promise<void> {
  if (packages.length === 0) {
    return;
  }

  const lockfile = options.lockfile || null;
  const workspace = options.workspace || findWorkspace();
  // Read before the lock file is swapped for one that would look like Yarn 1's.
  const registry = readRegistrySettings();
  const { stub, rootStub, rewritten, rewrittenFiles, kept } = createTemporaryPackages(
    packages,
    lockfile,
    readInstalledPackages(workspace),
    workspace
  );
  // Absolute paths of the files npm is to see, and their contents.
  const temporary = new Map([[path.join(workspace.project, MAIN_PACKAGE_FILE), toJson(stub)]]);
  if (rootStub) {
    temporary.set(path.join(workspace.root, MAIN_PACKAGE_FILE), toJson(rootStub));
  }
  for (const [file, manifest] of rewritten) {
    temporary.set(file, toJson({ ...manifest, [TEMP_MARKER]: true }));
  }
  if (lockfile?.render) {
    // Always one of LOCK_FILES, so whatever is there is stashed first and restored after.
    const file = path.join(workspace.root, lockfile.renderAs || lockfile.file);
    temporary.set(file, lockfile.render(stub, kept));
  }

  const backups: FileBackup[] = [];
  // Files put in place, so cleanup can never delete one that belongs to the user.
  const created: string[] = [];
  const trap = trapSignals();
  let npmConfig: NpmConfig | undefined;

  try {
    for (const [file, content] of temporary) {
      writeNewFile(`${file}${TEMP_SUFFIX}`, content);
    }

    for (const dir of new Set([workspace.project, workspace.root])) {
      for (const file of [...LOCK_FILES, MAIN_PACKAGE_FILE]) {
        backups.push(stashFile(path.join(dir, file)));
      }
    }
    for (const file of rewritten.keys()) {
      backups.push(stashFile(file));
    }

    for (const file of temporary.keys()) {
      fs.renameSync(`${file}${TEMP_SUFFIX}`, file);
      created.push(file);
    }

    // pnpm, and Bun's isolated installs, keep packages in such a store and link to them.
    const store = STORES.find(([dir]) =>
      fs.existsSync(path.join(workspace.root, 'node_modules', dir))
    );
    if (store) {
      logWarn(
        `node_modules was created by ${store[1]}, which npm often cannot install into. If npm fails, delete node_modules and run pici again.`
      );
    }
    logInfo(`Installing packages (${packages.map(formatPackageSpec).join(', ')}) using npm...`);
    if (options.npmArgs && options.npmArgs.length > 0) {
      logInfo(`Passing to npm: ${redactNpmArgs(options.npmArgs).join(' ')}`);
    }
    if (workspace.member) {
      logInfo(`Installing into the workspace root at ${displayPath(workspace.root)}`);
    }
    if (rewrittenFiles.length > 0) {
      const files = rewrittenFiles.map(displayPath).sort().join(', ');
      logInfo(`npm sees the workspace: ranges in ${files} rewritten.`);
    }
    const keptCount = Object.keys(kept).length;
    if (keptCount > 0) {
      logInfo(`Keeping the ${keptCount} other package(s) already in node_modules.`);
    }
    npmConfig = applyRegistrySettings(registry);
    await runNpmInstall(trap, options, npmConfig?.env);
  } finally {
    try {
      npmConfig?.dispose();
    } catch (err) {
      // It holds credentials, so its removal must not go unnoticed.
      logWarn(`Could not delete ${npmConfig?.file}: ${errorMessage(err)}`);
    }
    try {
      for (const file of temporary.keys()) {
        fs.rmSync(`${file}${TEMP_SUFFIX}`, { force: true });
      }
      // Anything that was not there to begin with is removed rather than restored.
      for (const { originalPath, exists } of backups) {
        if (!exists && created.includes(originalPath)) {
          fs.rmSync(originalPath, { force: true });
        }
      }
    } finally {
      try {
        restoreAll(backups);
      } finally {
        trap.dispose();
      }
    }
  }
}
