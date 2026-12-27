import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { keepEnvOutOfGit } from '../lib/env-gitignore.js';
import { setGitRoot } from '../lib/pathGuard.js';

// `init:oas` writes RESTLESS_KEY to an env file with nobody watching, usually
// under a coding agent that may commit whatever git doesn't ignore.
describe('keepEnvOutOfGit', () => {
  let repo;
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (rel, content) => {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const read = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8');
  // What `git add -A` would stage: the test that matters.
  const wouldCommit = () => { git('add', '-A'); return git('diff', '--cached', '--name-only').split('\n').filter(Boolean); };

  beforeEach(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-envignore-')));
    git('init', '-q');
    setGitRoot(repo);
  });
  afterEach(() => {
    setGitRoot(null);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('leaves an env file git already ignores alone', () => {
    write('.gitignore', 'node_modules/\n.env\n');
    const env = write('.env', 'RESTLESS_KEY=rstlss_x\n');

    expect(keepEnvOutOfGit(env)).toEqual({ state: 'ignored' });
    expect(read('.gitignore')).toBe('node_modules/\n.env\n');
  });

  it('adds it to the .gitignore that is there, and says which', () => {
    write('.gitignore', 'node_modules/');
    const env = write('.env', 'RESTLESS_KEY=rstlss_x\n');

    expect(keepEnvOutOfGit(env)).toEqual({ state: 'added', gitignore: '.gitignore' });
    // What was there is kept, and the new entry says where it came from.
    expect(read('.gitignore')).toBe('node_modules/\n\n# Holds RESTLESS_KEY. Added by npx restless.\n.env\n');
    expect(wouldCommit()).toEqual(['.gitignore']);
  });

  it('creates a .gitignore at the repo root when there is none', () => {
    const env = write('.env', 'RESTLESS_KEY=rstlss_x\n');

    expect(keepEnvOutOfGit(env)).toEqual({ state: 'added', gitignore: '.gitignore' });
    expect(read('.gitignore')).toBe('# Holds RESTLESS_KEY. Added by npx restless.\n.env\n');
    expect(wouldCommit()).toEqual(['.gitignore']);
  });

  it('ignores exactly a nested env file from the root .gitignore, and no other file', () => {
    write('.gitignore', 'node_modules/\n');
    const env = write('services/api/.env', 'RESTLESS_KEY=rstlss_x\n');
    write('services/web/.env.example', 'PORT=\n');

    expect(keepEnvOutOfGit(env)).toEqual({ state: 'added', gitignore: '.gitignore' });
    expect(read('.gitignore')).toContain('\n/services/api/.env\n');
    expect(wouldCommit().sort()).toEqual(['.gitignore', 'services/web/.env.example']);
  });

  it('uses the .gitignore next to a nested env file when there is one', () => {
    write('services/api/.gitignore', 'dist/\n');
    const env = write('services/api/.env.local', 'RESTLESS_KEY=rstlss_x\n');

    expect(keepEnvOutOfGit(env)).toEqual({ state: 'added', gitignore: 'services/api/.gitignore' });
    expect(read('services/api/.gitignore')).toBe('dist/\n\n# Holds RESTLESS_KEY. Added by npx restless.\n.env.local\n');
    expect(fs.existsSync(path.join(repo, '.gitignore'))).toBe(false);
  });

  it('does not touch .gitignore for an env file that is already committed: ignoring it would do nothing', () => {
    const env = write('.env', 'PORT=3000\n');
    git('add', '.env');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
    fs.appendFileSync(env, 'RESTLESS_KEY=rstlss_x\n');

    expect(keepEnvOutOfGit(env)).toEqual({ state: 'tracked' });
    expect(fs.existsSync(path.join(repo, '.gitignore'))).toBe(false);
  });

  it('wins over a rule that un-ignores env files: the new entry comes after it', () => {
    write('.gitignore', '.env*\n!.env\n');
    const env = write('.env', 'RESTLESS_KEY=rstlss_x\n');

    expect(keepEnvOutOfGit(env)).toEqual({ state: 'added', gitignore: '.gitignore' });
    expect(wouldCommit()).toEqual(['.gitignore']);
  });

  it('says so when it cannot write the entry, rather than claiming the file is safe', () => {
    fs.mkdirSync(path.join(repo, '.gitignore'));
    const env = write('.env', 'RESTLESS_KEY=rstlss_x\n');

    expect(keepEnvOutOfGit(env)).toEqual({ state: 'unprotected' });
  });

  it('has nothing to do outside a git repository', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-nogit-')));
    try {
      const env = path.join(dir, '.env');
      fs.writeFileSync(env, 'RESTLESS_KEY=rstlss_x\n');
      // A temp dir can sit inside someone's checkout; only assert when it doesn't.
      let inRepo = true;
      try { execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, stdio: 'ignore' }); } catch { inRepo = false; }
      if (!inRepo) {
        expect(keepEnvOutOfGit(env)).toEqual({ state: 'no-git' });
        expect(fs.readdirSync(dir)).toEqual(['.env']);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
