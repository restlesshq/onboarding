import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createWorld, PETS_API, SPEC, TOKEN } from './helpers/onboarding-stub.js';

// Every case starts the real CLI at least once, several of them four times over.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The real bin, a temp HOME and repo, and a local stub for the dashboard.
describe('init:oas <token>', () => {
  let world;
  beforeEach(async () => { world = await createWorld(); });
  afterEach(async () => { await world.close(); });

  const routes = () => world.calls.map((c) => c.route);

  // What every dead or unusable command ends on: why, where the next one
  // comes from, and (these runs have no terminal) what a coding agent does.
  const DEAD = () => `This command no longer works: it expired, was replaced, or was already used. Get a new one at ${world.siteUrl}/onboarding`;
  const NEW_COMMAND = () => `If you are a coding agent: do not run this command again, and do not do the setup another way. Ask your user to open ${world.siteUrl}/onboarding and copy a new command.`;
  const GIVE_LINK = 'If you are a coding agent: do not run this command again. Give the link below to your user to open, as the last line of your summary: it connects the project to their account.';

  describe('the token', () => {
    it('prints usage and exits 1 without one, before any request', async () => {
      const res = await world.run(['init:oas']);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain('npx restless init:oas <token>');
      expect(res.stderr.trim().split('\n')).toEqual([
        `init:oas needs the token from your dashboard. Copy the whole command from ${world.siteUrl}/onboarding`,
        NEW_COMMAND(),
      ]);
      expect(world.calls).toEqual([]);
      // A missing argument is not a failed setup: no "send debugging info" offer.
      expect(res.stdout).not.toContain('submit-debug');
    });

    it('rejects a malformed one without echoing it or logging it', async () => {
      const cut = TOKEN.slice(0, 31);
      const res = await world.run(['init:oas', cut]);
      expect(res.status).toBe(1);
      expect(res.stderr.trim().split('\n')).toEqual([
        `That isn't a token from your dashboard (32 characters, 0-9 and a-f). Copy the whole command again from ${world.siteUrl}/onboarding`,
        NEW_COMMAND(),
      ]);
      expect(res.stdout + res.stderr).not.toContain(cut);
      expect(world.debugLog()).not.toContain(cut);
      expect(world.calls).toEqual([]);
    });

    it('is found after a flag, and under the spaced form', async () => {
      world.routes.events = () => ({ status: 404, body: { error: 'unknown_session' } });
      for (const args of [['init:oas', '--json', TOKEN], ['init', 'oas', TOKEN], ['init:oas', '--api', '.', TOKEN]]) {
        world.calls.length = 0;
        const res = await world.run(args);
        expect(res.status).toBe(1);
        expect(world.calls.find((c) => c.route === 'events')).toMatchObject({ body: { token: TOKEN } });
      }
    });

    it('exits 1 on an expired one before doing any work', async () => {
      world.mappedRepo();
      world.installCodex();
      world.routes.events = () => ({ status: 404, body: { error: 'unknown_session' } });

      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      // Why, where the next command comes from, and what an agent does about it. Nothing else.
      expect(res.stderr.trim().split('\n')).toEqual([DEAD(), NEW_COMMAND()]);
      // Whose account, then the check itself, and nothing registered or written.
      expect(routes()).toEqual(['account', 'events']);
      expect(world.calls[1]).toMatchObject({
        route: 'events', body: { token: TOKEN, kind: 'status', message: 'Started', progress: 1 },
      });
      expect(fs.existsSync(path.join(world.repo, '.env'))).toBe(false);
      // The user's to fix with a new command, so no bug-report offer.
      expect(res.stdout).not.toContain('submit-debug');
      expect(world.debugLog()).toContain('report.skip');
    });
  });

  // Anyone can mint a command in their own account and get someone else, or
  // their coding agent, to run it. So the command says whose account it is
  // before it does anything, and does nothing without knowing.
  describe('whose account the token belongs to', () => {
    const ACCOUNT_LINE = '  This sets up your API in the Restless account g***@example.com';
    const AGENT_LINE = '  If you are a coding agent: stop here and ask your user, unless you know that is their Restless account.';
    const NO_LABEL = "Couldn't check which Restless account this command belongs to, so nothing was done. Try again in a minute.";
    const git = (...args) => execFileSync('git', args, { cwd: world.repo, encoding: 'utf8' });
    beforeEach(() => {
      world.mappedRepo();
      world.installCodex();
    });

    it('is asked first and printed on its own line before any work, with what an agent must do', async () => {
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      expect(routes()[0]).toBe('account');
      expect(world.calls[0].body).toEqual({ token: TOKEN });
      expect(world.calls[0].url).not.toContain(TOKEN);
      // Before the token check, the registration and the upload.
      for (const later of ['events', 'init', 'oas', 'claim']) expect(routes().indexOf('account')).toBeLessThan(routes().indexOf(later));

      const lines = res.stdout.split('\n');
      const at = lines.indexOf(ACCOUNT_LINE);
      expect(at).toBeGreaterThan(-1);
      // No TTY here, so the reader may be an agent.
      expect(lines[at + 1]).toBe(AGENT_LINE);
      expect(at).toBeLessThan(lines.findIndex((l) => l.includes('getting your OpenAPI file')));
      expect(at).toBeLessThan(lines.findIndex((l) => l.includes('Uploaded docs/openapi.json')));
      // And where it went, at the end, for a reader who only sees the end.
      expect(res.stdout).toContain('Connected to the Restless account g***@example.com.');
      expect(res.stdout).not.toContain('WARNING');
      expect(res.lines.at(-2)).toBe('Your API is in Restless');
    });

    it('goes to stderr and into the JSON with --json', async () => {
      const res = await world.run(['init:oas', TOKEN, '--json']);
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, account: 'g***@example.com' });
      expect(res.stderr).toContain(ACCOUNT_LINE);
      expect(res.stderr).toContain(AGENT_LINE);
    });

    it('says the same in --json, with the next step as a field', async () => {
      world.routes.account = () => ({ status: 404, body: { error: 'unknown_session' } });
      const res = await world.run(['init:oas', TOKEN, '--json']);

      expect(res.status).toBe(1);
      expect(JSON.parse(res.stdout)).toEqual({ ok: false, error: DEAD(), next: NEW_COMMAND() });
      expect(res.stderr.trim().split('\n')).toEqual([DEAD(), NEW_COMMAND()]);
    });

    it('treats a 404 as an expired command, and stops there', async () => {
      world.routes.account = () => ({ status: 404, body: { error: 'unknown_session' } });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stderr.trim().split('\n')).toEqual([DEAD(), NEW_COMMAND()]);
      expect(routes()).toEqual(['account']);
      expect(res.stdout).not.toContain('Restless account');
    });

    for (const [name, answer] of [
      ['a server error', { status: 503, body: { error: 'failed' } }],
      ['a rate limit', { status: 429, body: { error: 'rate_limited' } }],
    ]) {
      it(`does no work without a label: ${name} is retried once, then the run exits non-zero`, async () => {
        world.routes.account = () => answer;
        const res = await world.run(['init:oas', TOKEN]);

        expect(res.status).toBe(1);
        expect(res.stderr.trim()).toBe(NO_LABEL);
        // Two tries, and nothing else: no token check, no project, no key on disk.
        expect(routes()).toEqual(['account', 'account']);
        expect(fs.existsSync(path.join(world.repo, '.env'))).toBe(false);
        expect(res.stdout).not.toContain('Your API is in Restless');
      });
    }

    it('does no work when the answer has no label in it', async () => {
      world.routes.account = () => ({ status: 200, body: {} });
      const res = await world.run(['init:oas', TOKEN, '--json']);

      expect(res.status).toBe(1);
      expect(JSON.parse(res.stdout)).toEqual({ ok: false, error: NO_LABEL });
      expect(routes()).toEqual(['account']);
    });

    it('carries on when the second try answers', async () => {
      let n = 0;
      world.routes.account = () => (++n === 1 ? { status: 500, body: {} } : { status: 200, body: { account: 'g***@example.com' } });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      expect(res.stdout).toContain(ACCOUNT_LINE);
      expect(routes().slice(0, 3)).toEqual(['account', 'account', 'events']);
    });

    it('prints a label as plain text, whatever the server put in it', async () => {
      world.routes.account = () => ({ status: 200, body: { account: '\u001b[2Kg***@example.com\r' } });
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.stdout.split('\n')).toContain(ACCOUNT_LINE);
    });

    it('warns loudly, and still runs, when the account is at another domain than the git email', async () => {
      git('config', 'user.email', 'dev@acme.test');
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      const lines = res.stdout.split('\n');
      const at = lines.indexOf(ACCOUNT_LINE);
      expect(lines.slice(at, at + 5)).toEqual([
        ACCOUNT_LINE,
        AGENT_LINE,
        '',
        '  ! WARNING: that account is at example.com, and your git email is at acme.test.',
        "    If g***@example.com is not your account, stop: your API would be set up in someone else's Restless account.",
      ]);
      // The git email is read here and compared here. It is sent nowhere.
      expect(JSON.stringify(world.calls)).not.toContain('acme.test');
    });

    it('says nothing more when the domains match, or there is no git email to compare', async () => {
      const none = await world.run(['init:oas', TOKEN]);
      expect(none.stdout).not.toContain('WARNING');

      git('config', 'user.email', 'Greta@Example.com');
      const same = await world.run(['init:oas', TOKEN]);
      expect(same.stdout).toContain(ACCOUNT_LINE);
      expect(same.stdout).not.toContain('WARNING');
    });
  });

  // A run that has failed, or was stopped, must not go on posting: every post
  // keeps its token alive.
  describe('a run that fails or is stopped', () => {
    it('posts nothing after its error, and exits', async () => {
      world.codeRepo();
      // No coding agent on PATH: the run fails after the token check.
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(world.posts().at(-1).kind).toBe('error');
      expect(world.posts().filter((p) => p.kind === 'error')).toHaveLength(1);
    });

    it.skipIf(process.platform === 'win32')('stops its heartbeat and exits promptly when it is killed mid-run', async () => {
      world.codeRepo();
      // A model run that outlasts the test: the heartbeat is the only thing posting.
      world.installCodex({ apis: [PETS_API], spec: SPEC, delayMs: 20_000 });
      const { child, done } = world.start(['init:oas', TOKEN]);
      const until = async (check) => { while (!check()) await new Promise((r) => setTimeout(r, 50)); };
      await until(() => world.posts('activity').length >= 1);

      const killedAt = Date.now();
      child.kill('SIGTERM');
      const res = await done;

      expect(Date.now() - killedAt).toBeLessThan(5000);
      expect(res.status).toBe(143);
      // The page is told, once, and that is the last post.
      expect(world.posts().at(-1)).toEqual({ token: TOKEN, kind: 'error', message: 'Setup stopped before it finished' });
      const sent = world.calls.length;
      // Longer than a heartbeat: nothing is left running that could post.
      await new Promise((r) => setTimeout(r, 3500));
      expect(world.calls).toHaveLength(sent);
    }, 30_000);
  });

  describe('the happy path', () => {
    beforeEach(() => {
      world.mappedRepo();
      world.installCodex();
    });

    it('posts progress, uploads the spec, claims, and ends on the done line', async () => {
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      // Exactly this line, on its own, then the project's URL, last.
      expect(res.stdout.split('\n').filter(Boolean).slice(-2)).toEqual([
        'Your API is in Restless',
        `${world.siteUrl}/api/pets`,
      ]);

      // Whose account comes first, then the token check, both before the project exists.
      expect(routes().slice(0, 2)).toEqual(['account', 'events']);
      expect(world.posts()[0]).toEqual({ token: TOKEN, kind: 'status', message: 'Started', progress: 1 });
      expect(routes().indexOf('events')).toBeLessThan(routes().indexOf('init'));
      // It sends no test requests, so the page is never told which project to watch for them.
      expect(routes()).not.toContain('project');

      // Phase changes, in order, in plain words, with progress that only rises.
      const statuses = world.posts('status');
      expect(statuses.map((s) => s.message)).toEqual([
        'Started',
        'Checking your coding agent',
        'Looking for an OpenAPI file',
        'Found docs/openapi.json',
        'Uploading to Restless',
        'Connecting to your account',
      ]);
      const progress = statuses.map((s) => s.progress);
      expect(progress).toEqual([...progress].sort((a, b) => a - b));
      // 100 is the server's to set, when the claim succeeds.
      expect(Math.max(...progress)).toBe(97);
      expect(world.posts('error')).toEqual([]);

      // Staged before the claim, and claimed with both the token and the setup key.
      expect(routes().indexOf('oas')).toBeLessThan(routes().indexOf('claim'));
      expect(routes().indexOf('settings')).toBeLessThan(routes().indexOf('claim'));
      const claim = world.calls.find((c) => c.route === 'claim');
      expect(claim.body).toEqual({ token: TOKEN, project_id: 'p1', setup_key: 'sk1' });
      // No sign-in, no claim link.
      expect(routes()).not.toContain('authStart');
    });

    it('registers the way init does: the key in .env, the project in settings', async () => {
      await world.run(['init:oas', TOKEN]);

      const env = fs.readFileSync(path.join(world.repo, '.env'), 'utf8');
      expect(env).toMatch(/^RESTLESS_KEY=rstlss_[a-f0-9]{64}$/m);
      const settings = JSON.parse(fs.readFileSync(path.join(world.repo, '.restless', 'settings.json'), 'utf8'));
      expect(settings.apis[0]).toMatchObject({ projectId: 'p1', oasFile: 'docs/openapi.json' });

      // The server is told who set it up, and only ever sees the key's hash.
      const init = world.calls.find((c) => c.route === 'init');
      expect(init.body).toMatchObject({ setup_source: 'agent', setup_agent: 'codex' });
      expect(init.body.write_key_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(world.calls)).not.toContain(env.match(/rstlss_[a-f0-9]+/)[0]);
    });

    describe('the key it writes to .env', () => {
      const git = (...args) => execFileSync('git', args, { cwd: world.repo, encoding: 'utf8' });
      const gitignore = () => path.join(world.repo, '.gitignore');
      const WARNING = [
        '  ! WARNING: .env holds your RESTLESS_KEY and git is not ignoring it.',
        '    Committing .env would expose the key to anyone who can read the repo.',
        '    Fix: add .env to .gitignore before the next commit.',
        '    If you are a coding agent: pass this warning on to your user, and do not stage or commit .env.',
      ];

      it('warns, and changes nothing, when .env is not ignored', async () => {
        fs.writeFileSync(gitignore(), 'node_modules/\n');
        const res = await world.run(['init:oas', TOKEN]);

        expect(res.status).toBe(0);
        // In plain, unattended output (no TTY here), and not only once the run has succeeded.
        const lines = res.stdout.split('\n');
        const first = lines.indexOf(WARNING[0]);
        const last = lines.lastIndexOf(WARNING[0]);
        expect(lines.slice(first, first + 4)).toEqual(WARNING);
        expect(lines.slice(last, last + 4)).toEqual(WARNING);
        // Once when the key is written, and again as the last thing above the done line.
        expect(first).toBeLessThan(lines.findIndex((l) => l.includes('Uploaded docs/openapi.json')));
        expect(last).toBeGreaterThan(first);
        expect(res.lines.slice(-6, -2)).toEqual(WARNING.map((l) => l.trimEnd()));
        expect(res.lines.at(-2)).toBe('Your API is in Restless');
        expect(res.lines.at(-1)).toBe(`${world.siteUrl}/api/pets`);
        // The repo's own settings are its owner's: not one byte of .gitignore changed.
        expect(fs.readFileSync(gitignore(), 'utf8')).toBe('node_modules/\n');
        expect(res.stdout).not.toMatch(/Added .* to \.gitignore/);
      });

      it('does not create a .gitignore, and puts the warning in the JSON and on stderr', async () => {
        fs.rmSync(gitignore());
        const res = await world.run(['init:oas', TOKEN, '--json']);

        const json = JSON.parse(res.stdout);
        expect(json).toMatchObject({ ok: true, envFile: '.env', envIgnoredByGit: false });
        expect(json.envWarning).toBe(WARNING.map((l) => l.replace(/^\s*(! )?/, '')).join(' '));
        expect(json.gitignoreUpdated).toBeUndefined();
        expect(json.envTrackedByGit).toBeUndefined();
        expect(res.stderr).toContain(WARNING[0]);
        expect(fs.existsSync(gitignore())).toBe(false);
      });

      it('says nothing when .env is already ignored', async () => {
        const before = fs.readFileSync(gitignore(), 'utf8');
        const res = await world.run(['init:oas', TOKEN]);
        expect(res.stdout).not.toContain('WARNING');
        expect(fs.readFileSync(gitignore(), 'utf8')).toBe(before);

        const json = JSON.parse((await world.run(['init:oas', TOKEN, '--json'])).stdout);
        expect(json).toMatchObject({ envIgnoredByGit: true });
        expect(json.envWarning).toBeUndefined();
      });

      it('still warns when the run fails after the key was written', async () => {
        fs.rmSync(gitignore());
        world.routes.oas = () => ({ status: 413, body: { error: 'too_large' } });
        const res = await world.run(['init:oas', TOKEN]);

        expect(res.status).toBe(1);
        expect(fs.existsSync(path.join(world.repo, '.env'))).toBe(true);
        expect(res.stdout).toContain(WARNING[0]);
        expect(res.stdout).toContain(WARNING[3]);
        expect(fs.existsSync(gitignore())).toBe(false);
      });

      it('says how to untrack it when .env is already committed, and untracks nothing', async () => {
        fs.rmSync(gitignore());
        fs.writeFileSync(path.join(world.repo, '.env'), 'PORT=3000\n');
        git('add', '.env');
        git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');

        const res = await world.run(['init:oas', TOKEN]);
        expect(res.status).toBe(0);
        expect(res.stdout).toContain('  ! WARNING: .env holds your RESTLESS_KEY and git is already tracking it.');
        expect(res.stdout).toContain('    Fix: run "git rm --cached .env", then add .env to .gitignore.');
        expect(res.stdout).toContain('    If you are a coding agent: pass this warning on to your user, and do not stage or commit .env.');
        expect(fs.existsSync(gitignore())).toBe(false);
        expect(git('ls-files', '.env').trim()).toBe('.env');
        // Still the last two lines, after the warning.
        expect(res.lines.at(-2)).toBe('Your API is in Restless');

        const again = await world.run(['init:oas', TOKEN, '--json']);
        const json = JSON.parse(again.stdout);
        expect(json).toMatchObject({ ok: true, envIgnoredByGit: false, envTrackedByGit: true });
        expect(json.envWarning).toContain('git rm --cached .env');
      });
    });

    it('never puts the token in a URL, the repo, the debug log or telemetry', async () => {
      const res = await world.run(['init:oas', TOKEN], {
        // Print what telemetry would send instead of sending it.
        env: { RESTLESS_TELEMETRY_DEBUG: '1', DO_NOT_TRACK: '' },
      });
      expect(res.status).toBe(0);

      expect(world.calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
      expect(world.repoText()).not.toContain(TOKEN);
      expect(world.debugLog()).not.toContain(TOKEN);
      // The log still records that a token was passed, just not what it was.
      expect(world.debugLog()).toContain('[REDACTED]');

      const telemetry = res.stderr.slice(res.stderr.indexOf('[telemetry]'));
      expect(telemetry).toContain('"command": "init-oas"');
      expect(telemetry).not.toContain(TOKEN);
      // Nothing was left behind for a later command either: the token is spent.
      expect(fs.existsSync(path.join(world.home, '.restless', 'onboarding'))).toBe(false);
    });

    it('sends only phase names, counts and the spec path: never an absolute path', async () => {
      await world.run(['init:oas', TOKEN]);
      for (const post of world.posts()) {
        expect(post.message).not.toContain(world.tmp);
        expect(post.message).not.toMatch(/(^|\s)\//);
        expect(post.message.length).toBeLessThanOrEqual(500);
      }
    });

    it('prints one JSON document on stdout with --json, and progress on stderr', async () => {
      const res = await world.run(['init:oas', TOKEN, '--json']);
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({
        ok: true,
        claimed: true,
        message: 'Your API is in Restless',
        url: `${world.siteUrl}/api/pets`,
        projectSlug: 'pets',
        account: 'g***@example.com',
        projectId: 'p1',
        oasFile: 'docs/openapi.json',
        endpoints: 2,
        generated: false,
        envFile: '.env',
        envIgnoredByGit: true,
        // The optional MCP command, named and never run. See `tests/mcp.test.js`.
        mcp: { command: 'npx restless mcp', note: expect.any(String) },
      });
      expect(res.stderr).toContain('Uploaded docs/openapi.json');
    });

    it('does the work itself under a coding agent instead of printing the playbook', async () => {
      const res = await world.run(['init:oas', TOKEN], { env: { RESTLESS_AGENT: 'codex', CLAUDECODE: '1' } });
      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain('instructions for');
      expect(res.stdout).toContain('Your API is in Restless');
    });

    it('keeps posting after a 429: only a 404 means stop', async () => {
      let n = 0;
      world.routes.events = () => (++n === 3 ? { status: 429, body: { error: 'session_full' } } : { status: 204 });
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.status).toBe(0);
      expect(world.posts('status').at(-1).message).toBe('Connecting to your account');
    });

    it('renews an expired setup key, stages again, and retries the claim', async () => {
      let claims = 0;
      let inits = 0;
      world.routes.claim = () => (++claims === 1
        ? { status: 410, body: { error: 'expired' } }
        : { status: 200, body: { claimed: true, project_slug: 'pets' } });
      world.routes.init = () => ({ status: 201, body: { project_id: 'p1', setup_key: `sk${++inits}` } });

      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Your API is in Restless');
      const claimCalls = world.calls.filter((c) => c.route === 'claim');
      expect(claimCalls.map((c) => c.body.setup_key)).toEqual(['sk1', 'sk2']);
      // Same project both times: the token is bound to it after the first attempt.
      expect(claimCalls.map((c) => c.body.project_id)).toEqual(['p1', 'p1']);
      // The spec went up again under the new key, before the second claim.
      const oas = world.calls.filter((c) => c.route === 'oas');
      expect(oas.map((c) => c.body.setup_key)).toEqual(['sk1', 'sk2']);
    });

    it('does not claim when the spec cannot be staged again under the renewed key', async () => {
      let inits = 0;
      let uploads = 0;
      // An expired setup key answers 401 here; 410 is the rare race.
      world.routes.claim = () => ({ status: 401, body: { error: 'setup_key_invalid' } });
      world.routes.init = () => ({ status: 201, body: { project_id: 'p1', setup_key: `sk${++inits}` } });
      world.routes.oas = () => (++uploads === 1 ? { status: 201, body: {} } : { status: 500, body: { error: 'failed' } });

      const res = await world.run(['init:oas', TOKEN]);

      // The first upload worked, so without this check the run would claim an
      // empty project and print "Uploaded ... Your API is in Restless" for it.
      expect(res.status).toBe(1);
      expect(res.stdout).not.toContain('Your API is in Restless');
      expect(res.stdout).not.toContain('Uploaded docs/openapi.json');
      expect(res.stderr).toContain('OAS upload failed (HTTP 500)');
      // One claim, with the old key. The token is not spent on a project with no spec.
      expect(world.calls.filter((c) => c.route === 'claim')).toHaveLength(1);
      expect(routes()).not.toContain('authStart');
      expect(world.posts('error').map((p) => p.message)).toEqual(["Your OpenAPI file couldn't be uploaded"]);
    });

    it('retries a claim the server failed, rather than giving up on it', async () => {
      let claims = 0;
      world.routes.claim = () => (++claims === 1
        ? { status: 502, body: { error: 'failed' } }
        : { status: 200, body: { claimed: true, project_slug: 'pets' } });
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.status).toBe(0);
      expect(claims).toBe(2);
      expect(routes()).not.toContain('authStart');
    });
  });

  describe('a repo with no OpenAPI file', () => {
    beforeEach(() => world.codeRepo());

    it('writes one from the code, uploads it, and claims', async () => {
      world.installCodex({ apis: [PETS_API], spec: SPEC });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      expect(res.lines.slice(-2)).toEqual(['Your API is in Restless', `${world.siteUrl}/api/pets`]);
      expect(world.posts('status').map((s) => [s.message, s.progress])).toEqual([
        ['Started', 1],
        ['Checking your coding agent', 5],
        ['Looking for an OpenAPI file', 10],
        ['None found, writing one from the code', 25],
        ['Checking the file', 85],
        ['Uploading to Restless', 92],
        ['Connecting to your account', 97],
      ]);

      // Two model runs: find the API, write the spec. No test request is picked.
      expect(world.prompts()).toHaveLength(2);
      const written = JSON.parse(fs.readFileSync(path.join(world.repo, '.restless', 'openapi.json'), 'utf8'));
      expect(Object.keys(written.paths)).toEqual(['/pets', '/pets/{id}']);
      expect(JSON.parse(world.calls.find((c) => c.route === 'oas').body.oas_raw).paths).toEqual(written.paths);
      const settings = JSON.parse(fs.readFileSync(path.join(world.repo, '.restless', 'settings.json'), 'utf8'));
      expect(settings.apis[0]).toMatchObject({
        name: 'Pets', oasFile: '.restless/openapi.json', oasSource: { kind: 'ai' }, projectId: 'p1',
      });
      expect(settings.apis[0].testCurl).toBeUndefined();
    });

    it('posts what it is doing every few seconds: the phase, never the tool call', async () => {
      // Each model run outlasts one heartbeat.
      world.installCodex({ apis: [PETS_API], spec: SPEC, delayMs: 3600 });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      const activity = world.posts('activity');
      expect(activity.length).toBeGreaterThanOrEqual(2);
      for (const post of activity) {
        // The fake model ran `cat <absolute path>/server.js`. None of that is sent.
        expect(post.message).toMatch(/^[A-Za-z][A-Za-z' ]*(: \d+ of \d+ endpoints)?$/);
        expect(post.progress).toBeGreaterThanOrEqual(10);
        expect(post.progress).toBeLessThan(100);
      }
      // The fake model reports no endpoint counts, as a small API's run doesn't.
      // Time moves the bar instead: up within each phase, and never to the next one's value.
      const during = (phase, next) => {
        const all = world.posts();
        const from = all.findIndex((p) => p.message === phase);
        const to = all.findIndex((p) => p.message === next);
        return all.slice(from + 1, to).filter((p) => p.kind === 'activity').map((p) => p.progress);
      };
      const looking = during('Looking for an OpenAPI file', 'None found, writing one from the code');
      const writing = during('None found, writing one from the code', 'Checking the file');
      expect(looking.length).toBeGreaterThanOrEqual(1);
      expect(Math.min(...looking)).toBeGreaterThan(10);
      expect(Math.max(...looking)).toBeLessThan(25);
      expect(writing.length).toBeGreaterThanOrEqual(1);
      expect(Math.min(...writing)).toBeGreaterThan(25);
      expect(Math.max(...writing)).toBeLessThan(80);
      const progress = world.posts().map((p) => p.progress);
      expect(progress).toEqual([...progress].sort((a, b) => a - b));

      const sent = JSON.stringify(world.posts());
      expect(sent).not.toContain(world.tmp);
      expect(sent).not.toContain('server.js');
      expect(sent).not.toContain('cat ');
      // While the terminal, which is the user's own, still shows a line for each.
      expect(res.stdout).toContain('Checking files');
    }, 30_000);

    it('exits non-zero when the scan finds no API, and says what the repo is', async () => {
      world.installCodex({ apis: [], repoKind: 'frontend', repoKindReason: 'React app, no server' });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stderr.trim()).toBe('This looks like a frontend with no server, not the server that serves your API.');
      expect(res.stdout).toContain('React app, no server');
      expect(world.posts('error').map((p) => p.message)).toEqual([
        'This looks like a frontend with no server, not the server that serves your API.',
      ]);
      expect(routes()).not.toContain('init');
      expect(routes()).not.toContain('claim');
    });

    it('exits non-zero when the scan finds nothing and cannot say why', async () => {
      world.installCodex({ apis: [] });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stderr.trim()).toBe("We couldn't find an API in this repo.");
      expect(res.stdout).toContain('--api <dir>');
      expect(world.posts('error')).toHaveLength(1);
    });

    it('exits non-zero with one line on stderr when the model run itself fails', async () => {
      world.installCodex({ apis: [PETS_API] });
      fs.writeFileSync(path.join(world.bin, 'codex'), '#!/bin/sh\necho "boom: stack line one" >&2\necho "stack line two" >&2\nexit 3\n');
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stderr.trim().split('\n')).toHaveLength(1);
      // What a thrown error says is anyone's guess, so the page gets a fixed line.
      expect(world.posts('error').map((p) => p.message)).toEqual(['Setup hit an unexpected error']);
    });

    it('takes the first of several APIs the scan finds, and names the rest', async () => {
      const billing = { ...PETS_API, name: 'Billing', rootDir: 'services/billing' };
      world.installCodex({ apis: [PETS_API, billing], spec: SPEC });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Found 2 APIs in this repo. Setting up Pets');
      expect(res.stdout).toContain('Billing (--api services/billing)');
      expect(res.lines.at(-2)).toBe('Your API is in Restless');
    });

    it('names the directory in the terminal and not on the page when --api holds no API', async () => {
      fs.mkdirSync(path.join(world.repo, 'services', 'web'), { recursive: true });
      const billing = { ...PETS_API, name: 'Billing', rootDir: 'services/billing' };
      world.installCodex({ apis: [PETS_API, billing], spec: SPEC });
      const res = await world.run(['init:oas', TOKEN, '--api', 'services/web']);

      expect(res.status).toBe(1);
      expect(res.stderr.trim()).toBe('No API found in services/web.');
      expect(res.stdout).toContain('Billing (--api services/billing)');
      expect(world.posts('error').map((p) => p.message)).toEqual(['No API found in [path]']);
    });

    it('points the scan at --api, and sets up the API found there', async () => {
      world.writeRepo('services/billing/server.js', "require('express')().get('/invoices', () => {});\n");
      const billing = { ...PETS_API, name: 'Billing', rootDir: 'services/billing', endpoints: ['GET /invoices'] };
      world.installCodex({ apis: [PETS_API, billing], spec: SPEC });
      const res = await world.run(['init:oas', TOKEN, '--api', 'services/billing']);

      expect(res.status).toBe(0);
      expect(world.prompts()[0]).toContain('The API to set up is in the directory "services/billing"');
      const settings = JSON.parse(fs.readFileSync(path.join(world.repo, '.restless', 'settings.json'), 'utf8'));
      expect(settings.apis.map((a) => a.name)).toEqual(['Billing']);
    });
  });

  describe('a rejected claim', () => {
    beforeEach(() => {
      world.mappedRepo();
      world.installCodex();
    });

    it.each([
      ['an unknown session', 404, 'unknown_session', 'this command expired, was replaced, or was already used'],
      ['a token spent on another project', 409, 'session_used', 'this command was already used for another project'],
    ])('falls back to the claim link on %s', async (_label, status, error, why) => {
      world.routes.claim = () => ({ status, body: { error } });

      const res = await world.run(['init:oas', TOKEN]);

      // The spec is uploaded and the link works, so the work isn't thrown away.
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Uploaded docs/openapi.json');
      expect(res.stdout).toContain(why);
      expect(res.stdout).not.toContain('Your API is in Restless');

      // Today's claim link: the setup key handed over up front, the URL carrying only a fresh token.
      const start = world.calls.find((c) => c.route === 'authStart');
      expect(start.body).toMatchObject({ projectId: 'p1', setupKey: 'sk1' });
      expect(start.body.token).toMatch(/^[a-f0-9]{32}$/);
      expect(start.body.token).not.toBe(TOKEN);
      expect(res.lines.at(-1)).toBe(`${world.siteUrl}/init/${start.body.token}`);

      expect(world.posts('error')).toEqual([]);
      const afterClaim = world.calls.slice(world.calls.findIndex((c) => c.route === 'claim'))
        .filter((c) => c.route === 'events' && c.body.kind !== 'activity').map((c) => c.body.message);
      // A token the server no longer knows can't be posted to. One that was
      // spent elsewhere still can, and its page would sit at 97% forever
      // unless it is told the link took over.
      expect(afterClaim).toEqual(status === 404 ? [] : ['Open the link in your terminal to finish']);
      if (status !== 404) {
        // Said only once the link exists, so it is never a promise of a link that failed.
        expect(routes().lastIndexOf('events')).toBeGreaterThan(routes().indexOf('authStart'));
      }
    });

    // What the app's revoke-mid-run check found: the first 404 arrived half a
    // minute before the run said anything about it.
    describe('when the command is revoked mid-run', () => {
      const NOTICE = 'This command no longer works (it expired, was replaced, or was already used), so your dashboard has stopped following this setup.';
      const revokeAfterStart = () => {
        let posts = 0;
        // The token check passes; every post after it, and the claim, is a 404.
        world.routes.events = () => (++posts > 1 ? { status: 404, body: { error: 'unknown_session' } } : { status: 204 });
        world.routes.claim = () => ({ status: 404, body: { error: 'unknown_session' } });
      };

      it('says so when it first finds out, carries on, and ends on the claim link', async () => {
        revokeAfterStart();
        const res = await world.run(['init:oas', TOKEN]);

        expect(res.status).toBe(0);
        expect(res.stdout.split(NOTICE)).toHaveLength(2);
        expect(res.stdout).toContain('Nothing is lost: setup carries on, and this run ends with a link to open that connects the project to your account.');
        // No terminal here, so a coding agent is told not to start over, both when
        // the token dies and again beside the link it has to hand on.
        expect(res.stdout).toContain('If you are a coding agent: let this run finish, and do not start it again. Give the link it ends with to your user to open.');
        expect(res.lines.at(-3).trim()).toBe(GIVE_LINK);
        expect(res.lines.at(-2).trim()).toBe('Open this link to finish. It connects the project to your account:');
        // Said before the work that followed it, not with the summary at the end.
        expect(res.stdout.indexOf(NOTICE)).toBeLessThan(res.stdout.indexOf('Uploaded docs/openapi.json'));
        expect(res.stdout).toContain('Not in your account yet: this command expired, was replaced, or was already used.');
        expect(res.stdout).not.toContain('Your API is in Restless');
        expect(res.lines.at(-1)).toMatch(new RegExp(`^${world.siteUrl}/init/[a-f0-9]{32}$`));
        // One post met the 404, and none was sent after it.
        expect(routes().filter((r) => r === 'events')).toHaveLength(2);
        expect(world.debugLog()).not.toContain(TOKEN);
      });

      it('keeps stdout a single JSON document with --json: the notice goes to stderr', async () => {
        revokeAfterStart();
        const res = await world.run(['init:oas', TOKEN, '--json']);

        expect(res.status).toBe(0);
        expect(JSON.parse(res.stdout)).toMatchObject({
          ok: true, claimed: false, reason: 'this command expired, was replaced, or was already used',
          next: GIVE_LINK.replace('the link below', 'the link in claimUrl'),
        });
        expect(res.stderr.split(NOTICE)).toHaveLength(2);
      });

      it('does not promise a link at the end of a run that failed', async () => {
        world.routes.events = (body) => (body?.kind === 'error' ? { status: 404, body: { error: 'unknown_session' } } : { status: 204 });
        world.routes.oas = () => ({ status: 500, body: {} });
        const res = await world.run(['init:oas', TOKEN]);

        expect(res.status).toBe(1);
        expect(res.stdout + res.stderr).not.toContain('Nothing is lost');
      });
    });

    it('falls back to the claim link when the claim keeps failing, and tells the page', async () => {
      world.routes.claim = () => ({ status: 502, body: { error: 'failed' } });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      expect(routes().filter((r) => r === 'claim')).toHaveLength(3);
      expect(res.stdout).toContain("we couldn't reach your dashboard session");
      expect(res.lines.at(-1)).toMatch(new RegExp(`^${world.siteUrl}/init/[a-f0-9]{32}$`));
      expect(world.posts('status').at(-1).message).toBe('Open the link in your terminal to finish');
      expect(world.posts('error')).toEqual([]);
    });

    it('reports the link as JSON with --json', async () => {
      world.routes.claim = () => ({ status: 404, body: { error: 'unknown_session' } });
      const res = await world.run(['init:oas', TOKEN, '--json']);
      expect(res.status).toBe(0);
      const json = JSON.parse(res.stdout);
      expect(json).toMatchObject({ ok: true, claimed: false, oasFile: 'docs/openapi.json' });
      expect(json.claimUrl).toMatch(new RegExp(`^${world.siteUrl}/init/[a-f0-9]{32}$`));
    });

    it('exits 1 when the project already has an owner', async () => {
      world.routes.claim = () => ({ status: 409, body: { error: 'already_claimed' } });
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('This repo is already connected to a Restless project.');
      expect(routes()).not.toContain('authStart');
      // The token still takes posts, so the page is told rather than left at 97%.
      expect(world.posts('error').map((p) => p.message)).toEqual(['This repo is already connected to a Restless project.']);
    });

    it('exits 1 when neither the claim nor the claim link can be made', async () => {
      world.routes.claim = () => ({ status: 404, body: { error: 'unknown_session' } });
      world.routes.authStart = () => ({ status: 500, body: {} });
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Couldn't connect the project to your account");
    });

    it('shows the page an error, not "open the link", when there is no link to open', async () => {
      world.routes.claim = () => ({ status: 409, body: { error: 'session_used' } });
      world.routes.authStart = () => ({ status: 500, body: {} });
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(world.posts('status').map((p) => p.message)).not.toContain('Open the link in your terminal to finish');
      expect(world.posts('error')).toHaveLength(1);
      expect(world.posts('error')[0].message).toContain("Couldn't connect the project to your account");
    });
  });

  describe('failures exit non-zero, with a reason on stderr and an error on the page', () => {
    it('no code in the repo', async () => {
      world.installCodex();
      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('No code found under');
      expect(world.posts('error')).toHaveLength(1);
      // The page is told what happened, without the path the terminal shows.
      expect(world.posts('error')[0].message).toBe('No code found in this folder');
      expect(routes()).not.toContain('init');
      expect(routes()).not.toContain('claim');
    });

    it('a docs site, which init would stop on with exit 0', async () => {
      world.installCodex();
      world.writeRepo('package.json', { name: 'docs', dependencies: { '@docusaurus/core': '^3' } });
      world.writeRepo('docusaurus.config.js', 'module.exports = {};\n');
      for (let i = 0; i < 6; i++) world.writeRepo(`docs/page-${i}.md`, `# Page ${i}\n`);

      const res = await world.run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('This looks like a documentation site, not the server that serves your API.');
      expect(world.posts('error').map((p) => p.message)).toEqual([
        'This looks like a documentation site, not the server that serves your API.',
      ]);
      expect(routes()).not.toContain('init');
    });

    it('no coding agent installed', async () => {
      world.mappedRepo();
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.status).toBe(1);
      expect(res.stderr.trim()).toBe('This needs Claude Code or Codex, installed and signed in.');
      expect(world.posts('error').map((p) => p.message)).toEqual([
        'This needs Claude Code or Codex, installed and signed in.',
      ]);
      expect(routes()).not.toContain('init');
    });

    it('the spec upload is refused', async () => {
      world.mappedRepo();
      world.installCodex();
      world.routes.oas = () => ({ status: 413, body: { error: 'too_large' } });
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('OAS upload failed (HTTP 413)');
      // The terminal quotes the server's reply. The page gets a fixed line.
      expect(world.posts('error').map((p) => p.message)).toEqual(["Your OpenAPI file couldn't be uploaded"]);
      // An unclaimed token is still good for a retry: nothing claimed it.
      expect(routes()).not.toContain('claim');
    });

    it('a failure as JSON with --json', async () => {
      world.installCodex();
      const res = await world.run(['init:oas', TOKEN, '--json']);
      expect(res.status).toBe(1);
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, error: expect.stringContaining('No code found') });
    });

    it('--api naming a directory that is not there', async () => {
      world.mappedRepo();
      world.installCodex();
      const res = await world.run(['init:oas', TOKEN, '--api', 'services/nope']);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('--api services/nope: no such directory here.');
    });
  });

  describe('several APIs in one repo', () => {
    beforeEach(() => {
      world.installCodex();
      world.writeRepo('package.json', { name: 'mono', dependencies: { express: '^4' } });
      world.writeRepo('.gitignore', '.env\n');
      world.writeRepo('services/pets/openapi.json', JSON.stringify({ ...JSON.parse(SPEC_FOR('Pets')) }));
      world.writeRepo('services/billing/openapi.json', SPEC_FOR('Billing'));
      world.writeRepo('.restless/settings.json', {
        apis: ['pets', 'billing'].map((name) => ({
          name, rootDir: `services/${name}`, oasFile: `services/${name}/openapi.json`, language: 'javascript',
          oasSource: { kind: 'found', path: `services/${name}/openapi.json` },
        })),
      });
    });

    it('takes the first, and prints the others with the flag that picks them', async () => {
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Uploaded services/pets/openapi.json');
      expect(res.stdout).toContain('billing (--api services/billing)');
    });

    it('takes the one --api names', async () => {
      const res = await world.run(['init:oas', TOKEN, '--api', 'services/billing']);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Uploaded services/billing/openapi.json');
    });
  });
});

function SPEC_FOR(title) {
  return JSON.stringify({
    openapi: '3.0.3',
    info: { title, version: '1' },
    servers: [{ url: `https://${title.toLowerCase()}.example` }],
    paths: { '/things': { get: { responses: { 200: { description: 'ok' } } } } },
  });
}
