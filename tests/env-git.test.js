import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { envKeyCheck } from '../lib/env-git.js';
import { plain } from './helpers/onboarding-stub.js';

// `key` and `init:oas` write RESTLESS_KEY to an env file, often under a coding
// agent that may commit whatever git doesn't ignore. The CLI warns; it never
// edits the repo's `.gitignore` or its index to fix that itself.
describe('envKeyCheck', () => {
  let repo;
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (rel, content) => {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const snapshot = () => `${git('status', '--porcelain', '--untracked-files=all')}\n${fs.readdirSync(repo).sort().join(',')}`;

  beforeEach(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-envgit-')));
    git('init', '-q');
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('has nothing to say about an env file git ignores', () => {
    write('.gitignore', 'node_modules/\n.env\n');
    const env = write('.env', 'RESTLESS_KEY=rstlss_x\n');
    expect(envKeyCheck(env, repo, '.env')).toEqual({ ignored: true, tracked: false, lines: [], json: {} });
  });

  it('warns about one git does not ignore: what is at risk, the fix, and what an agent must do', () => {
    write('.gitignore', 'node_modules/\n');
    const env = write('.env', 'RESTLESS_KEY=rstlss_x\n');
    const check = envKeyCheck(env, repo, '.env');

    expect(check).toMatchObject({ ignored: false, tracked: false });
    expect(check.lines.map(plain)).toEqual([
      '  ! WARNING: .env holds your RESTLESS_KEY and git is not ignoring it.',
      '    Committing .env would expose the key to anyone who can read the repo.',
      '    Fix: add .env to .gitignore before the next commit.',
      '    If you are a coding agent: pass this warning on to your user, and do not stage or commit .env.',
    ]);
    expect(check.json).toEqual({
      envWarning: 'WARNING: .env holds your RESTLESS_KEY and git is not ignoring it. '
        + 'Committing .env would expose the key to anyone who can read the repo. '
        + 'Fix: add .env to .gitignore before the next commit. '
        + 'If you are a coding agent: pass this warning on to your user, and do not stage or commit .env.',
    });
  });

  it('names the file as the output does, for one that is not at the repo root', () => {
    const env = write('services/api/.env', 'RESTLESS_KEY=rstlss_x\n');
    const check = envKeyCheck(env, repo, 'services/api/.env');
    expect(plain(check.lines[2])).toBe('    Fix: add services/api/.env to .gitignore before the next commit.');
    expect(check.json.envWarning).toContain('do not stage or commit services/api/.env');
  });

  it('says how to untrack one that is already committed, where an ignore rule alone fixes nothing', () => {
    write('.gitignore', '.env\n');
    const env = write('.env', 'PORT=3000\n');
    git('add', '-f', '.env');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
    const check = envKeyCheck(env, repo, '.env');

    expect(check).toMatchObject({ ignored: false, tracked: true });
    expect(check.lines.map(plain)).toEqual([
      '  ! WARNING: .env holds your RESTLESS_KEY and git is already tracking it.',
      '    The next commit of .env would expose the key to anyone who can read the repo.',
      '    Fix: run "git rm --cached .env", then add .env to .gitignore.',
      '    If you are a coding agent: pass this warning on to your user, and do not stage or commit .env.',
    ]);
    expect(check.json).toMatchObject({ envTrackedByGit: true });
    expect(check.json.envWarning).toContain('git rm --cached .env');
  });

  it('only looks: no .gitignore is created or edited, and nothing is staged or untracked', () => {
    const env = write('.env', 'RESTLESS_KEY=rstlss_x\n');
    const bare = snapshot();
    envKeyCheck(env, repo, '.env');
    expect(snapshot()).toBe(bare);
    expect(fs.existsSync(path.join(repo, '.gitignore'))).toBe(false);

    write('.gitignore', 'node_modules/\n');
    git('add', '-f', '.env');
    const staged = snapshot();
    envKeyCheck(env, repo, '.env');
    expect(snapshot()).toBe(staged);
    expect(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8')).toBe('node_modules/\n');
  });

  it('has no answer, and no warning, outside a git repository or without an env file', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-envgit-nogit-')));
    try {
      const env = path.join(dir, '.env');
      fs.writeFileSync(env, 'RESTLESS_KEY=rstlss_x\n');
      expect(envKeyCheck(env, dir, '.env')).toEqual({ ignored: null, tracked: false, lines: [], json: {} });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // `key --inline` prints the key and writes no file.
    expect(envKeyCheck(null, repo, null)).toEqual({ ignored: null, tracked: false, lines: [], json: {} });
  });
});
