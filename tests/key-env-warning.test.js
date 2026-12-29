import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createWorld } from './helpers/onboarding-stub.js';

// `npx restless key` writes RESTLESS_KEY to .env, usually run by a coding
// agent. When git would let that file into a commit it says so, in the same
// words `init:oas` uses, and leaves the repo's `.gitignore` to its owner.
describe('key: the warning when .env could be committed', () => {
  let world;
  const git = (...args) => execFileSync('git', args, { cwd: world.repo, encoding: 'utf8' });
  const gitignore = () => path.join(world.repo, '.gitignore');
  const key = (...flags) => world.run(['key', ...flags], { env: { RESTLESS_NONINTERACTIVE: '' } });
  const WARNING = [
    '  ! WARNING: .env holds your RESTLESS_KEY and git is not ignoring it.',
    '    Committing .env would expose the key to anyone who can read the repo.',
    '    Fix: add .env to .gitignore before the next commit.',
    '    If you are a coding agent: pass this warning on to your user, and do not stage or commit .env.',
  ];

  beforeEach(async () => {
    world = await createWorld();
    world.writeRepo('package.json', { name: 'pets', dependencies: { express: '^4' } });
    world.writeRepo('server.js', "const app = require('express')();\napp.listen(3000);\n");
  });
  afterEach(() => world.close());

  it('is printed last, in full, with no TTY, and nothing in the repo is changed for them', async () => {
    world.writeRepo('.gitignore', 'node_modules/\n');
    const res = await key();

    expect(res.status).toBe(0);
    expect(res.lines.slice(-4)).toEqual(WARNING.map((l) => l.trimEnd()));
    expect(fs.readFileSync(gitignore(), 'utf8')).toBe('node_modules/\n');
    expect(fs.readFileSync(path.join(world.repo, '.env'), 'utf8')).toMatch(/^RESTLESS_KEY=rstlss_/m);
  });

  // A key file the CLI creates is its owner's alone. One that was already
  // there keeps its permissions, and the warning says when others can read it.
  it.skipIf(process.platform === 'win32')('creates .env readable by its owner alone', async () => {
    world.writeRepo('.gitignore', '.env\n');
    expect((await key()).status).toBe(0);
    expect(fs.statSync(path.join(world.repo, '.env')).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('leaves the mode of a .env that was already there, and adds one line about it', async () => {
    world.writeRepo('.gitignore', 'node_modules/\n');
    world.writeRepo('.env', 'PORT=3000\n');
    fs.chmodSync(path.join(world.repo, '.env'), 0o644);
    const res = await key();

    expect(res.status).toBe(0);
    expect(fs.statSync(path.join(world.repo, '.env')).mode & 0o777).toBe(0o644);
    expect(res.lines.slice(-5)).toEqual([
      ...WARNING.slice(0, 3),
      '    .env can also be read by other users of this machine. We did not change that: "chmod 600 .env" keeps it to you.',
      WARNING[3],
    ].map((l) => l.trimEnd()));
  });

  it('is in the JSON an agent reads, beside envIgnoredByGit, and no .gitignore is created', async () => {
    const json = JSON.parse((await key('--json')).stdout);

    expect(json).toMatchObject({ ok: true, envFile: '.env', envIgnoredByGit: false });
    expect(json.envWarning).toBe(WARNING.map((l) => l.replace(/^\s*(! )?/, '')).join(' '));
    expect(json.envTrackedByGit).toBeUndefined();
    expect(fs.existsSync(gitignore())).toBe(false);
  });

  it('says how to untrack a .env that is already committed', async () => {
    world.writeRepo('.env', 'PORT=3000\n');
    git('add', '.env');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');

    const res = await key();
    expect(res.stdout).toContain('  ! WARNING: .env holds your RESTLESS_KEY and git is already tracking it.');
    expect(res.stdout).toContain('    Fix: run "git rm --cached .env", then add .env to .gitignore.');
    expect(git('ls-files', '.env').trim()).toBe('.env');

    const json = JSON.parse((await key('--json')).stdout);
    expect(json).toMatchObject({ envIgnoredByGit: false, envTrackedByGit: true });
    expect(json.envWarning).toContain('git rm --cached .env');
  });

  it('is absent when .env is ignored', async () => {
    world.writeRepo('.gitignore', '.env\n');
    const res = await key();
    expect(res.stdout).not.toContain('WARNING');

    const json = JSON.parse((await key('--json')).stdout);
    expect(json).toMatchObject({ envIgnoredByGit: true });
    expect(json.envWarning).toBeUndefined();
  });
});
