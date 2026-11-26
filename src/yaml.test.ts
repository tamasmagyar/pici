import { describe, it, expect } from 'vitest';
import { parseYaml } from './yaml';

const parse = (lines: string[]) => parseYaml(lines.join('\n'));
const data = (lines: string[]) => parse(lines).data;

describe('parseYaml', () => {
  it('reads nested mappings of scalars, as strings', () => {
    const result = parse([
      '# A comment',
      'nodeLinker: node-modules',
      'enableStrictSsl: false',
      '',
      'npmScopes:',
      '  my-org:',
      '    npmRegistryServer: "https://npm.example.com"  # trailing comment',
      "    npmAuthToken: 'it''s ${TOKEN}'",
      '  other:',
      '      npmAlwaysAuth: true',
      'npmRegistries:',
      '  "//npm.example.com/path":',
      '    npmAuthIdent: user:pass#word',
    ]);
    expect(result.problems).toEqual([]);
    expect(result.data).toEqual({
      nodeLinker: 'node-modules',
      enableStrictSsl: 'false',
      npmScopes: {
        'my-org': { npmRegistryServer: 'https://npm.example.com', npmAuthToken: "it's ${TOKEN}" },
        other: { npmAlwaysAuth: 'true' },
      },
      npmRegistries: { '//npm.example.com/path': { npmAuthIdent: 'user:pass#word' } },
    });
  });

  it.each([
    ['"a\\"b\\\\c\\n\\t\\/\\x41\\u00e9\\U0001F600"', 'a"b\\c\n\t/Aé\u{1F600}'],
    ['\'single "quoted" \\n\'', 'single "quoted" \\n'],
    ['plain value with spaces', 'plain value with spaces'],
    ['https://host:8080/path#fragment', 'https://host:8080/path#fragment'],
    ['""', ''],
  ])('reads the scalar %s', (raw, expected) => {
    expect(data([`key: ${raw}`])).toEqual({ key: expected });
  });

  it('accepts a BOM, CRLF line ends, document markers and indented comments', () => {
    const content = '﻿%YAML 1.2\r\n---\r\na:\r\n    # comment\r\n  b: c\r\n...\r\n';
    expect(parseYaml(content)).toEqual({ data: { a: { b: 'c' } }, problems: [] });
  });

  it('keeps the last of duplicate keys and treats an empty mapping as such', () => {
    expect(data(['a: 1', 'a: 2', 'empty:', 'b: 3'])).toEqual({ a: '2', empty: {}, b: '3' });
  });

  it('does not let a key change the prototype', () => {
    const result = data(['__proto__:', '  polluted: yes']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(result)).toEqual(['__proto__']);
  });

  it('leaves out lists, in either indentation, and goes on after them', () => {
    const result = parse([
      'plugins:',
      '  - path: .yarn/plugins/a.cjs',
      '    spec: a',
      '  - path: b',
      'unsafeHttpWhitelist:',
      '- localhost',
      '- "*.example.com"',
      'npmRegistryServer: https://npm.example.com',
    ]);
    expect(result.data).toEqual({ npmRegistryServer: 'https://npm.example.com' });
    expect(result.problems).toEqual([
      { line: 2, path: ['plugins'], reason: 'lists are not supported' },
      { line: 6, path: ['unsafeHttpWhitelist'], reason: 'lists are not supported' },
    ]);
  });

  it.each([
    ['a: |', 'block strings are not supported'],
    ['a: >-', 'block strings are not supported'],
    ['a: [x, y]', 'lists and inline mappings are not supported'],
    ['a: { x: y }', 'lists and inline mappings are not supported'],
    ['a: &anchor x', 'anchors, aliases and tags are not supported'],
    ['a: *anchor', 'anchors, aliases and tags are not supported'],
    ['a: !!str x', 'anchors, aliases and tags are not supported'],
    ['a: "unterminated', 'strings spanning several lines are not supported'],
    ["a: 'unterminated", 'strings spanning several lines are not supported'],
    ['a: "x" y', 'unexpected text after a quoted string'],
    ['a: "\\q"', 'invalid escape sequence'],
    ['a: "\\xZZ"', 'invalid escape sequence'],
    ['a: "\\', 'invalid escape sequence'],
  ])('reports %s and skips what belongs to it', (line, reason) => {
    const result = parse(['top:', `  ${line}`, '    continued', '  b: kept']);
    expect(result.data).toEqual({ top: { b: 'kept' } });
    expect(result.problems).toEqual([{ line: 2, path: ['top', 'a'], reason }]);
  });

  it('reports a plain value continued on the next line', () => {
    const result = parse(['a: first', '  second', 'b: kept']);
    expect(result.data).toEqual({ b: 'kept' });
    expect(result.problems).toEqual([
      { line: 2, path: ['a'], reason: 'values spanning several lines are not supported' },
    ]);
  });

  it.each([
    ['not a mapping entry', 'expected "key: value"'],
    ['"unterminated: key', 'strings spanning several lines are not supported'],
    ['"key" no colon', 'expected "key: value"'],
    ['? complex key', 'expected "key: value"'],
    [': no key', 'expected "key: value"'],
    ['\tkey: tab', 'tabs cannot indent YAML'],
  ])('reports the line %j without quoting it', (line, reason) => {
    const result = parse(['a:', `  ${line}`, '    nested: skipped', 'b: kept']);
    expect(result.data).toEqual({ a: {}, b: 'kept' });
    expect(result.problems).toEqual([{ line: 2, path: ['a'], reason }]);
  });

  it('reports a list item where no list can be', () => {
    const result = parse(['a:', '  b: c', '  - stray', '    nested: skipped', 'd: kept']);
    expect(result.data).toEqual({ a: { b: 'c' }, d: 'kept' });
    expect(result.problems).toEqual([{ line: 3, path: ['a'], reason: 'unexpected list item' }]);
  });

  it('reads quoted keys', () => {
    expect(data(['"@scope" : x', "'a b': y"])).toEqual({ '@scope': 'x', 'a b': 'y' });
  });
});
