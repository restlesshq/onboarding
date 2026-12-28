import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createWorld, SPEC, TOKEN } from './helpers/onboarding-stub.js';

// Every case starts the real CLI at least once, several of them four times over.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// `init <token>` inside a coding agent: the playbook is printed and the run
// ends, so the token has to wait for `login`, several commands later, to claim
// the project. The real bin, against a local stand-in for the dashboard.
describe('init <token> inside a coding agent', () => {
  let world;
  beforeEach(async () => {
    world = await createWorld();
    world.writeRepo('package.json', { name: 'pets', dependencies: { express: '^4' } });
    world.writeRepo('.gitignore', '.env\n');
    world.writeRepo('server.js', "const app = require('express')();\napp.get('/pets', (req, res) => res.json([]));\napp.listen(3000);\n");
  });
  afterEach(() => world.close());

  // The agent's own shell: not a TTY, with the agent's marker in the environment.
  const agent = (args) => world.run(args, { env: { RESTLESS_NONINTERACTIVE: '' } });
  const storeDir = () => path.join(world.home, '.restless', 'onboarding');
  const stored = () => (fs.existsSync(storeDir()) ? fs.readdirSync(storeDir()) : []);
  const statuses = () => world.posts('status').map((p) => p.message);

  it('prints a playbook with no email question and no claim link to wait on', async () => {
    const res = await agent(['init', TOKEN]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain('# Restless setup - instructions for Codex');
    expect(res.stdout).toContain('npx restless key --json\n');
    expect(res.stdout).not.toContain('--email');
    expect(res.stdout).not.toMatch(/which email/i);
    expect(res.stdout).toContain('**You are done when it prints `Your API is in Restless`**');
    // The playbook goes into the agent's context: the token must not.
    expect(res.stdout + res.stderr).not.toContain(TOKEN);
    expect(statuses()).toEqual(['Started', 'Your coding agent is setting things up']);
    expect(world.posts().at(-1).progress).toBe(5);
  });

  describe('whose account the token belongs to', () => {
    const ACCOUNT_LINE = '  This sets up your API in the Restless account g***@example.com';
    const AGENT_LINE = '  If you are a coding agent: stop here and ask your user, unless you know that is their Restless account.';

    it('is asked first, printed above the playbook, and the playbook opens by confirming it with the user', async () => {
      const res = await agent(['init', TOKEN]);

      expect(res.status).toBe(0);
      expect(world.calls.map((c) => c.route).slice(0, 2)).toEqual(['account', 'events']);
      expect(world.calls[0].body).toEqual({ token: TOKEN });

      const lines = res.stdout.split('\n');
      const at = lines.indexOf(ACCOUNT_LINE);
      expect(at).toBeGreaterThan(-1);
      expect(lines[at + 1]).toBe(AGENT_LINE);
      expect(at).toBeLessThan(lines.findIndex((l) => l.startsWith('# Restless setup - instructions for')));

      // The step the token path had dropped: confirm the account before doing anything.
      const confirm = res.stdout.indexOf('## First - confirm whose Restless account this is');
      expect(confirm).toBeGreaterThan(-1);
      expect(confirm).toBeLessThan(res.stdout.indexOf('## Step 1'));
      const section = res.stdout.slice(confirm, res.stdout.indexOf('## What we already know'));
      expect(section).toContain('connects the project to the Restless account `g***@example.com`');
      expect(section).toMatch(/wait\s+for them to confirm it is their account before you run or change anything/);
      expect(section).toContain("If it isn't theirs, or they don't recognize it, stop here.");
    });

    it('is said again by login, as where the project went', async () => {
      await agent(['init', TOKEN]);
      world.writeRepo('.restless/openapi.json', SPEC);
      await agent(['register', '--oas', '.restless/openapi.json', '--name', 'Pets']);
      await agent(['key', '--json']);

      const res = await agent(['login']);
      expect(res.stdout).toContain('Connected to the Restless account g***@example.com. Nothing to open.');
      expect(res.lines.at(-2)).toBe('Your API is in Restless');
      // Asked once, by init. The later commands don't ask again.
      expect(world.calls.filter((c) => c.route === 'account')).toHaveLength(1);
    });

    it('hands over no playbook, and keeps no token, when the account cannot be checked', async () => {
      world.routes.account = () => ({ status: 503, body: { error: 'failed' } });
      const res = await agent(['init', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stdout).toContain("Couldn't check which Restless account this command belongs to, so nothing was done.");
      expect(res.stdout).not.toContain('instructions for');
      // One retry, and not even the token check after it.
      expect(world.calls.map((c) => c.route)).toEqual(['account', 'account']);
      expect(stored()).toEqual([]);
    });

    it('treats a 404 as an expired command', async () => {
      world.routes.account = () => ({ status: 404, body: { error: 'unknown_session' } });
      const res = await agent(['init', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stdout).toContain(`This command has expired. Get a new one at ${world.siteUrl}/onboarding`);
      expect(res.stdout).not.toContain('instructions for');
      expect(world.calls.map((c) => c.route)).toEqual(['account']);
    });

    it('warns above the playbook when the account is at another domain than the git email', async () => {
      execFileSync('git', ['config', 'user.email', 'dev@acme.test'], { cwd: world.repo });
      const res = await agent(['init', TOKEN]);

      expect(res.status).toBe(0);
      expect(res.stdout).toContain('  ! WARNING: that account is at example.com, and your git email is at acme.test.');
      expect(res.stdout.indexOf('WARNING')).toBeLessThan(res.stdout.indexOf('# Restless setup'));
    });

    it('asks nothing, and adds nothing to the playbook, without a token', async () => {
      const res = await agent(['init']);
      expect(world.calls).toEqual([]);
      expect(res.stdout).not.toContain('Restless account');
      expect(res.stdout).not.toContain('## First');
    });
  });

  // The debug log stores argv. Whatever was typed where the token goes is
  // kept out of it, a complete token or not.
  describe('what was typed in the token position never reaches the debug log', () => {
    for (const [name, typed] of [
      ['a token cut one character short', TOKEN.slice(0, 31)],
      ['a fragment under 16 characters', 'f00dfeed99'],
      ['four characters', 'c0de'],
      ['a token with something stuck to it', `${TOKEN}zz`],
      ['something that is not hex at all', 'Zq9-typed-by-hand'],
    ]) {
      it(`${name}, on a bare init`, async () => {
        const res = await agent(['init', typed]);

        expect(res.status).toBe(0);
        // Not a token, so `init` is the init it always was, and nothing is sent.
        expect(world.calls).toEqual([]);
        const log = JSON.parse(fs.readFileSync(path.join(world.debugDir, fs.readdirSync(world.debugDir)[0]), 'utf8'));
        expect(log.meta.argv).toEqual(['init', '[REDACTED]']);
        expect(world.debugLog()).not.toContain(typed);
      });
    }

    it('a piece of a token pasted after a flag', async () => {
      world.mappedRepo();
      const piece = TOKEN.slice(0, 12);
      const res = await world.run(['init:oas', '--api', piece]);

      expect(res.status).toBe(1);
      expect(world.debugLog()).not.toContain(piece);
      expect(res.stdout + res.stderr).not.toContain(piece);
    });
  });

  it('keeps the token in the user config dir, mode 0600, and never in the repo or the log', async () => {
    await agent(['init', TOKEN]);

    expect(stored()).toHaveLength(1);
    const file = path.join(storeDir(), stored()[0]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(TOKEN);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(world.repoText()).not.toContain(TOKEN);
    expect(world.debugLog()).not.toContain(TOKEN);
    expect(world.calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
  });

  it('exits 1 on an expired token instead of handing over a playbook that cannot finish', async () => {
    world.routes.events = () => ({ status: 404, body: { error: 'unknown_session' } });
    const res = await agent(['init', TOKEN]);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain(`This command has expired. Get a new one at ${world.siteUrl}/onboarding`);
    expect(res.stdout).not.toContain('instructions for');
    expect(stored()).toEqual([]);
    expect(world.calls.map((c) => c.route)).toEqual(['account', 'events']);
  });

  it('is exactly init when there is no token: the same playbook, and not one request', async () => {
    const res = await agent(['init']);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain('key --json --email <confirmed-email>');
    expect(res.stdout).toMatch(/which email/i);
    expect(res.stdout).not.toContain('Your API is in Restless');
    expect(world.calls).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('lets the latest init decide: one without a token forgets an earlier token', async () => {
    await agent(['init', TOKEN]);
    expect(stored()).toHaveLength(1);

    const res = await agent(['init']);
    expect(res.stdout).toContain('key --json --email <confirmed-email>');
    expect(stored()).toEqual([]);
  });

  it('ignores a word that is not a token rather than guessing at it', async () => {
    const res = await agent(['init', TOKEN.slice(0, 31)]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain('key --json --email <confirmed-email>');
    expect(world.calls).toEqual([]);
    expect(stored()).toEqual([]);
  });

  describe('the commands the playbook has the agent run', () => {
    beforeEach(async () => {
      await agent(['init', TOKEN]);
      world.writeRepo('.restless/openapi.json', SPEC);
    });

    const register = () => agent(['register', '--oas', '.restless/openapi.json', '--name', 'Pets']);

    it('post progress as they go, and login claims and ends on the done line', async () => {
      expect((await register()).status).toBe(0);
      expect((await agent(['key', '--json'])).status).toBe(0);
      const res = await agent(['login']);

      expect(res.status).toBe(0);
      // These two lines, exactly, last: the first is what the dashboard's prompt waits for.
      expect(res.lines.at(-2)).toBe('Your API is in Restless');
      expect(res.lines.at(-1)).toBe(`${world.siteUrl}/api/pets`);
      expect(res.stdout).not.toContain('/init/');

      expect(statuses()).toEqual([
        'Started',
        'Your coding agent is setting things up',
        'OpenAPI file ready (2 endpoints)',
        'Project registered',
        'Uploading to Restless',
        'Connecting to your account',
      ]);
      const progress = world.posts().map((p) => p.progress);
      expect(progress).toEqual([...progress].sort((a, b) => a - b));
      expect(Math.max(...progress)).toBeLessThan(100);

      // The real setup key, on the first claim, after the spec was staged.
      const routes = world.calls.map((c) => c.route);
      expect(world.calls.find((c) => c.route === 'claim').body).toEqual({ token: TOKEN, project_id: 'p1', setup_key: 'sk1' });
      expect(routes.indexOf('oas')).toBeLessThan(routes.indexOf('claim'));
      expect(routes).not.toContain('authStart');

      // Spent, so forgotten. And it never reached the repo or a log on the way.
      expect(stored()).toEqual([]);
      expect(world.repoText()).not.toContain(TOKEN);
      expect(world.debugLog()).not.toContain(TOKEN);
    });

    it('reports the claim as JSON with login --json', async () => {
      await register();
      await agent(['key', '--json']);
      const res = await agent(['login', '--json']);

      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: true, claimed: true, message: 'Your API is in Restless',
        url: `${world.siteUrl}/api/pets`, projectSlug: 'pets', projectId: 'p1',
      });
    });

    describe('naming the project for the page, so it can show the test requests live', () => {
      const projectCalls = () => world.calls.filter((c) => c.route === 'project');
      const verify = () => agent(['verify', '--json', '--url', world.siteUrl, '--path', '/pets']);

      it('is done once, by key, as soon as the project is registered and before verify sends anything', async () => {
        await register();
        expect(projectCalls()).toEqual([]);
        expect((await agent(['key', '--json'])).status).toBe(0);

        expect(projectCalls().map((c) => c.body)).toEqual([{ token: TOKEN, project_id: 'p1', setup_key: 'sk1' }]);
        expect(projectCalls()[0].url).not.toContain(TOKEN);

        await verify();
        expect((await agent(['login'])).status).toBe(0);
        // Not again from verify or login, and in the order the page needs.
        expect(projectCalls()).toHaveLength(1);
        const routes = world.calls.map((c) => c.route);
        expect(routes.indexOf('init')).toBeLessThan(routes.indexOf('project'));
        expect(routes.indexOf('project')).toBeLessThan(routes.indexOf('app'));
        expect(routes.indexOf('project')).toBeLessThan(routes.indexOf('claim'));
        // The setup key went in that body and nowhere it could be read back from.
        expect(world.debugLog()).not.toContain(TOKEN);
        expect(world.debugLog()).not.toContain('sk1');
      });

      for (const [status, error] of [[404, 'unknown_session'], [409, 'session_used'], [401, 'setup_key_invalid'], [500, 'failed']]) {
        it(`does not fail key, or change how login claims, when it is answered ${status} ${error}`, async () => {
          world.routes.project = () => ({ status, body: { error } });
          await register();
          const key = await agent(['key', '--json']);

          expect(key.status).toBe(0);
          expect(JSON.parse(key.stdout)).toMatchObject({ ok: true });
          expect(projectCalls()).toHaveLength(1);
          expect(statuses().at(-1)).toBe('Project registered');
          expect(world.posts('error')).toEqual([]);
          // The token is kept, and login still claims with it, with the same body as ever.
          expect(stored()).toHaveLength(1);
          const login = await agent(['login']);
          expect(login.status).toBe(0);
          expect(login.lines.at(-2)).toBe('Your API is in Restless');
          expect(world.calls.find((c) => c.route === 'claim').body).toEqual({ token: TOKEN, project_id: 'p1', setup_key: 'sk1' });
        });
      }

      it('is not done by a setup that has no token', async () => {
        await agent(['init']);
        await register();
        expect((await agent(['key', '--json'])).status).toBe(0);
        await verify();
        await agent(['login']);

        expect(world.calls.map((c) => c.route)).toContain('init');
        expect(projectCalls()).toEqual([]);
      });
    });

    it('posts that a live request arrived when verify passes, and nothing when it fails', async () => {
      await register();
      await agent(['key', '--json']);
      const verify = () => agent(['verify', '--json', '--url', world.siteUrl, '--path', '/pets']);

      // The server answers without the SDK's header: a check the agent will fix and re-run.
      world.routes.app = () => ({ status: 200, body: {} });
      const failed = await verify();
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain('"state": "no-sdk"');
      expect(statuses()).not.toContain('A live request reached Restless');

      world.routes.app = () => ({ status: 200, headers: { 'x-restless-id': 'req_1' }, body: {} });
      const passed = await verify();
      expect(JSON.parse(passed.stdout)).toMatchObject({ ok: true, state: 'ok', landed: true });
      expect(world.posts().at(-1)).toEqual({
        token: TOKEN, kind: 'status', message: 'A live request reached Restless', progress: 80,
      });
    });

    it('falls back to the claim link when the session will not take the project', async () => {
      world.routes.claim = () => ({ status: 409, body: { error: 'session_used' } });
      await register();
      await agent(['key', '--json']);
      const res = await agent(['login']);

      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain('Your API is in Restless');
      const start = world.calls.find((c) => c.route === 'authStart');
      expect(start.body).toMatchObject({ projectId: 'p1', setupKey: 'sk1' });
      expect(res.stdout).toContain(`${world.siteUrl}/init/${start.body.token}`);
      expect(start.body.token).not.toBe(TOKEN);
      // The token still takes posts, so its page is told the link took over.
      expect(statuses().at(-1)).toBe('Open the link in your terminal to finish');
      // That token is done with: the next login goes straight to the link.
      expect(stored()).toEqual([]);
      const before = world.calls.length;
      await agent(['login']);
      expect(world.calls.slice(before).map((c) => c.route)).not.toContain('claim');
    });

    it('tells the page the project has an owner, not to open the link, when the claim finds one', async () => {
      world.routes.claim = () => ({ status: 409, body: { error: 'already_claimed' } });
      await register();
      await agent(['key', '--json']);
      const res = await agent(['login']);

      // `login` still ends on its link, as it does today for a claimed project.
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`${world.siteUrl}/init/`);
      expect(res.stdout).not.toContain('Your API is in Restless');
      // The page is not sent to that link: it opens a project that is already someone's.
      expect(statuses().at(-1)).toBe('This project is already in a Restless account');
      expect(statuses()).not.toContain('Open the link in your terminal to finish');
      expect(world.posts('error')).toEqual([]);
      expect(stored()).toEqual([]);
    });

    it('tells the page the same when the upload already finds an owner, without trying the claim', async () => {
      await register();
      await agent(['key', '--json']);
      world.routes.oas = () => ({ status: 409, body: {} });
      const res = await agent(['login']);

      expect(res.status).toBe(0);
      expect(res.stdout).toContain('This project is already claimed.');
      expect(world.calls.map((c) => c.route)).not.toContain('claim');
      expect(statuses().at(-1)).toBe('This project is already in a Restless account');
      expect(statuses()).not.toContain('Open the link in your terminal to finish');
      expect(stored()).toEqual([]);
    });

    it('does not spend the token when the spec cannot be staged again under a renewed key', async () => {
      let inits = 0;
      let uploads = 0;
      world.routes.init = () => ({ status: 201, body: { project_id: 'p1', setup_key: `sk${++inits}` } });
      world.routes.claim = () => ({ status: 401, body: { error: 'setup_key_invalid' } });
      world.routes.oas = () => (++uploads === 1 ? { status: 201, body: {} } : { status: 500, body: { error: 'failed' } });
      await register();
      await agent(['key', '--json']);
      const res = await agent(['login']);

      expect(res.status).toBe(1);
      expect(res.stdout).toContain('OAS upload failed (HTTP 500)');
      expect(res.stdout).not.toContain('Your API is in Restless');
      expect(world.calls.filter((c) => c.route === 'claim')).toHaveLength(1);
      expect(world.calls.map((c) => c.route)).not.toContain('authStart');
      expect(stored()).toHaveLength(1);
    });

    it('keeps the token after a claim the server failed, so a later login can still claim', async () => {
      world.routes.claim = () => ({ status: 502, body: { error: 'failed' } });
      await register();
      await agent(['key', '--json']);
      const first = await agent(['login']);
      expect(first.stdout).toContain(`${world.siteUrl}/init/`);
      expect(stored()).toHaveLength(1);

      world.routes.claim = () => ({ status: 200, body: { claimed: true, project_slug: 'pets' } });
      const second = await agent(['login']);
      expect(second.lines.at(-2)).toBe('Your API is in Restless');
      expect(stored()).toEqual([]);
    });

    it('does not spend the token on a project with no spec yet', async () => {
      fs.rmSync(path.join(world.repo, '.restless', 'openapi.json'));
      await agent(['key', '--json']);
      const res = await agent(['login']);

      expect(res.status).toBe(1);
      expect(res.stdout).toContain('No OpenAPI spec is registered for this project yet.');
      expect(world.calls.map((c) => c.route)).not.toContain('claim');
      expect(stored()).toHaveLength(1);
    });

    it('leaves another repo alone: its login still hands out a claim link', async () => {
      const other = path.join(world.tmp, 'other');
      fs.mkdirSync(other);
      fs.cpSync(world.repo, other, { recursive: true });
      const there = (args) => world.run(args, { cwd: other, env: { RESTLESS_NONINTERACTIVE: '' } });
      await there(['register', '--oas', '.restless/openapi.json', '--name', 'Pets']);
      await there(['key', '--json', '--email', 'me@example.com']);
      const res = await there(['login']);

      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`${world.siteUrl}/init/`);
      expect(world.calls.map((c) => c.route)).not.toContain('claim');
      expect(stored()).toHaveLength(1);
    });
  });
});
