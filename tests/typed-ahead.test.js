// A key typed before a yes/no question is on screen is not an answer to it.
// Run at a real terminal (a pty), because that is the only place a key can
// be waiting before anything has been asked.
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const hasPty = process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty']).status === 0;

function atTerminal(typedAhead, answers) {
  const env = { ...process.env, RESTLESS_INTERACTIVE: '1', RESTLESS_DEBUG_DIR: path.join(here, '..', '.context', 'tmp', 'typed-ahead-debug') };
  for (const name of ['CI', 'CLAUDECODE', 'CLAUDE_CODE', 'RESTLESS_NONINTERACTIVE', 'RESTLESS_AGENT']) delete env[name];
  return execFileSync('python3', [
    path.join(here, 'helpers', 'pty-run.py'), typedAhead, JSON.stringify(answers),
    process.execPath, path.join(here, 'fixtures', 'ask-twice.mjs'),
  ], { env, encoding: 'utf8', timeout: 25000 });
}

describe.skipIf(!hasPty)('askYesNo at a real terminal', () => {
  it('does not take a y typed before the question appeared', () => {
    const out = atTerminal('y', ['n', 'n']);
    expect(out).toContain('ANSWERS add=false signIn=false');
  });
  it('does not take yy for two questions in a row', () => {
    const out = atTerminal('yy', ['n', 'n']);
    expect(out).toContain('ANSWERS add=false signIn=false');
  });
  it('does not take a typed-ahead Enter as the default', () => {
    const out = atTerminal('\r\r', ['y', 'n']);
    expect(out).toContain('ANSWERS add=true signIn=false');
  });
  it('still takes a key typed after the question is on screen', () => {
    const out = atTerminal('', ['y', 'y']);
    expect(out).toContain('ANSWERS add=true signIn=true');
  });
});
