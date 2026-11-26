# AGENTS.md

Guidance for AI agents and scripts, both using pici and working on this repo.

## Using pici

Run non-interactively: `npx --yes pici@<version> <command> --json`. Pin a version for reproducible builds.

| Command | Effect |
| --- | --- |
| `pici install <package...>` | Install packages; versions come from `package.json` unless given as `name@version` |
| `pici install [file.json]` | Install the packages in a custom file (default `package.custom.json`) |
| `pici add <package...> [file.json]` | Add packages to a custom file; never edits `package.json` |
| `pici restore` | Recover original files after a run that was killed |

| Option | Effect |
| --- | --- |
| `--json` | Print exactly one JSON object to stdout; logs and npm output go to stderr |
| `--dry-run` | Resolve and report without changing anything |
| `--no-lockfile` | Ignore lock files and use the ranges in `package.json` |
| `--fields=a,b` | `package.json` fields to read versions from, in priority order |
| `--help`, `--version` | Print help or version |
| `-- <npm options>` | `install` only: pass everything after `--` to npm unchanged, after pici's own arguments |

Recommended flow: run with `--dry-run --json`, check `packages`, `skipped` and `npmArgs`, then run without `--dry-run`. Put pici's options before `--`: after it, even `--json` and `--dry-run` belong to npm.

Versions come from `npm-shrinkwrap.json`, `package-lock.json`, `yarn.lock` (Yarn 1 and later), `pnpm-lock.yaml` (pnpm 7 and later) or `bun.lock` (Bun 1.2 and later), including transitive dependencies; `lockfile` in the result names the one used, or is null. The npm locks come first, then `yarn.lock`, `pnpm-lock.yaml` and `bun.lock`, unless `packageManager` names Yarn, pnpm or Bun: then its lock comes first. `pnpm-lock.yaml` versions reach npm as overrides keyed by version, which apply only where a range allows them; `bun.lock` versions reach npm as a temporary `yarn.lock`, removed afterwards. Overrides, resolutions and `pnpm.overrides` are applied. The binary `bun.lockb` is not read.

Packages already in `node_modules` are kept as they are.

In a workspace member (`cd packages/app && pici install lib`), versions come from the member's `package.json`, pins from the lock file at the workspace root, and `overrides`/`resolutions` from the root's `package.json`. npm installs into the root, adding only the requested packages. The root's `package.json` and lock files are swapped and restored too; `pici restore` can be run in the root or any member, and `.pici.lock` is taken at the root. Paths in the result (`lockfile`, `restored`) are relative to the current directory, e.g. `../../package-lock.json`. `workspace:` ranges (Yarn 2+) in the root or any member work: while npm runs, it sees every such `package.json` rewritten as Yarn publishes it (`workspace:*` becomes the member's version, `workspace:^` `^` + that version, `workspace:<range>` the range, `workspace:<path>` the version of the member there), or, run in the root, with `file:` paths, so npm links the members; those files are restored and covered by `pici restore` too. A requested package declared with `workspace:` resolves the same way, and `packages` in the result shows what npm got (`^2.0.0`, or `file:packages/utils` in the root). A range that names no member becomes `*` with a warning on stderr. Workspaces declared only in `pnpm-workspace.yaml` are not recognised.

In Yarn projects, the registries and credentials in `.yarnrc.yml`, `~/.yarnrc.yml` and `YARN_*` variables (Yarn 2+), or the registries in `.yarnrc` (Yarn 1), are passed to npm in a temporary user config outside the project, readable only by the user and deleted when npm exits. The project's `.npmrc` and `npm_config_*` variables win over them. Credentials never appear in logs or JSON output. A `pici-npmrc-*` directory left in the system's temporary directory by a SIGKILL holds credentials and can be deleted.

`install` runs npm, including the lifecycle scripts of the installed packages. Do not run it on untrusted input; to install without running any scripts, add `-- --ignore-scripts`.

### Options for npm

`pici install react -- --ignore-scripts --omit=optional` runs `npm install` with pici's arguments followed by `--ignore-scripts --omit=optional`. Every argument after `--` must be an option: join values with `=` (`--omit=dev`, not `--omit dev`) and list packages before `--`. pici refuses, with `USAGE`, the npm options that would break its guarantees, in any spelling npm accepts (`-g`, `--no-save`, `--prefi=x`, `-gf`, `--tag=-g`):

| Refused | Why |
| --- | --- |
| `--global`, `-g`, `--location` | npm would install the project globally |
| `--prefix`, `-C` | npm would install another directory's packages |
| `--workspace`, `-w`, `--workspaces`, `--include-workspace-root` | npm would install workspaces pici did not select |
| `--save`, `-S` | npm would write a `package-lock.json`, which pici does not remove if there was none |
| `--package-lock`, `--package-lock-only`, `--shrinkwrap` | npm would ignore the versions pici pins, or install nothing; use pici's `--no-lockfile` |
| `--dry-run` | npm would install nothing; use pici's `--dry-run` before `--` |

On Windows npm runs through `cmd.exe`, so arguments after `--` may only contain letters, digits and `@ + = : , . / \ _ ~ -`. Set other values in `.npmrc` or `npm_config_*` environment variables.

### JSON output

Success. `install` returns `packages`, `skipped`, `lockfile` and `npmArgs` (the arguments after `--`, `[]` without; credential values such as `--//host/:_authToken=…` and passwords in URLs are shown as `***`), `add` returns `file` and `added`, `restore` returns `restored`:

```json
{
  "ok": true,
  "command": "install",
  "dryRun": false,
  "packages": [{ "name": "react", "version": "18.2.0" }],
  "skipped": [],
  "lockfile": "package-lock.json",
  "npmArgs": ["--ignore-scripts"]
}
```

`skipped` lists custom-file entries with no version anywhere. They are not an error, so check for them.

Failure:

```json
{
  "ok": false,
  "command": "install",
  "exitCode": 1,
  "error": { "code": "PACKAGE_NOT_FOUND", "message": "Not found in package.json: 'react'" }
}
```

`command` is null if the arguments could not be parsed.

| Code | What to do |
| --- | --- |
| `USAGE` | Fix the arguments (exit code 2); also for refused npm options after `--` |
| `FILE_NOT_FOUND` | Create the file or fix the path |
| `INVALID_FILE` | Fix the JSON |
| `INVALID_PACKAGE` | Fix the package name or version |
| `PACKAGE_NOT_FOUND` | Add it to `package.json`, pass `name@version`, or widen `--fields` |
| `UNSUPPORTED_VERSION` | `catalog:`, `patch:` and similar, or a `workspace:` range that names no other member of a workspace, cannot be installed by npm; pass `name@version` |
| `LOCKED` | Wait for the other pici process, then retry |
| `RESTORE_REQUIRED` | Run `pici restore`, then retry |
| `RESTORE_CONFLICT` | Ask a human; do not delete either copy |
| `RESTORE_FAILED` | Ask a human; the message names the backup that holds the original |
| `NPM_NOT_FOUND` | Install npm or fix `PATH` |
| `NPM_FAILED` | Read npm's output on stderr; the exit code is npm's |
| `INTERRUPTED` | Retry if appropriate; the exit code is 128 + the signal number |
| `UNEXPECTED` | Report a bug |

Never delete `*.pici.backup` files: one may be the only copy of the original.

## Working on this repo

- `yarn verify` runs lint, formatting, types and tests with coverage. CI also runs `scripts/smoke.mjs` on the oldest Node in `engines`, which is older than the test tools support, so `src/` and that script must not use Node or JavaScript APIs newer than that Node.
- `src/` holds the code with unit tests next to it; `test/` holds end-to-end, fault-injection and docs tests. `test/e2e/lockfile.e2e.test.ts` runs real npm against a local registry.
- Tests use real temporary directories and a fake `npm` on `PATH` (`test/helpers/fake-npm`; set `FAKE_NPM_ROOT` to also record a workspace root's files, and `FAKE_NPM_WATCH`, directories joined by the path delimiter, for others such as members). Do not mock `fs` except to inject failures.
- Each test project has its own `HOME`, and in-process tests clear `YARN_*` and `npm_config_userconfig`, so the registry settings of the machine never play a part. The fake npm records only the temporary user config pici writes, never a real one.
- Invariant: after any exit except SIGKILL, `package.json` and all lock files, including those of the workspace root when run in a member and the `package.json` of every member whose `workspace:` ranges were rewritten, are byte-for-byte unchanged. Test every new failure path for it.
- Throw `PiciError` with a code; never call `process.exit`, which skips cleanup.
- A new error code or option must be documented above; `test/docs.test.ts` enforces it.
