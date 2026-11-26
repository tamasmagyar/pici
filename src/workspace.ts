import * as fs from 'node:fs';
import * as path from 'node:path';
import { BACKUP_SUFFIX, MAIN_PACKAGE_FILE } from './constants';
import { isPlainObject } from './file-utils';

/**
 * Where pici works. Run in a member of an npm, Yarn or Bun workspace, npm installs into the
 * workspace root, using the root's package.json, lock file and node_modules.
 */
export interface Workspace {
  /** The directory pici runs in, whose package.json the versions come from. */
  project: string;
  /** Where npm installs: the workspace root of a member, otherwise the project itself. */
  root: string;
  /** The project's path inside the root, with `/` separators, or '' if it is not a member. */
  member: string;
  /** Every directory with files pici may have swapped: the project, root and all members. */
  dirs: string[];
}

const toPosix = (file: string) => file.split(path.sep).join('/');

function readManifest(dir: string): Record<string, unknown> | undefined {
  // A run that was killed may have left only the backup of package.json.
  for (const file of [MAIN_PACKAGE_FILE, `${MAIN_PACKAGE_FILE}${BACKUP_SUFFIX}`]) {
    try {
      const value: unknown = JSON.parse(
        fs.readFileSync(path.join(dir, file), 'utf-8').replace(/^\uFEFF/, '')
      );
      return isPlainObject(value) ? value : undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return undefined;
      }
    }
  }
  return undefined;
}

/** The member patterns of a workspace root: npm's array, or Yarn's `{ packages: [...] }`. */
export function readWorkspacePatterns(manifest: unknown): string[] | undefined {
  if (!isPlainObject(manifest)) {
    return undefined;
  }
  const { workspaces } = manifest;
  const list = isPlainObject(workspaces) ? workspaces.packages : workspaces;
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : undefined;
}

function splitPattern(pattern: string): string[] {
  return pattern
    .replace(/\\/g, '/')
    .split('/')
    .filter(segment => segment !== '' && segment !== '.');
}

function matchSegment(pattern: string, name: string): boolean {
  // Like npm's glob, wildcards do not match names starting with a dot.
  if (name.startsWith('.') && !pattern.startsWith('.')) {
    return false;
  }
  const source = pattern
    .split('')
    .map(char =>
      char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.+^${}()|[\]\\]/, '\\$&')
    )
    .join('');
  return new RegExp(`^${source}$`).test(name);
}

function matchSegments(pattern: readonly string[], segments: readonly string[]): boolean {
  if (pattern.length === 0) {
    return segments.length === 0;
  }
  const [head, ...rest] = pattern;
  if (head === '**') {
    return (
      matchSegments(rest, segments) ||
      (segments.length > 0 &&
        !segments[0].startsWith('.') &&
        matchSegments(pattern, segments.slice(1)))
    );
  }
  return (
    segments.length > 0 && matchSegment(head, segments[0]) && matchSegments(rest, segments.slice(1))
  );
}

/**
 * Whether a directory, given relative to the root with `/` separators, is a member.
 * Supports `*`, `?`, `**` and `!` exclusions, applied in order as npm does.
 */
export function isMember(patterns: readonly string[], relative: string): boolean {
  const segments = relative.split('/').filter(Boolean);
  if (segments.length === 0 || segments.includes('node_modules')) {
    return false;
  }
  let member = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (matchSegments(splitPattern(negated ? pattern.slice(1) : pattern), segments)) {
      member = !negated;
    }
  }
  return member;
}

function hasManifest(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, MAIN_PACKAGE_FILE)) ||
    fs.existsSync(path.join(dir, `${MAIN_PACKAGE_FILE}${BACKUP_SUFFIX}`))
  );
}

/** The member directories of a workspace root, as absolute paths. */
export function findMembers(root: string, patterns: readonly string[]): string[] {
  const positive = patterns.filter(pattern => !pattern.startsWith('!')).map(splitPattern);
  const depth = positive.some(segments => segments.includes('**'))
    ? Infinity
    : Math.max(0, ...positive.map(segments => segments.length));
  const members: string[] = [];

  const walk = (dir: string, relative: string[]) => {
    if (relative.length > 0 && isMember(patterns, relative.join('/')) && hasManifest(dir)) {
      members.push(dir);
    }
    if (relative.length >= depth) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        walk(path.join(dir, entry.name), [...relative, entry.name]);
      }
    }
  };

  walk(root, []);
  return members;
}

/**
 * Finds the workspace the directory belongs to the way npm does: the nearest ancestor whose
 * `workspaces` include it.
 */
export function findWorkspace(project: string = process.cwd()): Workspace {
  let root = project;
  let member = '';

  for (let dir = path.dirname(project); ; dir = path.dirname(dir)) {
    const patterns = readWorkspacePatterns(readManifest(dir));
    const relative = toPosix(path.relative(dir, project));
    if (patterns && isMember(patterns, relative)) {
      root = dir;
      member = relative;
      break;
    }
    if (path.dirname(dir) === dir) {
      break;
    }
  }

  const patterns = readWorkspacePatterns(readManifest(root));
  const members = patterns ? findMembers(root, patterns) : [];
  return { project, root, member, dirs: [...new Set([project, root, ...members])] };
}
