# pici

Minimal CLI to install a subset of dependencies from your main `package.json`.

[![npm version](https://img.shields.io/npm/v/pici.svg)](https://npmjs.org/package/pici)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Install only the dependencies you need from your main `package.json`, saving time and disk space. Perfect for monorepos, microservices, CI/CD, or when you only need a few tools.

**How it works:** Temporarily replaces `package.json` with a minimal one containing only the packages you want, runs `npm install`, then puts your original files back. `pnpm-lock.yaml` is only read. `package.json`, `package-lock.json`, `npm-shrinkwrap.json` and `yarn.lock` are restored byte for byte whether the install succeeds, fails, or is interrupted (Ctrl+C, SIGTERM). In a [workspace](#workspaces-monorepos), so are those of the workspace root, and the `package.json` of every member whose `workspace:` ranges npm is shown rewritten.

> **Note:** If pici itself is killed outright (SIGKILL, power loss), your originals are kept as `*.pici.backup`. Run `pici restore` to put them back. pici refuses to install until you do.

## Installation

Requires Node.js 16 or later and npm 7 or later.

### Local development

```bash
npm install -g pici
# or
yarn global add pici
```

### CI/CD (recommended)

```bash
# Use npx with a fixed version for reproducible builds (--yes auto-accepts installation prompt)
npx --yes pici@4.0.0
# or shorthand
npx -y pici@4.0.0
# or use latest (not recommended for CI)
npx --yes pici
```

## Usage

### Example workflow

```bash
# 1. Add packages to a custom file (creates package.custom.json if it doesn't exist)
# If installed globally:
pici add react
pici add lodash package.test.json  # Or use a custom file name
# Or using npx:
npx --yes pici add react
npx --yes pici add lodash package.test.json

# 2. Install from the custom file
# If installed globally:
pici install                      # Uses package.custom.json by default
pici package.test.json           # Or specify a custom file
# Or using npx:
npx --yes pici install
npx --yes pici package.test.json
```

### Install packages by name

```bash
pici install react               # Version from package.json
pici install react lodash        # Several at once
pici install react@18.2.0        # Explicit version
```

If any package is not found in `package.json`, nothing is installed.

### Add packages to a custom file

```bash
pici add lodash                     # Adds to package.custom.json
pici add lodash react@18            # Several, optionally with a version
pici add lodash package.test.json   # Adds to a custom file
```

Adding a package again without a version keeps the version already pinned in the file.

### Custom file format

Create a JSON file (e.g., `package.test.json`):

```json
{
  "dependencies": {
    "react": "",
    "lodash": "4.17.21"
  }
}
```

Then run `pici install package.test.json`, or just `pici package.test.json`.

- Empty version (`react`): uses the version from the main `package.json`
- Specified version (`lodash`): installs that version

### Specify dependency fields

```bash
pici install --fields=dependencies,devDependencies
```

By default, reads from `dependencies`, `devDependencies`, `peerDependencies`, and `optionalDependencies`. If a package is in several, the first field listed wins.

### Versions and lock files

Versions come from your lock file when there is one, so installs are reproducible. This includes the dependencies of the packages you install.

| Project | Lock file | Forced versions |
| --- | --- | --- |
| npm | `npm-shrinkwrap.json`, `package-lock.json` | `overrides` |
| Yarn 1 | `yarn.lock` | `resolutions` |
| Yarn 2 and later | `yarn.lock` | `resolutions` |
| pnpm 7 and later | `pnpm-lock.yaml` | `pnpm.overrides`, `resolutions` |
| Bun 1.2 and later | `bun.lock` | `overrides`, `resolutions` |

- A version you give yourself (`react@18.2.0`, or in a custom file) always wins.
- Use `--no-lockfile` to ignore lock files.
- pici always installs with npm into `node_modules`, also in Yarn, pnpm and Bun projects, so their patches are not applied. Registry settings in Yarn's configuration are passed on to npm; see below.
- With a `yarn.lock` or `bun.lock`, transitive versions are pinned when `node_modules` is empty; otherwise npm keeps what is already installed if it fits.
- `pnpm-lock.yaml` is used if `packageManager` in `package.json` names pnpm, and otherwise only when there is no npm or Yarn lock. It records versions but not the ranges they were chosen for, so pici passes them to npm as `overrides` keyed by version (`"ms@2.1.3": "2.1.3"`), which npm applies only where a range allows that version. Where the lock has several versions of a package, npm gets the newest one that fits. Prerelease versions, aliases, and git, file and link dependencies are not pinned. Overrides in `pnpm-workspace.yaml` are not read. npm often cannot install into a `node_modules` that pnpm created, so start from a fresh checkout.
- `bun.lock` is used if `packageManager` in `package.json` names Bun, and otherwise only when there is no npm, Yarn or pnpm lock. npm cannot read it, so while npm runs, pici gives it the same versions as a temporary `yarn.lock`, which it deletes afterwards (a `yarn.lock` of your own is set aside and put back byte for byte). Like Bun, pici applies `overrides`, or `resolutions` if there are none. Packages from git, tarball URLs, paths and workspaces are not pinned, and neither are aliases you request yourself. Registry settings in `bunfig.toml` are not passed on to npm; Bun also reads `.npmrc`, so put them there. npm often cannot install into a `node_modules` that Bun's isolated installs created (with a `node_modules/.bun` folder), so start from a fresh checkout. The binary `bun.lockb` of Bun 1.1 and older is not read; Bun 1.2 and later convert it with `bun install --save-text-lockfile --frozen-lockfile --lockfile-only`.
- Packages already in `node_modules`, including links to workspace members, stay as they are, so pici can run several times in a row.
- `catalog:`, `patch:`, `portal:`, `link:` and other versions npm does not understand are reported as errors. So is `workspace:`, except in a workspace; see [below](#workspaces-monorepos).

### Pass options to npm

```bash
pici install react -- --ignore-scripts         # Don't run lifecycle scripts
pici install -- --omit=optional                 # From package.custom.json
pici install react -- --registry=https://registry.example.com/
```

Everything after `--` goes to `npm install` unchanged, after pici's own arguments, so put pici's options such as `--json` and `--dry-run` before it. Only options are accepted: join values with `=` (`--omit=dev`) and list packages before `--`. A dry run shows the options without running npm.

Credentials in these options, such as `--//registry.example.com/:_authToken=…` or a password in a URL, reach npm unchanged but are shown as `***` in pici's logs, messages and `--json` output.

pici refuses the few npm options that would break its guarantees, in any spelling npm accepts:

- `--global`, `--location`, `--prefix`: npm would install outside this project.
- `--workspace`, `--workspaces`, `--include-workspace-root`: npm would install workspaces you did not select.
- `--save`: npm would write a `package-lock.json`.
- `--package-lock`, `--package-lock-only`, `--shrinkwrap`: npm would ignore the versions pici pins; use `--no-lockfile`.
- `--dry-run`: use pici's own `--dry-run`.

On Windows, npm runs through `cmd.exe`, so these options may only contain letters, digits and `@ + = : , . / \ _ ~ -`. Put other values in `.npmrc` or `npm_config_*` environment variables.

### Workspaces (monorepos)

Run pici in a member of an npm, Yarn or Bun workspace to install some of that member's dependencies:

```bash
cd packages/app
pici install lib
```

- Versions come from the member's `package.json`, pinned by the lock file at the workspace root. The `overrides` and `resolutions` of the root apply, as with npm and Yarn; a member's own are ignored.
- npm installs into the root's `node_modules` (or the member's, where it has to nest a package), as a normal install would. Only the requested packages and their dependencies are added; nothing already installed is removed, and neither the root's dependencies nor those of other members are installed.
- While npm runs, the root's `package.json` and lock files are swapped as well, and restored byte for byte like the member's. `pici restore` works from the root or from any member, and only one pici run per workspace can be active at a time.
- The root is found as npm finds it: the nearest parent folder whose `workspaces` (an array, or Yarn's `{ "packages": [...] }`) include the member. Patterns may use `*`, `?`, `**` and `!` exclusions; braces and character classes are not supported.
- npm reads the root's `.npmrc`, not the member's.
- `workspace:` ranges (Yarn 2+) work, although npm does not understand them; see below.
- Run in the workspace root itself, pici installs into the root like in any other project, keeping the links to members already in `node_modules`.
- Workspaces that only `pnpm-workspace.yaml` declares are not recognised.

#### `workspace:` ranges

npm fails on a whole workspace if any `package.json` in it has a `workspace:` range. While npm runs, pici therefore shows it a copy of each such `package.json`, the root's and every member's, with the ranges rewritten as Yarn publishes them:

| Range | Becomes, for a member at version `2.0.0` |
| --- | --- |
| `workspace:*` | `2.0.0` |
| `workspace:^`, `workspace:~` | `^2.0.0`, `~2.0.0` |
| `workspace:^2.0.0` and other ranges | `^2.0.0` |
| `workspace:../utils`, `workspace:packages/utils` | `2.0.0`, the version of the member at that path: relative to the `package.json`, else to the root |

npm then links each member whose version satisfies the range, as Yarn does. Run in the root, pici shows npm `file:` paths to the members instead (`file:../utils`), since npm does not see a workspace there. The originals are restored byte for byte like the other files, and `pici restore` covers them.

A package you ask for that is declared with a `workspace:` range installs that member: in `packages/app`, `pici install @my/utils` installs `@my/utils@^2.0.0`, which npm links. In the root it installs `file:packages/utils`. If the range does not name another member, pici fails with `UNSUPPORTED_VERSION`.

A range that names no member of the workspace, or one without a version, becomes `*`, and pici warns. For a name that is not a member, npm may then install a package of that name from the registry. npm cannot link the workspace root itself into a member.

### Registries in Yarn projects

npm does not read Yarn's configuration, so in a Yarn project pici passes the registry settings on to npm:

- Yarn 2 and later: `npmRegistryServer`, `npmAuthToken`, `npmAuthIdent`, `npmScopes` (registry and credentials per scope), `npmRegistries` (credentials per registry), `httpProxy`, `httpsProxy`, `caFilePath` and `enableStrictSsl`. They are read as Yarn reads them: from `.yarnrc.yml` (or the file `YARN_RC_FILENAME` names) in the project directory and every directory above it, the closest winning, from `~/.yarnrc.yml`, and from `YARN_*` environment variables, which win over every file. `${VAR}`, `${VAR:-default}` and `${VAR-default}` are replaced.
- Yarn 1: `registry` and `@scope:registry` from `.yarnrc`. Yarn 1 reads credentials from `.npmrc`, as npm does.

pici writes them, together with your own user config (`~/.npmrc`, or the file `NPM_CONFIG_USERCONFIG` names), to a temporary user config outside the project that only you can read. npm uses it in place of your user config, and pici deletes it when npm exits, whether it succeeds, fails or is interrupted. So:

- The project's `.npmrc` and `npm_config_*` environment variables win over Yarn's settings.
- Yarn's settings win over your user config where both set the same thing; the rest of it applies as usual.
- Credentials are never written into the project, logged or put in the `--json` output.

Settings pici cannot read, such as a missing environment variable, or lists and multi-line strings where it expects a value, are reported and ignored. npm sends a registry's credentials with every request to it, also where Yarn would only with `npmAlwaysAuth`. If pici is killed outright (SIGKILL), the temporary config can remain in the system's temporary directory, in a `pici-npmrc-*` directory you can delete.

### Options

| Option | Effect |
| --- | --- |
| `--dry-run` | Show what would happen without changing anything |
| `--json` | Print one JSON result to stdout; logs go to stderr |
| `--no-lockfile` | Ignore lock files and use the ranges in `package.json` |
| `--fields=<a,b>` | Dependency fields to read, in priority order |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show the version |
| `-- <npm options>` | Pass the options that follow to npm (`install` only) |

Exit codes: `0` success, `1` failure, `2` usage error. If npm fails, pici exits with npm's code; if interrupted, with 128 + the signal number.

## AI agents and scripts

Use `--json` for machine-readable results with stable error codes, and `--dry-run` to preview. See [AGENTS.md](AGENTS.md) for the full contract.

## Development

```bash
yarn install
yarn test     # Builds, then runs unit and end-to-end tests (no registry needed)
yarn verify   # Lint, formatting, types and tests with coverage
yarn smoke    # Runs the built CLI (dist/) through its main commands, offline
```

The test tools need a current Node, but the published CLI supports older ones. `scripts/smoke.mjs` has no dependencies, so it runs on any supported Node; CI builds with a current Node, then runs it on Node 16, 18 and 20. To try an older Node locally, put it first on `PATH` so its npm is used too:

```bash
yarn build
PATH=/path/to/node-v16/bin:$PATH node scripts/smoke.mjs
```

### Releasing

`.github/workflows/release.yml` publishes to npm when a version tag is pushed, using [trusted publishing](https://docs.npmjs.com/trusted-publishers), so no npm token is stored. It checks that the tag matches the version in `package.json`, then verifies, builds and packs the package in a job that cannot publish. A separate job, the only one allowed to publish, publishes that packed file without running any of its scripts, so a compromised dev dependency cannot publish anything. Tags with a pre-release part, such as `v5.0.0-beta.0`, are published with the `next` dist-tag instead of `latest`. It then creates a GitHub release with generated notes.

One-time setup: at https://www.npmjs.com/package/pici/access, add a GitHub Actions trusted publisher with repository `tamasmagyar/pici` and workflow `release.yml`, and allow it to run `npm publish`.

To release:

```bash
npm version 4.2.0 --no-git-tag-version   # or edit "version" in package.json
git commit -am "v4.2.0"
git push origin main
git tag v4.2.0
git push origin v4.2.0
```

Do not also run `npm publish` yourself.

## License

MIT
