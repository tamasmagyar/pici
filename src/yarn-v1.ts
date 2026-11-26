import { normalizeRange } from './version-spec';

/** A lock entry: the `name@range` descriptors that resolved to one package. */
export interface YarnEntry {
  descriptors: string[];
  version?: string;
  /** `name@npm:1.2.3` for a package from the registry, as Yarn 2+ writes it. */
  resolution?: string;
  integrity?: string;
}

/** Splits `@scope/name@range` at the separator. */
export function splitDescriptor(descriptor: string): [name: string, range: string] {
  const at = descriptor.indexOf('@', 1);
  return at === -1 ? [descriptor, ''] : [descriptor.slice(0, at), descriptor.slice(at + 1)];
}

/**
 * npm reads a registry.yarnpkg.com URL in a Yarn lock as "this version, from the registry
 * configured for this package", scopes included, so the lock works with any registry. The
 * configured one must not be put here: npm would fetch any other URL as a plain tarball,
 * ignoring the project's `.npmrc` and registries whose tarballs live elsewhere.
 */
function tarballUrl(name: string, version: string): string {
  const base = name.slice(name.indexOf('/') + 1);
  return `https://registry.yarnpkg.com/${name}/-/${base}-${version}.tgz`;
}

const INTEGRITY = /^sha\d+-[A-Za-z0-9+/]+=*$/;

/**
 * npm understands Yarn 1 locks natively, so other locks that record the range each version
 * was chosen for are converted to that format. Only packages from the registry are kept.
 */
export function renderAsYarnV1(entries: readonly YarnEntry[]): string {
  const blocks: string[] = [];

  for (const { descriptors, version, resolution, integrity } of entries) {
    const resolved = /^((?:@[^/@]+\/)?[^/@]+)@npm:([^:]+)$/.exec(resolution || '');
    if (!resolved || !version) {
      continue; // Workspaces, patches, git and custom registry URLs.
    }
    const keys = descriptors
      .map(splitDescriptor)
      .filter(([, range]) => !/^(?!npm:)[a-z+]+:/.test(range))
      .map(([name, range]) => `${name}@${normalizeRange(range)}`)
      .filter(key => !/["\r\n]/.test(key))
      .map(key => `"${key}"`);
    if (keys.length > 0) {
      blocks.push(
        `${keys.join(', ')}:\n  version "${version}"\n` +
          `  resolved "${tarballUrl(resolved[1], resolved[2])}"\n` +
          (integrity && INTEGRITY.test(integrity) ? `  integrity ${integrity}\n` : '')
      );
    }
  }

  return `# yarn lockfile v1\n\n\n${blocks.join('\n')}`;
}
