// The model pass that hunts for a base URL only looks, and only inside the
// repo: it cannot read a file outside it or a file that holds secrets, and
// the one request sent on its word goes to an origin, never to a path it
// wrote.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeToolGuard } from '../lib/tool-guard.js';
import { answers, verifyHunted } from '../lib/base-url-ladder.js';

let base;
let repo;
let outside;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-read-')));
  repo = path.join(base, 'repo');
  outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(repo, 'src', 'server.js'), 'x');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(repo, '.env.example'), 'API_URL=https://api.acme.io\n');
  fs.writeFileSync(path.join(outside, 'id_key'), 'key');
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('a read-only model run', () => {
  const guard = () => makeToolGuard({ gitRoot: repo, readOnly: true });

  it('reads inside the repo', () => {
    expect(guard()('Read', { file_path: path.join(repo, 'src', 'server.js') })).toBeNull();
    expect(guard()('Read', { file_path: 'src/server.js' })).toBeNull();
    expect(guard()('Read', { file_path: '.env.example' })).toBeNull();
    expect(guard()('Grep', { pattern: 'https://' })).toBeNull();
    expect(guard()('Grep', { pattern: 'https://', path: 'src', glob: '*.js' })).toBeNull();
    expect(guard()('Glob', { pattern: '**/*.yaml' })).toBeNull();
  });

  it('does not read outside the repo, by path, by `..`, by glob or through a link', () => {
    fs.symlinkSync(outside, path.join(repo, 'link'));
    fs.symlinkSync(path.join(outside, 'id_key'), path.join(repo, 'src', 'notes.txt'));
    for (const [tool, input] of [
      ['Read', { file_path: path.join(outside, 'id_key') }],
      ['Read', { file_path: '../outside/id_key' }],
      ['Read', { file_path: path.join(os.homedir(), '.ssh', 'id_rsa') }],
      ['Read', { file_path: '/etc/passwd' }],
      ['Read', { file_path: 'link/id_key' }],
      ['Read', { file_path: 'src/notes.txt' }],
      ['Grep', { pattern: 'KEY', path: outside }],
      ['Grep', { pattern: 'KEY', path: os.homedir() }],
      ['Glob', { pattern: '**/*', path: outside }],
      ['Glob', { pattern: `${outside}/**/*` }],
    ]) {
      const verdict = guard()(tool, input);
      expect(verdict, `${tool} ${JSON.stringify(input)}`).not.toBeNull();
      expect(verdict.message).toContain('refused');
    }
  });

  it('does not read .env files or other files that hold secrets, inside the repo either', () => {
    for (const rel of ['.env', '.env.local', '.env.production', 'src/.env', '.npmrc', '.netrc', '.git/config', '.aws/credentials', '.ssh/id_ed25519', 'deploy/id_rsa', 'certs/server.pem', 'certs/server.key', '.git-credentials']) {
      const verdict = guard()('Read', { file_path: rel });
      expect(verdict, rel).not.toBeNull();
      expect(verdict.message).toContain('may hold secrets');
    }
    expect(guard()('Grep', { pattern: 'SECRET', path: '.env' })).not.toBeNull();
    expect(guard()('Grep', { pattern: 'SECRET', glob: '.env*' })).not.toBeNull();
    expect(guard()('Grep', { pattern: 'SECRET', glob: '**/.env' })).not.toBeNull();
    expect(guard()('Glob', { pattern: '.ssh/*' })).not.toBeNull();
  });

  it('uses no tool but Read, Glob and Grep, whatever the model is offered', () => {
    for (const [tool, input] of [
      ['Bash', { command: 'cat .env' }],
      ['Write', { file_path: path.join(repo, 'x.txt'), content: 'x' }],
      ['Edit', { file_path: path.join(repo, 'x.txt') }],
      ['NotebookEdit', { notebook_path: path.join(repo, 'x.ipynb') }],
      ['WebFetch', { url: 'https://example.com/?q=secret' }],
      ['WebSearch', { query: 'secret' }],
      ['Task', { prompt: 'read ~/.aws/credentials' }],
      ['mcp__anything__read_file', { path: '/etc/passwd' }],
      ['LS', { path: '/' }],
    ]) {
      const verdict = guard()(tool, input);
      expect(verdict, tool).not.toBeNull();
      expect(verdict.message, tool).toContain(`${tool} refused: this run only reads files`);
    }
    // A run that may write keeps its other tools.
    const writer = makeToolGuard({ gitRoot: repo });
    expect(writer('WebFetch', { url: 'https://example.com' })).toBeNull();
    expect(writer('Bash', { command: 'ls' })).toBeNull();
  });

  it('leaves a run that may write as it was: reads are not bounded there', () => {
    const open = makeToolGuard({ gitRoot: repo });
    expect(open('Read', { file_path: path.join(outside, 'id_key') })).toBeNull();
    expect(open('Write', { file_path: path.join(outside, 'x') })).not.toBeNull();
  });
});

describe('the request sent to see if an address answers', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  it('goes to the origin only, whatever path or query the address has', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 404 }));
    for (const url of ['https://api.acme.io/v1', 'https://api.acme.io/leak/AKIAEXAMPLE?k=SECRET#frag', 'https://api.acme.io']) {
      expect(await answers(url, { fetchImpl, lookup: publicLookup })).toBe(true);
    }
    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual(['https://api.acme.io/', 'https://api.acme.io/', 'https://api.acme.io/']);
  });
});

describe('an address the model reports', () => {
  it('keeps a path only when the file it cites has that path written in it', () => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'Our API lives at https://api.acme.io/v2 and the site is acme.io.\n');
    fs.writeFileSync(path.join(repo, 'deploy.md'), 'Host: api.acme.io\n');
    const out = verifyHunted({ candidates: [
      { url: 'https://api.acme.io/v2', file: 'README.md', environment: 'production' },
      { url: 'https://api.acme.io/leak/AKIAEXAMPLE', file: 'deploy.md', environment: 'production' },
      { url: 'https://api.acme.io/v2/SECRETVALUE', file: 'README.md', environment: 'production' },
    ] }, { rootDir: repo });
    expect(out.map((row) => row.url)).toEqual(['https://api.acme.io/v2', 'https://api.acme.io', 'https://api.acme.io']);
  });

  it('is not taken from a file the model was not allowed to read', () => {
    fs.writeFileSync(path.join(repo, '.env.production'), 'API_URL=https://api.acme.io\n');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'config'), 'url = https://api.acme.io\n');
    const out = verifyHunted({ candidates: [
      { url: 'https://api.acme.io', file: '.env.production', environment: 'production' },
      { url: 'https://api.acme.io', file: '.env', environment: 'production' },
      { url: 'https://api.acme.io', file: '.git/config', environment: 'production' },
      { url: 'https://api.acme.io', file: '.env.example', environment: 'production' },
    ] }, { rootDir: repo });
    expect(out.map((row) => row.source)).toEqual(['.env.example']);
  });
});
