import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { lookupPlatforms, parseGitRemotes, normalizeRepoUrl, parseJsonOutput, isInstalled, mainCheckoutOf } from '../lib/base-url-platform.js';

let tmp;
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-platform-'))); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const write = (rel, content) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
};

/**
 * A machine with `bins` installed, answering each command line from
 * `replies` (a string is stdout of a command that worked; anything missing
 * fails, the way a CLI that isn't signed in does). Every command run is kept.
 */
function machine(bins, replies = {}) {
  const ran = [];
  return {
    ran,
    installed: (bin) => bins.includes(bin),
    run: async (command, args) => {
      const line = [command, ...args].join(' ');
      ran.push(line);
      const reply = replies[line];
      if (reply === undefined) return { ok: false, stdout: '' };
      return { ok: true, stdout: typeof reply === 'string' ? reply : JSON.stringify(reply) };
    },
  };
}

const look = (m, opts = {}) => lookupPlatforms({ dirs: [tmp], rootDir: tmp, run: m.run, installed: m.installed, env: {}, ...opts });
const pairs = (res) => res.candidates.map((c) => [c.source, c.url, c.weight]);

const REMOTES = 'origin\tgit@github.com:widgetco/pets.git (fetch)\norigin\tgit@github.com:widgetco/pets.git (push)\n';

describe('helpers', () => {
  it('reads GitHub and Heroku remotes, and compares repo addresses whatever their form', () => {
    const remotes = parseGitRemotes([
      'origin\thttps://github.com/widgetco/pets.git (fetch)',
      'origin\thttps://github.com/widgetco/pets.git (push)',
      'heroku\thttps://git.heroku.com/pets-prod.git (fetch)',
      'staging\tgit@heroku.com:pets-staging.git (fetch)',
    ].join('\n'));
    expect(remotes.github).toBe('widgetco/pets');
    expect(remotes.heroku).toEqual([{ app: 'pets-prod', remote: 'heroku' }, { app: 'pets-staging', remote: 'staging' }]);
    expect(normalizeRepoUrl('git@github.com:WidgetCo/Pets.git')).toBe('github.com/widgetco/pets');
    expect(normalizeRepoUrl('https://github.com/widgetco/pets')).toBe('github.com/widgetco/pets');
    expect(normalizeRepoUrl('https://token@github.com/widgetco/pets.git/')).toBe('github.com/widgetco/pets');
  });

  it('finds JSON after a notice, and gives up quietly on anything else', () => {
    expect(parseJsonOutput('Update available!\n{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonOutput('[1,2]')).toEqual([1, 2]);
    expect(parseJsonOutput('Error: not logged in')).toBeNull();
    expect(parseJsonOutput('')).toBeNull();
  });

  it('counts only a real executable on PATH as installed', () => {
    fs.writeFileSync(path.join(tmp, 'vercel'), '#!/bin/sh\n');
    fs.mkdirSync(path.join(tmp, 'render'));
    expect(isInstalled('vercel', { PATH: tmp })).toBe(true);
    expect(isInstalled('render', { PATH: tmp })).toBe(false);
    expect(isInstalled('netlify', { PATH: tmp })).toBe(false);
    expect(isInstalled('vercel', {})).toBe(false);
  });
});

// A coding agent often works in a git worktree, which has none of the
// untracked link files (`.vercel/`, `.netlify/`) the main checkout has.
describe('a linked git worktree', () => {
  const DOMAINS = 'vercel api /v9/projects/prj_1/domains?teamId=team_1 -X GET --raw';
  let main;
  let tree;
  beforeEach(() => {
    main = path.join(tmp, 'main');
    tree = path.join(tmp, 'trees', 'oslo');
    fs.mkdirSync(path.join(main, '.git', 'worktrees', 'oslo'), { recursive: true });
    fs.mkdirSync(tree, { recursive: true });
    fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'oslo')}\n`);
  });

  it('is traced back to its main checkout, and nothing else is', () => {
    expect(mainCheckoutOf(tree)).toBe(main);
    expect(mainCheckoutOf(main)).toBeNull();
    expect(mainCheckoutOf(tmp)).toBeNull();
    // A submodule's `.git` file points somewhere else, and so does one that names a folder that is gone.
    fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${path.join(main, '.git', 'modules', 'oslo')}\n`);
    expect(mainCheckoutOf(tree)).toBeNull();
    fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${path.join(tmp, 'gone', '.git', 'worktrees', 'oslo')}\n`);
    expect(mainCheckoutOf(tree)).toBeNull();
    fs.writeFileSync(path.join(tree, '.git'), 'gitdir: ../relative/.git/worktrees/oslo\n');
    expect(mainCheckoutOf(tree)).toBeNull();
  });

  it("uses the main checkout's Vercel link, in the same folder of the repo, with the same two reads", async () => {
    fs.mkdirSync(path.join(main, 'apps', 'api', '.vercel'), { recursive: true });
    fs.writeFileSync(path.join(main, 'apps', 'api', '.vercel', 'project.json'), JSON.stringify({ projectId: 'prj_1', orgId: 'team_1' }));
    fs.mkdirSync(path.join(tree, 'apps', 'api'), { recursive: true });
    const m = machine(['vercel'], { 'vercel --version': '68.2.0', [DOMAINS]: { domains: [{ name: 'api.widgetco.dev', verified: true }] } });
    const res = await lookupPlatforms({ dirs: [path.join(tree, 'apps', 'api'), tree], rootDir: tree, run: m.run, installed: m.installed, env: {} });
    expect(pairs(res)).toEqual([['Vercel', 'api.widgetco.dev', 95]]);
    expect(m.ran).toEqual(['vercel --version', DOMAINS]);
    // Read, not copied: the worktree still has no link of its own.
    expect(fs.existsSync(path.join(tree, 'apps', 'api', '.vercel'))).toBe(false);
  });

  it("prefers the worktree's own link when it has one", async () => {
    write('trees/oslo/.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
    write('main/.vercel/project.json', { projectId: 'prj_other', orgId: 'team_1' });
    const m = machine(['vercel'], { 'vercel --version': '68.2.0', [DOMAINS]: { domains: [{ name: 'api.widgetco.dev', verified: true }] } });
    const res = await lookupPlatforms({ dirs: [tree], rootDir: tree, run: m.run, installed: m.installed, env: {} });
    expect(pairs(res)).toEqual([['Vercel', 'api.widgetco.dev', 95]]);
  });
});

describe('lookupPlatforms', () => {
  it('runs nothing at all when no platform CLI is installed', async () => {
    write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
    write('fly.toml', 'app = "pets"\n');
    const m = machine([]);
    expect(await look(m)).toEqual({ candidates: [], asked: [] });
    expect(m.ran).toEqual([]);
  });

  it('is turned off by RESTLESS_SKIP_PLATFORM_LOOKUP', async () => {
    write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
    const m = machine(['vercel'], { 'vercel --version': '68.2.0' });
    expect(await look(m, { env: { RESTLESS_SKIP_PLATFORM_LOOKUP: '1' } })).toEqual({ candidates: [], asked: [] });
    expect(m.ran).toEqual([]);
  });

  describe('Vercel', () => {
    const DOMAINS = 'vercel api /v9/projects/prj_1/domains?teamId=team_1 -X GET --raw';
    const reply = {
      domains: [
        { name: 'api.widgetco.dev', verified: true },
        { name: 'pets-api.vercel.app', verified: true },
        { name: '*.widgetco.dev', verified: true },
        { name: 'pending.widgetco.dev', verified: false },
        { name: 'old.widgetco.dev', verified: true, redirect: 'api.widgetco.dev' },
        { name: 'staging.widgetco.dev', verified: true, gitBranch: 'staging' },
        { name: 'qa.widgetco.dev', verified: true, customEnvironmentId: 'env_1' },
      ],
    };

    it("reads the linked project's production domains: custom ahead of the default, previews and wildcards left out", async () => {
      write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1', projectName: 'pets-api' });
      const m = machine(['vercel'], { 'vercel --version': 'Vercel CLI 68.2.0\n68.2.0', [DOMAINS]: reply });
      const res = await look(m);
      expect(pairs(res)).toEqual([['Vercel', 'api.widgetco.dev', 95], ['Vercel', 'pets-api.vercel.app', 80]]);
      expect(res.asked).toEqual(['Vercel']);
      // Two commands, both reads. No login, no link, no deploy.
      expect(m.ran).toEqual(['vercel --version', DOMAINS]);
    });

    it('leaves a directory that is not linked alone', async () => {
      const m = machine(['vercel'], { 'vercel --version': '68.2.0', [DOMAINS]: reply });
      expect(pairs(await look(m))).toEqual([]);
      expect(m.ran).toEqual([]);
    });

    it('never runs `vercel api` on a CLI too old to have it, where the words would mean a deploy', async () => {
      write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
      for (const version of ['50.4.0', '39.1.1', 'garbage']) {
        const m = machine(['vercel'], { 'vercel --version': version, [DOMAINS]: reply });
        expect(pairs(await look(m))).toEqual([]);
        expect(m.ran).toEqual(['vercel --version']);
      }
    });

    it('asks without a team for a personal account, and refuses an id that is not one', async () => {
      write('.vercel/project.json', { projectId: 'prj_1', orgId: 'user_abc' });
      const m = machine(['vercel'], { 'vercel --version': '68.2.0', 'vercel api /v9/projects/prj_1/domains -X GET --raw': { domains: [{ name: 'api.widgetco.dev' }] } });
      expect(pairs(await look(m))).toEqual([['Vercel', 'api.widgetco.dev', 95]]);

      write('.vercel/project.json', { projectId: 'prj_1/../../teams', orgId: 'team_1' });
      const bad = machine(['vercel'], { 'vercel --version': '68.2.0' });
      expect(pairs(await look(bad))).toEqual([]);
      expect(bad.ran).toEqual([]);
    });

    it('is skipped when the CLI is signed out, which is a failed command and not a prompt', async () => {
      write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
      const m = machine(['vercel'], { 'vercel --version': '68.2.0' });
      expect(await look(m)).toEqual({ candidates: [], asked: [] });
    });
  });

  describe('Fly', () => {
    it("reads the app's hostname and its certificates, for the app fly.toml names", async () => {
      write('fly.toml', 'app = "pets-api"\n');
      const m = machine(['fly'], {
        'fly status -a pets-api --json': { Name: 'pets-api', Hostname: 'pets-api.fly.dev' },
        'fly certs list -a pets-api --json': [{ Hostname: 'api.widgetco.dev' }, { Hostname: '*.widgetco.dev' }, { Hostname: 'pets-api.fly.dev' }],
      });
      expect(pairs(await look(m)).sort()).toEqual([['Fly', 'api.widgetco.dev', 95], ['Fly', 'pets-api.fly.dev', 80]]);
      expect(m.ran.sort()).toEqual(['fly certs list -a pets-api --json', 'fly status -a pets-api --json']);
    });

    it('uses flyctl when that is the name installed, and runs nothing without a fly.toml', async () => {
      const none = machine(['flyctl']);
      expect(pairs(await look(none))).toEqual([]);
      expect(none.ran).toEqual([]);

      write('fly.toml', 'app = "pets-api"\n');
      const m = machine(['flyctl'], { 'flyctl status -a pets-api --json': { Hostname: 'pets-api.fly.dev' } });
      expect(pairs(await look(m))).toEqual([['Fly', 'pets-api.fly.dev', 80]]);
    });
  });

  describe('Render', () => {
    it('reads the web services built from this repo, and no other', async () => {
      const m = machine(['render', 'git'], {
        'git -c core.fsmonitor=false remote -v': REMOTES,
        'render services -o json': [
          { service: { name: 'pets-api', type: 'web_service', repo: 'https://github.com/widgetco/pets', branch: 'main', serviceDetails: { url: 'https://pets-api-x1y2.onrender.com' } } },
          { service: { name: 'pets-jobs', type: 'background_worker', repo: 'https://github.com/widgetco/pets' } },
          { service: { name: 'other', type: 'web_service', repo: 'https://github.com/widgetco/other', serviceDetails: { url: 'https://other.onrender.com' } } },
          { postgres: { name: 'db' } },
        ],
      });
      expect(pairs(await look(m))).toEqual([['Render', 'https://pets-api-x1y2.onrender.com', 80]]);
      expect(m.ran).toEqual(['git -c core.fsmonitor=false remote -v', 'render services -o json']);
    });

    it('runs nothing when the checkout has no remote to match a service against', async () => {
      const m = machine(['render', 'git'], { 'git -c core.fsmonitor=false remote -v': '' });
      expect(pairs(await look(m))).toEqual([]);
      expect(m.ran).toEqual(['git -c core.fsmonitor=false remote -v']);
    });
  });

  it('Netlify: the linked site only, custom domain ahead of the default', async () => {
    const none = machine(['netlify']);
    await look(none);
    expect(none.ran).toEqual([]);

    write('.netlify/state.json', { siteId: 'site-123' });
    const line = 'netlify api getSite --data {"site_id":"site-123"}';
    const m = machine(['netlify'], { [line]: { custom_domain: 'api.widgetco.dev', domain_aliases: ['pets.widgetco.dev'], ssl_url: 'https://pets.netlify.app' } });
    expect(pairs(await look(m))).toEqual([
      ['Netlify', 'api.widgetco.dev', 92], ['Netlify', 'pets.widgetco.dev', 86], ['Netlify', 'https://pets.netlify.app', 75],
    ]);
    expect(m.ran).toEqual([line]);
  });

  it('Railway: `status` only, with each environment named so a staging domain can be told apart', async () => {
    const m = machine(['railway'], {
      'railway status --json': {
        environments: { edges: [
          { node: { name: 'production', serviceInstances: { edges: [{ node: { domains: { customDomains: [{ domain: 'api.widgetco.dev' }], serviceDomains: [{ domain: 'pets-production.up.railway.app' }] } } }] } } },
          { node: { name: 'staging', serviceInstances: { edges: [{ node: { domains: { customDomains: [], serviceDomains: [{ domain: 'pets-x.up.railway.app' }] } } }] } } },
        ] },
      },
    });
    const res = await look(m);
    expect(res.candidates.map((c) => [c.url, c.weight, c.hint])).toEqual([
      ['api.widgetco.dev', 95, 'production'],
      ['pets-production.up.railway.app', 80, 'production'],
      ['pets-x.up.railway.app', 80, 'staging'],
    ]);
    // `railway domain` creates a domain. It is never run.
    expect(m.ran).toEqual(['railway status --json']);
  });

  describe('Heroku', () => {
    const remotes = 'heroku\thttps://git.heroku.com/pets-prod.git (fetch)\n';

    it('checks who is signed in first, then reads the domains of the app the remote names', async () => {
      const m = machine(['heroku', 'git'], {
        'git -c core.fsmonitor=false remote -v': remotes,
        'heroku auth:whoami': 'someone@widgetco.dev',
        'heroku domains -a pets-prod --json': [{ hostname: 'pets-prod-abc.herokuapp.com', kind: 'heroku' }, { hostname: 'api.widgetco.dev', kind: 'custom' }, { hostname: '*.widgetco.dev', kind: 'custom' }],
      });
      const res = await look(m);
      expect(pairs(res)).toEqual([['Heroku', 'pets-prod-abc.herokuapp.com', 80], ['Heroku', 'api.widgetco.dev', 95]]);
      expect(m.ran).toEqual(['git -c core.fsmonitor=false remote -v', 'heroku auth:whoami', 'heroku domains -a pets-prod --json']);
      // The account the CLI is signed in as is not kept.
      expect(JSON.stringify(res)).not.toContain('someone@');
    });

    it('stops at `auth:whoami` when signed out: no other command gets the chance to open a login', async () => {
      const m = machine(['heroku', 'git'], { 'git -c core.fsmonitor=false remote -v': remotes });
      expect(pairs(await look(m))).toEqual([]);
      expect(m.ran).toEqual(['git -c core.fsmonitor=false remote -v', 'heroku auth:whoami']);
    });

    it('runs nothing when no remote points at Heroku', async () => {
      const m = machine(['heroku', 'git'], { 'git -c core.fsmonitor=false remote -v': REMOTES, 'heroku auth:whoami': 'x' });
      expect(pairs(await look(m))).toEqual([]);
      expect(m.ran).toEqual(['git -c core.fsmonitor=false remote -v']);
    });
  });

  describe('GitHub', () => {
    it("reads the repo's homepage and where its latest production deployment went", async () => {
      const m = machine(['gh', 'git'], {
        'git -c core.fsmonitor=false remote -v': REMOTES,
        'gh repo view widgetco/pets --json homepageUrl': { homepageUrl: 'https://widgetco.dev' },
        'gh api repos/widgetco/pets/deployments?per_page=30': [{ id: 7, environment: 'Preview' }, { id: 5, environment: 'production' }],
        'gh api repos/widgetco/pets/deployments/5/statuses?per_page=5': [{ state: 'in_progress', environment_url: '' }, { state: 'success', environment_url: 'https://api.widgetco.dev' }],
      });
      expect(pairs(await look(m)).sort()).toEqual([
        ['a GitHub production deployment', 'https://api.widgetco.dev', 72],
        ['the GitHub repo homepage', 'https://widgetco.dev', 30],
      ]);
    });

    it("drops a deployment's own one-off address, which is a build and not the project", async () => {
      const m = machine(['gh', 'git'], {
        'git -c core.fsmonitor=false remote -v': REMOTES,
        'gh repo view widgetco/pets --json homepageUrl': { homepageUrl: '' },
        'gh api repos/widgetco/pets/deployments?per_page=30': [{ id: 5, environment: 'Production' }],
        'gh api repos/widgetco/pets/deployments/5/statuses?per_page=5': [{ state: 'success', environment_url: 'https://pets-9x8y7z6w5-widgetco.vercel.app' }],
      });
      expect(pairs(await look(m))).toEqual([]);
    });

    it('runs nothing for a repo that is not on GitHub', async () => {
      const m = machine(['gh', 'git'], { 'git -c core.fsmonitor=false remote -v': 'origin\tgit@gitlab.com:widgetco/pets.git (fetch)\n' });
      expect(pairs(await look(m))).toEqual([]);
      expect(m.ran).toEqual(['git -c core.fsmonitor=false remote -v']);
    });
  });

  it('asks every installed CLI at once and keeps what each one said', async () => {
    write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
    write('fly.toml', 'app = "pets-api"\n');
    const m = machine(['vercel', 'fly'], {
      'vercel --version': '68.2.0',
      'vercel api /v9/projects/prj_1/domains?teamId=team_1 -X GET --raw': { domains: [{ name: 'api.widgetco.dev' }] },
      'fly status -a pets-api --json': { Hostname: 'pets-api.fly.dev' },
    });
    const res = await look(m);
    expect(pairs(res).sort()).toEqual([['Fly', 'pets-api.fly.dev', 80], ['Vercel', 'api.widgetco.dev', 95]]);
    expect(res.asked.sort()).toEqual(['Fly', 'Vercel']);
  });

  it('never runs a command that signs in, links, installs or changes anything, whatever is installed', async () => {
    write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
    write('.netlify/state.json', { siteId: 'site-123' });
    write('fly.toml', 'app = "pets-api"\n');
    const ran = [];
    const run = async (command, args) => {
      ran.push([command, ...args].join(' '));
      if (command === 'git') return { ok: true, stdout: `${REMOTES}heroku\thttps://git.heroku.com/pets-prod.git (fetch)\n` };
      if (command === 'vercel' && args[0] === '--version') return { ok: true, stdout: '68.2.0' };
      if (command === 'heroku' && args[0] === 'auth:whoami') return { ok: true, stdout: 'x' };
      return { ok: true, stdout: '{}' };
    };
    await lookupPlatforms({ dirs: [tmp], rootDir: tmp, run, installed: () => true, env: {} });
    expect(ran.length).toBeGreaterThan(8);
    for (const line of ran) {
      expect(line).not.toMatch(/\b(login|logout|link|unlink|init|deploy|up|add|create|rm|remove|delete|set|install|update|upgrade|open|switch|use|env|secrets?|token)\b/);
      expect(line).not.toMatch(/ -X (POST|PUT|PATCH|DELETE)| --yes\b| -y\b|^railway domain/);
    }
  });

  it('returns what it has when a CLI hangs, and does not wait for it', async () => {
    write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
    write('fly.toml', 'app = "pets-api"\n');
    const run = (command, args) => {
      if (command === 'vercel') return new Promise(() => {});
      if (args[0] === 'status') return Promise.resolve({ ok: true, stdout: '{"Hostname":"pets-api.fly.dev"}' });
      return Promise.resolve({ ok: false, stdout: '' });
    };
    // On the test's own clock, so a busy machine cannot fail it.
    vi.useFakeTimers();
    try {
      const pending = lookupPlatforms({ dirs: [tmp], rootDir: tmp, run, installed: (b) => ['vercel', 'fly'].includes(b), env: {}, budgetMs: 150 });
      await vi.advanceTimersByTimeAsync(150);
      expect(pairs(await pending)).toEqual([['Fly', 'pets-api.fly.dev', 80]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a CLI that prints nonsense, or throws, as one that was not there', async () => {
    write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
    write('fly.toml', 'app = "pets-api"\n');
    const run = async (command, args) => {
      if (command === 'fly') throw new Error('boom');
      if (args[0] === '--version') return { ok: true, stdout: '68.2.0' };
      return { ok: true, stdout: '<html>Sign in to continue</html>' };
    };
    expect(await lookupPlatforms({ dirs: [tmp], rootDir: tmp, run, installed: () => true, env: {} }))
      .toEqual({ candidates: [], asked: [] });
  });
});

describe('the real runner', () => {
  it('gives a command no stdin to wait on, a time limit, and an environment that says nobody is there', async () => {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    // Stands in for a CLI that reads for an answer: it replies once stdin
    // ends, and names the right domain only if nothing was typed at it and
    // it was told nobody is there.
    fs.writeFileSync(path.join(bin, 'vercel'), [
      `#!${process.execPath}`,
      "if (process.argv[2] === '--version') { console.log('68.2.0'); process.exit(0); }",
      "let input = '';",
      "process.stdin.on('data', (d) => { input += d; });",
      "process.stdin.on('end', () => {",
      "  const name = process.env.CI === '1' && input === '' ? 'api.widgetco.dev' : 'wrong.widgetco.dev';",
      '  console.log(JSON.stringify({ domains: [{ name }] }));',
      '});',
      '',
    ].join('\n'));
    fs.chmodSync(path.join(bin, 'vercel'), 0o755);
    write('.vercel/project.json', { projectId: 'prj_1', orgId: 'team_1' });
    const before = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${before}`;
    try {
      const res = await lookupPlatforms({ dirs: [tmp], rootDir: tmp, installed: (b) => b === 'vercel', env: {} });
      expect(pairs(res)).toEqual([['Vercel', 'api.widgetco.dev', 95]]);
    } finally {
      process.env.PATH = before;
    }
  });

  it('kills a command that outlives its time limit', async () => {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'railway'), `#!${process.execPath}\nsetTimeout(() => {}, 60000);\n`);
    fs.chmodSync(path.join(bin, 'railway'), 0o755);
    const before = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${before}`;
    const started = Date.now();
    try {
      const res = await lookupPlatforms({ dirs: [tmp], rootDir: tmp, installed: (b) => b === 'railway', env: {}, budgetMs: 600 });
      expect(res.candidates).toEqual([]);
      // Nowhere near the minute the command would take. Loose, for a busy machine.
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      process.env.PATH = before;
    }
  });
});
