import { describe, it, expect } from 'vitest';
import { countOperations, parseOas } from '../lib/oas-parse.js';

describe('countOperations', () => {
  it('counts method+path pairs, not path keys', () => {
    const oas = {
      paths: {
        '/pets': { get: {}, post: {} },
        '/pets/{id}': { get: {}, put: {}, delete: {} },
      },
    };
    expect(countOperations(oas)).toBe(5);
  });

  it('ignores non-method keys like parameters and vendor extensions', () => {
    const oas = {
      paths: {
        '/pets': { get: {}, parameters: [], 'x-internal': true, summary: 's' },
      },
    };
    expect(countOperations(oas)).toBe(1);
  });

  it('is zero for missing or empty paths', () => {
    expect(countOperations({})).toBe(0);
    expect(countOperations(null)).toBe(0);
    expect(countOperations({ paths: {} })).toBe(0);
  });
});

// The same ladder as the app's `parseOasText` (src/lib/oasParse.ts): what
// parses there parses here, and what it repairs is repaired the same way.
describe('parseOas', () => {
  const doc = (raw, format) => {
    const res = parseOas(raw, format);
    return res.ok ? res.oas : null;
  };

  it("reads JSON and YAML, and JSON sent as YAML's format", () => {
    expect(doc('{"openapi":"3.0.0"}', 'json')).toEqual({ openapi: '3.0.0' });
    expect(doc('openapi: 3.0.0\npaths: {}\n')).toEqual({ openapi: '3.0.0', paths: {} });
    expect(doc('{"openapi":"3.0.0"}')).toEqual({ openapi: '3.0.0' });
  });

  it('says why for text that is not a document', () => {
    expect(parseOas('just words')).toEqual({ ok: false, error: 'Parsed value is not an object' });
    const res = parseOas('{ not: [closed');
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it('repairs an unquoted colon in an example value, on its line or the next', () => {
    expect(doc('openapi: 3.0.0\ninfo:\n  title: Pets\n  x-note:\n    example: Error: not "found" here\n'))
      .toEqual({ openapi: '3.0.0', info: { title: 'Pets', 'x-note': { example: 'Error: not "found" here' } } });
    expect(doc('openapi: 3.0.0\ninfo:\n  example:\n    message: Error: gone\n'))
      .toEqual({ openapi: '3.0.0', info: { example: 'message: Error: gone' } });
  });

  // The two inputs the pattern before this one read differently. Both are
  // pinned to what the app's parser does now.
  it('does not repair a top-level example, with or without a blank line above it', () => {
    // The old indent, `\s+`, could be the blank line itself, so only the first of these was repaired.
    expect(doc('openapi: 3.0.0\n\nexample: Error: gone\n')).toBeNull();
    expect(doc('openapi: 3.0.0\nexample: Error: gone\n')).toBeNull();
  });

  it('leaves an example value that starts with a colon as it was written', () => {
    // Valid YAML already. The old pattern quoted it space and all, as `example:" :8080"`, which is not a key.
    expect(doc('info:\n  a:\n    example: Error: gone\n  b:\n    example: :8080\n'))
      .toEqual({ info: { a: { example: 'Error: gone' }, b: { example: ':8080' } } });
  });

  // The old pattern rescanned a run of blank lines or spaces from every
  // position: seconds at these sizes, and minutes on a file a few times
  // longer. Measured in CPU time, not on the clock, so a busy machine cannot
  // fail it; the sizes are small enough that a slow pattern fails in seconds
  // and does not hang the suite.
  it.each([
    ['a long run of blank lines', `${'\n'.repeat(100_000)}{`],
    ['an example followed by a long run of spaces', `  example:${' '.repeat(100_000)}\n{`],
    ['an example followed by lines of spaces', `  example:${'   \n'.repeat(40_000)}{`],
    ['a long example value with no colon', `a: b: c\n  example: ${'a'.repeat(400_000)}`],
  ])('gives up quickly on %s', (_name, text) => {
    const before = process.cpuUsage();
    expect(parseOas(text).ok).toBe(false);
    const used = process.cpuUsage(before);
    expect((used.user + used.system) / 1000).toBeLessThan(1500);
  }, 120_000);
});
