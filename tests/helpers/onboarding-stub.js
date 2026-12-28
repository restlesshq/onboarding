import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * A throwaway world for running the real bin against the onboarding contract:
 * a temp HOME, a temp git repo, and a local http server standing in for the
 * dashboard (`RESTLESS_SITE_URL`).
 *
 * The stub answers the routes the app serves. Each is a function of the parsed
 * body, held on `stub.routes`, so a test replaces just the answer it is about.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
export const CLI = path.join(here, '..', '..', 'bin', 'restless.js');

export const TOKEN = '0123456789abcdef0123456789abcdef';

export const SPEC = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'Pets', version: '1' },
  servers: [{ url: 'https://api.pets.example' }],
  paths: {
    '/pets': { get: { responses: { 200: { description: 'ok' } } } },
    '/pets/{id}': { get: { responses: { 200: { description: 'ok' } } } },
  },
});

/** What the scan reports for `codeRepo()`. */
export const PETS_API = {
  name: 'Pets', rootDir: '.', language: 'javascript', framework: 'express',
  existingOasFile: null, endpoints: ['GET /pets', 'GET /pets/:id'], internalEndpoints: [],
};

const SITE_NOTICE_RE = /^Note: RESTLESS_SITE_URL is set, [^\n]*\n/m;
/** What the stub answers for the minting account's label. */
export const ACCOUNT = 'g***@example.com';
export const plain = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

// `codex exec --json -C <cwd> -`: the prompt on stdin, protocol events on stdout.
const FAKE_CODEX = String.raw`
const fs = require('fs');
const path = require('path');
const plan = JSON.parse(fs.readFileSync(path.join(__dirname, 'codex-plan.json'), 'utf8'));
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(path.join(__dirname, 'codex-prompts.jsonl'), JSON.stringify(prompt) + '\n');
const emit = (item) => console.log(JSON.stringify({ type: 'item.completed', item }));
console.log(JSON.stringify({ type: 'thread.started' }));
// What a real run streams while it works: tool calls naming files and commands.
emit({ id: 'c1', type: 'command_execution', command: 'cat ' + path.join(process.cwd(), 'server.js') });
const target = /Write the file to EXACTLY this absolute path: (\S+?)\*\*/.exec(prompt);
if (target && plan.spec) {
  fs.mkdirSync(path.dirname(target[1]), { recursive: true });
  fs.writeFileSync(target[1], plan.spec);
  emit({ id: 'f1', type: 'file_change', changes: [{ path: target[1], kind: 'add' }] });
  emit({ id: 'm1', type: 'agent_message', text: 'Wrote the spec.' });
} else if (prompt.includes('PRODUCTION base URL') && plan.baseUrlReply) {
  // The model's answer to "where does this API live": see prompts/find-base-url.md.
  emit({ id: 'm1', type: 'agent_message', text: plan.baseUrlReply });
} else if (prompt.includes('"repoKind"')) {
  emit({ id: 'm1', type: 'agent_message', text: JSON.stringify({
    repoKind: plan.repoKind || (plan.apis && plan.apis.length ? 'api' : 'unknown'),
    repoKindReason: plan.repoKindReason || '',
    apis: plan.apis || [],
  }) });
} else {
  emit({ id: 'm1', type: 'agent_message', text: 'Done.' });
}
// Outlast a heartbeat when a test wants to see what is posted mid-run.
setTimeout(() => console.log(JSON.stringify({ type: 'turn.completed' })), plan.delayMs || 0);
`;

export async function createWorld() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-onboarding-')));
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  const bin = path.join(tmp, 'bin');
  for (const dir of [home, repo, bin]) fs.mkdirSync(dir);
  execFileSync('git', ['init', '-q'], { cwd: repo });

  const calls = [];
  // Every CLI this world started, so `close` can end one a timed-out test left running.
  const children = new Set();
  const routes = {
    // 204: the token is live and the post was taken.
    events: () => ({ status: 204 }),
    // The masked label of the account that minted the token. Asked first.
    account: () => ({ status: 200, body: { account: ACCOUNT } }),
    // 204: the token now names this project, or already did.
    project: () => ({ status: 204 }),
    claim: () => ({ status: 200, body: { claimed: true, project_slug: 'pets' } }),
    init: () => ({ status: 201, body: { project_id: 'p1', setup_key: 'sk1' } }),
    oas: () => ({ status: 201, body: {} }),
    settings: () => ({ status: 200, body: {} }),
    authStart: () => ({ status: 200, body: {} }),
    logsPoll: () => ({ status: 200, body: { logs: [{ id: 'log1' }] } }),
    // Anything outside `/api/`: the stub doubles as the user's own server for
    // `verify`, answering with the header the SDK sets on a captured request.
    app: () => ({ status: 200, headers: { 'x-restless-id': 'req_1' }, body: {} }),
  };
  const routeFor = (url) => {
    if (url === '/api/onboarding/session/events') return 'events';
    if (url === '/api/onboarding/session/claim') return 'claim';
    if (url === '/api/onboarding/session/account') return 'account';
    if (url === '/api/onboarding/session/project') return 'project';
    if (url === '/api/projects/init') return 'init';
    if (/^\/api\/projects\/[^/]+\/oas$/.test(url)) return 'oas';
    if (/^\/api\/projects\/[^/]+\/settings$/.test(url)) return 'settings';
    if (url === '/api/auth/start') return 'authStart';
    if (url === '/api/logs/poll') return 'logsPoll';
    if (!url.startsWith('/api/')) return 'app';
    return null;
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch {}
      const route = routeFor(req.url);
      const call = { route, method: req.method, url: req.url, body };
      calls.push(call);
      const answer = route ? routes[route](body, call) : { status: 404, body: { error: 'not_found' } };
      res.statusCode = answer.status;
      for (const [name, value] of Object.entries(answer.headers || {})) res.setHeader(name, value);
      if (answer.status === 204) return res.end();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const siteUrl = `http://127.0.0.1:${server.address().port}`;

  const world = {
    tmp, home, repo, bin, siteUrl, calls, routes,
    debugDir: path.join(tmp, 'debug'),

    writeRepo(rel, content) {
      const file = path.join(repo, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    },

    /** A repo with an API in it and no OpenAPI file: the model has to find it and write one. */
    codeRepo() {
      world.writeRepo('package.json', { name: 'pets', dependencies: { express: '^4' } });
      world.writeRepo('.gitignore', '.env\n');
      world.writeRepo('server.js', [
        "const app = require('express')();",
        "app.get('/pets', (req, res) => res.json([]));",
        "app.get('/pets/:id', (req, res) => res.json({}));",
        'app.listen(3000);',
        '',
      ].join('\n'));
    },

    /** A repo whose API a previous run already mapped, so no model is needed to find the spec. */
    mappedRepo() {
      world.writeRepo('package.json', { name: 'pets', dependencies: { express: '^4' } });
      world.writeRepo('.gitignore', '.env\n');
      world.writeRepo('docs/openapi.json', SPEC);
      world.writeRepo('.restless/settings.json', {
        apis: [{
          name: 'Pets', rootDir: '.', oasFile: 'docs/openapi.json', language: 'javascript',
          oasSource: { kind: 'found', path: 'docs/openapi.json' },
        }],
      });
    },

    /**
     * Put a `codex` on PATH.
     *
     * With no plan it is only ever looked for: the agent check finds it, and a
     * repo that is already mapped needs no model. With a plan it stands in for
     * the model: `apis` is its answer to the scan, `spec` is the file it writes
     * when asked for one, `baseUrlReply` is what it says when asked for the
     * production address, and every prompt it is handed is kept for the test.
     */
    installCodex(plan = null) {
      const file = path.join(bin, 'codex');
      fs.writeFileSync(path.join(bin, 'codex-plan.json'), JSON.stringify(plan || {}));
      // The node running the tests, by absolute path: PATH here is a bare one.
      fs.writeFileSync(file, `#!${process.execPath}\n${FAKE_CODEX}`);
      fs.chmodSync(file, 0o755);
    },

    /** The prompts the fake codex was handed, in order. */
    prompts() {
      const file = path.join(bin, 'codex-prompts.jsonl');
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },

    posts(kind) {
      return calls.filter((c) => c.route === 'events' && (!kind || c.body?.kind === kind)).map((c) => c.body);
    },

    /** The one debug log a run wrote, as text. */
    debugLog() {
      const files = fs.readdirSync(world.debugDir).filter((f) => f.endsWith('.json'));
      return files.map((f) => fs.readFileSync(path.join(world.debugDir, f), 'utf8')).join('\n');
    },

    /** Every file in the repo (outside `.git`), as one string. */
    repoText() {
      const out = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === '.git') continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else out.push(`${full}\n${fs.readFileSync(full, 'utf8')}`);
        }
      };
      walk(repo);
      return out.join('\n');
    },

    // Async spawn: spawnSync would block the stub server this process is running.
    run(args, options) {
      return world.start(args, options).done;
    },

    /** `run`, with the child handed back too, for a test that stops the run midway. */
    start(args, { env = {}, cwd = repo } = {}) {
      let child;
      const done = new Promise((resolve) => {
        child = spawn(process.execPath, [CLI, ...args], {
          cwd,
          env: {
            // A known PATH, so whether `claude` or `codex` is installed on the
            // machine running the tests never decides a result.
            PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
            HOME: home,
            RESTLESS_CONFIG_DIR: path.join(home, '.restless'),
            RESTLESS_DEBUG_DIR: world.debugDir,
            RESTLESS_SITE_URL: siteUrl,
            RESTLESS_NONINTERACTIVE: '1',
            RESTLESS_AGENT: 'codex',
            OPENAI_API_KEY: 'test',
            DO_NOT_TRACK: '1',
            // No version check against npm from a test run. `self-update.test.js` turns it back on, against its own registry.
            RESTLESS_SKIP_UPDATE_CHECK: '1',
            CI: '',
            ...env,
          },
        });
        children.add(child);
        // Nothing is ever typed at it. Left open, a program the CLI starts
        // that reads stdin would wait on this pipe for good.
        child.stdin.end();
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', () => children.delete(child));
        child.on('close', (status) => resolve({
          status,
          stdout: plain(stdout),
          // Every run here points RESTLESS_SITE_URL at the stub, and the CLI
          // says so on stderr as it starts. That one line is kept apart, so
          // `stderr` is what the command itself had to say.
          stderr: plain(stderr).replace(SITE_NOTICE_RE, ''),
          siteNotice: (plain(stderr).match(SITE_NOTICE_RE) || [''])[0].trim(),
          lines: plain(stdout).split('\n').filter((l) => l.trim()),
        }));
      });
      return { child, done };
    },

    async close() {
      // A test that timed out leaves its CLI running, holding a connection
      // open and still writing into the temp dir about to be removed.
      for (const child of children) child.kill('SIGKILL');
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
  return world;
}
