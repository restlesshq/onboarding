// A folder's own `.git/config` can name a program for git to run
// (`core.fsmonitor`), and `git check-ignore`, `git status` and `git ls-files`
// all run it. The CLI asks git about repos it did not write, so every git
// call it makes turns that off. These tests plant such a program and check
// that it never runs, and that no call in the source is started without the
// switch.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GIT_SAFE } from '../lib/git-safe.js';
import { findGitRoot, isGitIgnored } from '../lib/project.js';
import { envKeyCheck } from '../lib/env-git.js';
import { readSpecForUpload } from '../lib/oas-bundle.js';
import { trackedUnchanged } from '../lib/base-url-ladder.js';
import { listCheckouts, setGitRoot } from '../lib/pathGuard.js';
import { SPEC } from './helpers/onboarding-stub.js';

describe('a repo whose git config names a program to run', () => {
  let base, repo, ran;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false', ...args], { cwd: repo, stdio: 'pipe' });

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-gitsafe-')));
    repo = path.join(base, 'repo');
    ran = path.join(base, 'PROGRAM_RAN');
    fs.mkdirSync(path.join(repo, 'parts'), { recursive: true });
    git('init', '-q');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.json\n');
    fs.writeFileSync(path.join(repo, 'openapi.json'), SPEC);
    fs.writeFileSync(path.join(repo, 'parts', 'a.json'), '{"type":"object"}');
    fs.writeFileSync(path.join(repo, 'split.json'), JSON.stringify({ openapi: '3.0.3', info: { title: 'P', version: '1' }, paths: {}, components: { schemas: { A: { $ref: 'parts/a.json' } } } }));
    fs.writeFileSync(path.join(repo, 'render.yaml'), 'services: []\n');
    fs.writeFileSync(path.join(repo, '.env'), 'RESTLESS_KEY=x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    const hook = path.join(base, 'hook.sh');
    fs.writeFileSync(hook, `#!/bin/sh\necho ran >> "${ran}"\nexit 1\n`, { mode: 0o755 });
    git('config', 'core.fsmonitor', hook);
    setGitRoot(repo);
  });
  afterEach(() => {
    setGitRoot(null);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('the plant works: plain git runs it', () => {
    try { execFileSync('git', ['status', '--porcelain'], { cwd: repo, stdio: 'pipe' }); } catch {}
    expect(fs.existsSync(ran)).toBe(true);
  });

  it('is never run by anything the CLI asks git', () => {
    expect(findGitRoot(repo)).toBe(repo);
    expect(isGitIgnored(path.join(repo, 'ignored.json'), repo)).toBe(true);
    expect(isGitIgnored(path.join(repo, 'openapi.json'), repo)).toBe(false);
    expect(envKeyCheck(path.join(repo, '.env'), repo, '.env').tracked).toBe(true);
    expect(readSpecForUpload(path.join(repo, 'openapi.json'), 'openapi.json').ok).toBe(true);
    expect(readSpecForUpload(path.join(repo, 'split.json'), 'split.json')).toMatchObject({ ok: true, bundled: true });
    expect(trackedUnchanged(path.join(repo, 'render.yaml'), repo)).toBe(true);
    expect(listCheckouts(repo)).toContain(repo);
    expect(fs.existsSync(ran)).toBe(false);
  });
});

describe('every git call in the source', () => {
  const root = new URL('..', import.meta.url).pathname;
  const sources = ['bin', 'lib', 'steps', 'providers'].flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true })
    .filter((f) => String(f).endsWith('.js')).map((f) => path.join(dir, String(f))));

  it('starts with the shared switches', () => {
    expect(GIT_SAFE).toEqual(['-c', 'core.fsmonitor=false']);
    const calls = [];
    for (const file of sources) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      // git started as a program: `exec…('git', <args>` or `run('git', <args>`.
      for (const m of text.matchAll(/\b\w+\(\s*'git',\s*([^\n]{0,24})/g)) calls.push({ file, args: m[1] });
      // git inside a command line for a shell: not allowed at all.
      expect(text, file).not.toMatch(/exec\w*\(\s*[`'"]git /);
    }
    expect(calls.length).toBeGreaterThanOrEqual(12);
    for (const call of calls) expect(call.args, `${call.file}: ${call.args}`).toMatch(/^\[\.\.\.GIT_SAFE, /);
  });
});
