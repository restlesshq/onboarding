import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const runAI = vi.fn();

vi.mock('../lib/ai.js', async () => {
  const actual = await vi.importActual('../lib/ai.js');
  return { ...actual, runAI: (...args) => runAI(...args) };
});

import { locateApis, noApiFoundMessage } from '../steps/generate-oas.js';

let dir;
const ANSWER = JSON.stringify({ apis: [{ name: 'Shipping API', rootDir: '.' }], repoKind: 'api' });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restless-scan-error-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { fastify: '^5' } }));
  runAI.mockReset();
});
afterEach(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

const scan = () => locateApis({ packageDir: dir, setSpinner() {} });

describe('locateApis error handling', () => {
  it('reports the error when the agent failed before answering', async () => {
    runAI.mockImplementation(async (_p, _cwd, opts) => {
      opts?.onError?.('API Error: 400 this model is not supported');
      return 'API Error: 400 this model is not supported';
    });
    const res = await scan();
    expect(res.apis).toEqual([]);
    expect(res.error).toBe('API Error: 400 this model is not supported');
    expect(res.ranOutOfTurns).toBe(false);
  });

  it('keeps the answer when the run errored after giving one', async () => {
    runAI.mockImplementation(async (_p, _cwd, opts) => {
      opts?.onError?.('Reached maximum number of turns (30)');
      return ANSWER;
    });
    const res = await scan();
    expect(res.apis).toHaveLength(1);
    expect(res.error).toBeNull();
    expect(res.ranOutOfTurns).toBe(false);
  });

  it('treats a turn cap with no answer as a scan to retry, not a failure', async () => {
    runAI.mockImplementation(async (_p, _cwd, opts) => {
      opts?.onError?.('Reached maximum number of turns (30)');
      return '';
    });
    const res = await scan();
    expect(res.apis).toEqual([]);
    expect(res.error).toBeNull();
    expect(res.ranOutOfTurns).toBe(true);
  });

  it('has no error on a clean empty scan', async () => {
    runAI.mockResolvedValue(JSON.stringify({ apis: [], repoKind: 'docs' }));
    const res = await scan();
    expect(res.error).toBeNull();
    expect(res.ranOutOfTurns).toBe(false);
    expect(res.repoKind).toBe('docs');
  });
});

describe('noApiFoundMessage after a turn cap', () => {
  it('says the scan ran out of turns and asks for a pointer', () => {
    const { lines, question } = noApiFoundMessage({ repoKind: 'unknown', ranOutOfTurns: true });
    expect(lines.join('\n')).toContain('The scan ran out of turns before it finished.');
    expect(question).toBe('Can you point us at the API, so we can look there first?');
  });
});
