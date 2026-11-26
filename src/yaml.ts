/**
 * Reads the subset of YAML that `.yarnrc.yml` files use: nested mappings of scalars. Like
 * Yarn, which reads them with the failsafe schema, it keeps every scalar as a string. Lists,
 * multi-line strings, anchors and the like are left out and reported, never thrown.
 */

export interface YamlMap {
  [key: string]: string | YamlMap;
}

export interface YamlProblem {
  /** 1-based line number. Problems never quote the line, since it may hold a secret. */
  line: number;
  /** Keys leading to the value that could not be read; empty at the top level. */
  path: string[];
  reason: string;
}

interface Block {
  /** Indentation of the line that opened the mapping; its entries are indented further. */
  indent: number;
  map: YamlMap;
  path: string[];
}

interface Quoted {
  value: string;
  /** What follows the closing quote. */
  rest: string;
}

class Unsupported extends Error {}

const newMap = (): YamlMap => Object.create(null);
const isDashItem = (text: string) => /^-(\s|$)/.test(text);

const ESCAPES: Record<string, string> = {
  '0': '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  '\t': '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\x85',
  _: '\xa0',
  L: ' ',
  P: ' ',
};
const HEX_LENGTHS: Record<string, number> = { x: 2, u: 4, U: 8 };

function readDoubleQuoted(text: string): Quoted {
  let value = '';
  for (let i = 1; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      return { value, rest: text.slice(i + 1) };
    }
    if (char !== '\\') {
      value += char;
      continue;
    }
    const code = text[++i];
    if (code in HEX_LENGTHS) {
      const hex = text.slice(i + 1, i + 1 + HEX_LENGTHS[code]);
      if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== HEX_LENGTHS[code]) {
        throw new Unsupported('invalid escape sequence');
      }
      value += String.fromCodePoint(parseInt(hex, 16));
      i += hex.length;
    } else if (code !== undefined && code in ESCAPES) {
      value += ESCAPES[code];
    } else {
      throw new Unsupported('invalid escape sequence');
    }
  }
  throw new Unsupported('strings spanning several lines are not supported');
}

function readSingleQuoted(text: string): Quoted {
  let value = '';
  for (let i = 1; i < text.length; i++) {
    if (text[i] !== "'") {
      value += text[i];
    } else if (text[i + 1] === "'") {
      value += "'";
      i++;
    } else {
      return { value, rest: text.slice(i + 1) };
    }
  }
  throw new Unsupported('strings spanning several lines are not supported');
}

function readQuoted(text: string): Quoted | undefined {
  if (text[0] === '"') return readDoubleQuoted(text);
  if (text[0] === "'") return readSingleQuoted(text);
  return undefined;
}

const isComment = (text: string) => /^(\s+#.*)?\s*$/.test(text);

/** The value after `key:`, which is not empty. */
function readScalar(text: string): string {
  const quoted = readQuoted(text);
  if (quoted) {
    if (!isComment(quoted.rest)) {
      throw new Unsupported('unexpected text after a quoted string');
    }
    return quoted.value;
  }
  if (/^[|>]/.test(text)) throw new Unsupported('block strings are not supported');
  if (/^[[{]/.test(text)) throw new Unsupported('lists and inline mappings are not supported');
  if (/^[&*!]/.test(text)) throw new Unsupported('anchors, aliases and tags are not supported');
  return text.replace(/\s+#.*$/, '').trimEnd();
}

/** Splits `key: value`, returning undefined for a line that is not a mapping entry. */
function readEntry(text: string): { key: string; rest: string } | undefined {
  const quoted = readQuoted(text);
  if (quoted) {
    const colon = /^\s*:(\s|$)/.exec(quoted.rest);
    return colon ? { key: quoted.value, rest: quoted.rest.slice(colon[0].length) } : undefined;
  }
  const colon = /:(\s|$)/.exec(text);
  if (!colon || colon.index === 0 || text[0] === '?') {
    return undefined;
  }
  return { key: text.slice(0, colon.index).trimEnd(), rest: text.slice(colon.index + 1) };
}

export function parseYaml(content: string): { data: YamlMap; problems: YamlProblem[] } {
  const data = newMap();
  const problems: YamlProblem[] = [];
  const stack: Block[] = [{ indent: -1, map: data, path: [] }];
  /** Lines indented more than this, or list items at this indentation, belong to a skipped value. */
  let skip: { indent: number; items: boolean } | undefined;
  /** The mapping just opened by `key:`, which may turn out to be a list instead. */
  let opened: (Block & { parent: YamlMap; key: string }) | undefined;
  /** A scalar that a more indented line would continue. */
  let scalar: { indent: number; parent: YamlMap; key: string; path: string[] } | undefined;

  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  lines.forEach((line, index) => {
    const report = (path: string[], reason: string) =>
      problems.push({ line: index + 1, path, reason });

    if (/^\s*(#.*)?$/.test(line) || /^(---|\.\.\.)(\s|$)|^%/.test(line)) {
      return;
    }
    const indent = /^ */.exec(line)![0].length;
    const text = line.slice(indent).trimEnd();
    if (
      skip &&
      (indent > skip.indent || (indent === skip.indent && skip.items && isDashItem(text)))
    ) {
      return;
    }
    skip = undefined;

    const continued = scalar;
    scalar = undefined;
    if (continued && indent > continued.indent) {
      delete continued.parent[continued.key];
      report(continued.path, 'values spanning several lines are not supported');
      skip = { indent: continued.indent, items: false };
      return;
    }

    if (text[0] === '\t') {
      report(stack[stack.length - 1].path, 'tabs cannot indent YAML');
      skip = { indent, items: false };
      return;
    }

    if (isDashItem(text)) {
      if (opened && indent >= opened.indent && Object.keys(opened.map).length === 0) {
        delete opened.parent[opened.key];
        report(opened.path, 'lists are not supported');
        skip = { indent: opened.indent, items: true };
      } else {
        report(stack[stack.length - 1].path, 'unexpected list item');
        skip = { indent, items: true };
      }
      opened = undefined;
      return;
    }
    opened = undefined;

    while (stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];

    let entry: { key: string; rest: string } | undefined;
    let reason = 'expected "key: value"';
    try {
      entry = readEntry(text);
    } catch (err) {
      reason = (err as Error).message;
    }
    if (!entry) {
      report(parent.path, reason);
      skip = { indent, items: false };
      return;
    }

    const path = [...parent.path, entry.key];
    const rest = entry.rest.trim();
    if (rest === '' || rest[0] === '#') {
      const map = newMap();
      parent.map[entry.key] = map;
      opened = { indent, map, path, parent: parent.map, key: entry.key };
      stack.push(opened);
      return;
    }

    try {
      parent.map[entry.key] = readScalar(rest);
      scalar = { indent, parent: parent.map, key: entry.key, path };
    } catch (err) {
      delete parent.map[entry.key];
      report(path, (err as Error).message);
      skip = { indent, items: false };
    }
  });

  return { data, problems };
}
