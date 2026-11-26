/**
 * Reads the subset of YAML that pnpm writes to pnpm-lock.yaml: block mappings and sequences
 * indented with spaces, plain and quoted scalars, and one-line `{...}` and `[...]` collections.
 * Every scalar is a string. Anything else is an error rather than a guess.
 */

export type YamlValue = string | null | YamlValue[] | YamlMap;
export interface YamlMap {
  [key: string]: YamlValue;
}

interface Frame {
  indent: number;
  value: YamlMap | YamlValue[];
}

/** Sets a property without `__proto__` and similar keys reaching the prototype. */
function set(map: YamlMap, key: string, value: YamlValue): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Splits a one-line collection's contents at the commas that are not nested or quoted. */
function splitFlow(text: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '{' || char === '[') {
      depth++;
    } else if (char === '}' || char === ']') {
      depth--;
    } else if (char === ',' && depth === 0) {
      items.push(text.slice(start, i));
      start = i + 1;
    }
  }
  items.push(text.slice(start));
  return items.map(item => item.trim()).filter(Boolean);
}

/** Where a quoted scalar at the start of `text` ends, just after the closing quote. */
function quotedEnd(text: string): number {
  const quote = text[0];
  for (let i = 1; i < text.length; i++) {
    if (text[i] === '\\' && quote === '"') {
      i++;
    } else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") {
        i++;
      } else {
        return i + 1;
      }
    }
  }
  throw new Error(`unterminated string: ${text}`);
}

function parseScalar(text: string): YamlValue {
  if (text.startsWith("'") || text.startsWith('"')) {
    if (quotedEnd(text) !== text.length) {
      throw new Error(`unexpected text after string: ${text}`);
    }
    return text[0] === "'" ? text.slice(1, -1).replace(/''/g, "'") : JSON.parse(text);
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    return splitFlow(text.slice(1, -1)).map(parseScalar);
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const map: YamlMap = {};
    for (const item of splitFlow(text.slice(1, -1))) {
      const [key, value] = splitEntry(item);
      set(map, key, value === undefined ? null : parseScalar(value));
    }
    return map;
  }
  if (/^[[{&*!|>%]/.test(text)) {
    throw new Error(`unsupported value: ${text}`);
  }
  return text === '~' || text === 'null' ? null : text;
}

/** Splits `key: value` into the key and the raw value, which is undefined after `key:`. */
function splitEntry(text: string): [key: string, value: string | undefined] {
  let key: string;
  let rest: string;
  if (text.startsWith("'") || text.startsWith('"')) {
    const end = quotedEnd(text);
    key = parseScalar(text.slice(0, end)) as string;
    rest = text.slice(end);
  } else {
    const colon = text.search(/:(?: |$)/);
    if (colon <= 0) {
      throw new Error(`expected 'key: value': ${text}`);
    }
    key = text.slice(0, colon);
    rest = text.slice(colon);
  }
  const value = /^:(?: +(.*))?$/.exec(rest);
  if (!value) {
    throw new Error(`expected 'key: value': ${text}`);
  }
  return [key, value[1] || undefined];
}

/** The more indented lines after `index`: a long or multi-line value. Blank lines are kept. */
function continuation(lines: readonly string[], index: number, indent: number): string[] {
  const result: string[] = [];
  for (let next = index + 1; next < lines.length; next++) {
    const line = lines[next];
    if (line.trim() && line.search(/\S/) <= indent) break;
    result.push(line.trim());
  }
  while (result.length > 0 && !result[result.length - 1]) result.pop();
  return result;
}

/** A value, possibly continued on the lines below: folded, or literal after `|`. */
function parseValue(first: string, more: readonly string[]): YamlValue {
  const block = /^([|>])[-+]?\d?$/.exec(first);
  if (block) {
    return more.join(block[1] === '|' ? '\n' : ' ');
  }
  return parseScalar([first, ...more.filter(Boolean)].join(' '));
}

export function parseYaml(content: string): YamlMap {
  const root: YamlMap = {};
  const stack: Frame[] = [{ indent: 0, value: root }];
  // A `key:` whose value is the block on the following lines, if there is one.
  let open: { map: YamlMap; key: string; indent: number } | undefined;
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*(?:#.*)?$/.test(line) || line === '---') {
      continue;
    }
    const indent = line.search(/\S/);
    const text = line.slice(indent).trimEnd();
    const isItem = text === '-' || text.startsWith('- ');
    try {
      if (line.slice(0, indent).includes('\t')) {
        throw new Error('tabs are not allowed in indentation');
      }
      if (open && (indent > open.indent || (indent === open.indent && isItem))) {
        const block: YamlMap | YamlValue[] = isItem ? [] : {};
        set(open.map, open.key, block);
        stack.push({ indent, value: block });
      }
      open = undefined;
      // A sequence may be indented as much as the key it belongs to.
      const closes = (frame: Frame) =>
        indent < frame.indent || (indent === frame.indent && !isItem && Array.isArray(frame.value));
      while (stack.length > 1 && closes(stack[stack.length - 1])) {
        stack.pop();
      }
      const frame = stack[stack.length - 1];
      if (indent !== frame.indent || isItem !== Array.isArray(frame.value)) {
        throw new Error('unexpected indentation');
      }

      const [key, value] = isItem ? ['', text.slice(1).trim()] : splitEntry(text);
      if (!value) {
        if (isItem) throw new Error('nested sequences are not supported');
        set(frame.value as YamlMap, key, null);
        open = { map: frame.value as YamlMap, key, indent };
        continue;
      }
      const more = continuation(lines, index, indent);
      const parsed = parseValue(value, more);
      index += more.length;
      if (Array.isArray(frame.value)) {
        frame.value.push(parsed);
      } else {
        set(frame.value, key, parsed);
      }
    } catch (err) {
      // Only errors are thrown here: those above, and SyntaxError from JSON.parse.
      (err as Error).message = `line ${index + 1}: ${(err as Error).message}`;
      throw err;
    }
  }

  return root;
}
