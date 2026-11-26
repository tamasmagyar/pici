import { describe, it, expect } from 'vitest';
import { parseYaml } from './pnpm-yaml';

describe('parseYaml', () => {
  it('reads nested mappings, quoted keys and one-line collections', () => {
    const yaml = [
      "lockfileVersion: '9.0'",
      '',
      '# a comment',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      "      '@s/a':",
      '        specifier: ^1.0.0',
      '        version: 1.2.3(react@18.2.0)',
      'packages:',
      "  '@s/a@1.2.3':",
      "    resolution: {integrity: sha512-x==, tarball: 'https://example.test/a.tgz'}",
      "    engines: {node: '>=6, <20', npm: 1.2.8000 || >= 1.4.16}",
      '    cpu: [x64, arm64]',
      '  empty: {}',
      '  none: []',
      '  missing:',
      'last: ~',
    ].join('\n');

    expect(parseYaml(yaml)).toEqual({
      lockfileVersion: '9.0',
      importers: {
        '.': { dependencies: { '@s/a': { specifier: '^1.0.0', version: '1.2.3(react@18.2.0)' } } },
      },
      packages: {
        '@s/a@1.2.3': {
          resolution: { integrity: 'sha512-x==', tarball: 'https://example.test/a.tgz' },
          engines: { node: '>=6, <20', npm: '1.2.8000 || >= 1.4.16' },
          cpu: ['x64', 'arm64'],
        },
        empty: {},
        none: [],
        missing: null,
      },
      last: null,
    });
  });

  it('reads nested one-line collections', () => {
    expect(parseYaml("a: {b: {c: d, e: [f, 'g, h']}, i: []}")).toEqual({
      a: { b: { c: 'd', e: ['f', 'g, h'] }, i: [] },
    });
  });

  it('reads sequences, indented or not', () => {
    const yaml = 'a:\n  - one\n  - "two"\nb:\n- three\nc: x\n';
    expect(parseYaml(yaml)).toEqual({ a: ['one', 'two'], b: ['three'], c: 'x' });
  });

  it('unquotes strings', () => {
    const yaml = [
      "a: 'it''s'",
      'b: "tab\\there"',
      "'key: with colon': 1",
      '"double": \'*\'',
      'url: https://example.test/a',
    ].join('\n');
    expect(parseYaml(yaml)).toEqual({
      a: "it's",
      b: 'tab\there',
      'key: with colon': '1',
      double: '*',
      url: 'https://example.test/a',
    });
  });

  it('reads values that continue on the next lines', () => {
    const yaml = [
      'literal: |-',
      '  first',
      '',
      '  second',
      'folded: >',
      '  one',
      '  two',
      'plain: long text',
      '  continued',
      'after: x',
    ].join('\n');
    expect(parseYaml(yaml)).toEqual({
      literal: 'first\n\nsecond',
      folded: 'one two',
      plain: 'long text continued',
      after: 'x',
    });
  });

  it('accepts Windows line endings, a byte order mark and a document marker', () => {
    expect(parseYaml('\uFEFF---\r\na:\r\n  b: c\r\n')).toEqual({ a: { b: 'c' } });
  });

  it('keeps keys such as __proto__ as data', () => {
    const parsed = parseYaml('__proto__:\n  polluted: yes\n');
    expect(Object.keys(parsed)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each([
    ['a:\n    b: c\n  d: e', 'line 3: unexpected indentation'],
    ['a:\n\t b: c', 'line 2: tabs are not allowed'],
    ['- a\nb: c', 'line 1: unexpected indentation'],
    ['a:\n  -\n', 'line 2: nested sequences are not supported'],
    ['just text', "line 1: expected 'key: value'"],
    ["'a'b: c", "line 1: expected 'key: value'"],
    ["a: 'open", 'line 1: unterminated string'],
    ["a: 'x' y", 'line 1: unexpected text after string'],
    ['a: &anchor x', 'line 1: unsupported value'],
    ['a: [x, y', 'line 1: unsupported value'],
    ['a: {b}', "line 1: expected 'key: value'"],
    ['a: "\\x"', 'line 1:'],
  ])('rejects %j', (yaml, message) => {
    expect(() => parseYaml(yaml)).toThrow(message);
  });
});
