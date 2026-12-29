import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import * as selfUpdate from '../lib/self-update.js';
import { currentVersion, installKind, isNewer, latestVersion, noteNewerVersion, SKIP_ENV } from '../lib/self-update.js';
import { CLI, createWorld, TOKEN } from './helpers/onboarding-stub.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const CURRENT = JSON.parse(fs.readFileSync(path.join(path.dirname(CLI), '..', 'package.json'), 'utf8')).version;
const NEWER = '99.1.0';

describe('comparing versions', () => {
  it('knows newer from older, by number and not by spelling', () => {
    expect(isNewer('0.13.0', '0.12.0')).toBe(true);
    expect(isNewer('0.12.1', '0.12.0')).toBe(true);
    expect(isNewer('1.0.0', '0.99.99')).toBe(true);
    expect(isNewer('0.10.0', '0.9.0')).toBe(true);
    expect(isNewer('0.12.0', '0.12.0')).toBe(false);
    expect(isNewer('0.11.9', '0.12.0')).toBe(false);
  });

  it('puts a release after its own pre-release, and takes nothing that is not a version', () => {
    expect(isNewer('1.0.0', '1.0.0-beta.2')).toBe(true);
    expect(isNewer('1.0.0-beta.2', '1.0.0')).toBe(false);
    expect(isNewer('1.0.0-beta.3', '1.0.0-beta.2')).toBe(false);
    for (const bad of ['latest', '', null, undefined, '1.2', '1.2.3; rm -rf ~', '../1.2.3']) {
      expect(isNewer(bad, '0.0.1')).toBe(false);
      expect(isNewer('9.9.9', bad)).toBe(false);
    }
  });

  it('reads this copy\'s own version', () => {
    expect(currentVersion()).toBe(CURRENT);
    expect(currentVersion('/nowhere/at/all')).toBeNull();
  });
});

describe('where this copy came from', () => {
  let tmp;
  beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-kind-'))); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const hash = (spec) => crypto.createHash('sha512').update(spec).digest('hex').slice(0, 16);
  const npxCopy = (folder, asked) => {
    const root = path.join(tmp, '.npm', '_npx', folder, 'node_modules', 'restless');
    fs.mkdirSync(root, { recursive: true });
    if (asked) fs.writeFileSync(path.join(tmp, '.npm', '_npx', folder, 'package.json'), JSON.stringify({ _npx: { packages: asked } }));
    return root;
  };
  const kind = (pkgRoot) => installKind({ pkgRoot, env: {}, linked: false });

  it('is npx when npm cached it for a bare `restless` or `restless@latest`', () => {
    expect(kind(npxCopy('aaaa', ['restless']))).toBe('npx');
    expect(kind(npxCopy('bbbb', ['restless@latest']))).toBe('npx');
    // Older npm records nothing, and names the folder after a hash of what was asked for.
    expect(kind(npxCopy(hash('restless')))).toBe('npx');
    expect(kind(npxCopy(hash('restless@latest')))).toBe('npx');
  });

  it('is pinned when someone asked npx for a particular version, tag or set of packages', () => {
    expect(kind(npxCopy('cccc', ['restless@0.11.0']))).toBe('pinned');
    expect(kind(npxCopy('dddd', ['restless@next']))).toBe('pinned');
    expect(kind(npxCopy('eeee', ['restless', 'typescript']))).toBe('pinned');
    expect(kind(npxCopy(hash('restless@0.11.0')))).toBe('pinned');
  });

  it('is installed in a project or a global prefix, and linked for a checkout', () => {
    expect(kind(path.join(tmp, 'app', 'node_modules', 'restless'))).toBe('installed');
    expect(kind(path.join(tmp, 'lib', 'node_modules', 'restless'))).toBe('installed');
    // A project that happens to sit in a folder called _npx is still a project.
    expect(kind(path.join(tmp, '_npx', 'restless'))).toBe('installed');
    expect(installKind({ pkgRoot: npxCopy('ffff', ['restless']), env: {}, linked: true })).toBe('linked');
  });

  it('really is a linked checkout here, which is why no test run checks npm', () => {
    expect(installKind({ env: {} })).toBe('linked');
  });
});

describe('asking the registry', () => {
  const answering = (body, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('asks for this package\'s dist-tags, and nothing about the user', async () => {
    const fetchImpl = answering({ latest: NEWER, next: '100.0.0-rc.1' });
    expect(await latestVersion({ env: {}, fetchImpl })).toBe(NEWER);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://registry.npmjs.org/-/package/restless/dist-tags');
    expect(init.method).toBeUndefined();
    expect(init.body).toBeUndefined();
    expect(Object.keys(init.headers)).toEqual(['accept']);
  });

  it('uses the registry npm is configured for', async () => {
    const fetchImpl = answering({ latest: NEWER });
    await latestVersion({ env: { npm_config_registry: 'https://npm.example.test/' }, fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://npm.example.test/-/package/restless/dist-tags');
  });

  it('gives up after its time limit, whatever the network is doing', async () => {
    const started = Date.now();
    expect(await latestVersion({ env: {}, fetchImpl: () => new Promise(() => {}), timeoutMs: 60 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('has no answer when offline, refused, or handed something that is not a version', async () => {
    expect(await latestVersion({ env: {}, fetchImpl: async () => { throw new Error('ENOTFOUND'); } })).toBeNull();
    expect(await latestVersion({ env: {}, fetchImpl: answering({ error: 'nope' }, 503) })).toBeNull();
    expect(await latestVersion({ env: {}, fetchImpl: async () => new Response('<html>', { status: 200 }) })).toBeNull();
    for (const latest of [undefined, 42, 'latest', '1.2.3 --registry=https://evil.example', '1.2.3\n', '']) {
      expect(await latestVersion({ env: {}, fetchImpl: answering({ latest }) })).toBeNull();
    }
  });
});

describe('noteNewerVersion', () => {
  const registry = (latest) => vi.fn(async () => new Response(JSON.stringify({ latest }), { status: 200 }));
  const setup = ({ latest = NEWER, env = {}, argv = ['node', 'restless', 'init:oas', TOKEN] } = {}) => {
    const lines = [];
    const fetchImpl = registry(latest);
    const run = () => noteNewerVersion({ argv, env: { RESTLESS_INSTALL_KIND: 'npx', ...env }, write: (line) => lines.push(line), fetchImpl });
    return { run, lines, fetchImpl };
  };

  it('says a newer version exists in one line with no arguments in it, and returns', async () => {
    const t = setup();
    await expect(t.run()).resolves.toBeUndefined();
    expect(t.lines).toEqual([`restless ${NEWER} is available (this is ${CURRENT}).`]);
    expect(t.lines.join('\n')).not.toContain(TOKEN);
    expect(t.fetchImpl).toHaveBeenCalledTimes(1);
  });

  // The decision: the CLI never downloads or starts another copy of itself.
  // npm picks the newest version for a plain `npx restless`; this is a note.
  it('has nothing in it that could start another copy', () => {
    const source = fs.readFileSync(path.join(path.dirname(CLI), '..', 'lib', 'self-update.js'), 'utf8');
    expect(source).not.toMatch(/child_process|spawn|execFile|execSync|npm_execpath|npx-cli|npm-cli/);
    expect(Object.keys(selfUpdate).sort()).toEqual(['SKIP_ENV', 'currentVersion', 'installKind', 'isNewer', 'latestVersion', 'noteNewerVersion']);
  });

  it('says the same whatever registry npm is set to, and does nothing else with the answer', async () => {
    for (const registryUrl of ['https://npm.example.test/', 'http://127.0.0.1:4873/', 'https://registry.npmjs.org/']) {
      const t = setup({ env: { npm_config_registry: registryUrl } });
      await t.run();
      expect(t.lines).toEqual([`restless ${NEWER} is available (this is ${CURRENT}).`]);
    }
  });

  it('says nothing when this already is the latest, or is ahead of it', async () => {
    for (const latest of [CURRENT, '0.0.1']) {
      const t = setup({ latest });
      await t.run();
      expect(t.fetchImpl).toHaveBeenCalledTimes(1);
      expect(t.lines).toEqual([]);
    }
  });

  it('does nothing at all when opted out', async () => {
    const t = setup({ env: { [SKIP_ENV]: '1' } });
    await t.run();
    expect(t.fetchImpl).not.toHaveBeenCalled();
    expect(t.lines).toEqual([]);
  });

  it('leaves a pinned or linked copy alone without asking, and tells an installed one how to get it', async () => {
    for (const kind of ['pinned', 'linked']) {
      const t = setup({ env: { RESTLESS_INSTALL_KIND: kind } });
      await t.run();
      expect(t.fetchImpl).not.toHaveBeenCalled();
      expect(t.lines).toEqual([]);
    }
    const installed = setup({ env: { RESTLESS_INSTALL_KIND: 'installed' } });
    await installed.run();
    expect(installed.lines).toEqual([`restless ${NEWER} is available (this is ${CURRENT}). Update your installed copy to get it.`]);
  });

  it('skips the commands that answer at once', async () => {
    for (const words of [[], ['help'], ['--help'], ['-h'], ['version'], ['--version'], ['-v'], ['init:oas', '--help']]) {
      const t = setup({ argv: ['node', 'restless', ...words] });
      await t.run();
      expect(t.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('never throws into the command, whatever breaks', async () => {
    await expect(noteNewerVersion({
      argv: ['node', 'restless', 'key'], env: { RESTLESS_INSTALL_KIND: 'npx' }, write: () => { throw new Error('EPIPE'); }, fetchImpl: registry(NEWER),
    })).resolves.toBeUndefined();
    await expect(noteNewerVersion({
      argv: ['node', 'restless', 'key'], env: { RESTLESS_INSTALL_KIND: 'npx' }, write: () => {}, fetchImpl: () => { throw new Error('boom'); },
    })).resolves.toBeUndefined();
  });
});

// ── The real CLI, a stub registry, and an `npx` that must never be started ──

// Stands where `npx` and npm's own CLI would be. All it does is leave a mark:
// any run of it is a failure of the rule above.
const FAKE_NPM = String.raw`
const fs = require('fs');
const path = require('path');
fs.appendFileSync(path.join(process.env.FAKE_NPM_DIR, 'npm-log.jsonl'), JSON.stringify({ args: process.argv.slice(2) }) + '\n');
process.exit(0);
`;

describe('the CLI itself, with a newer version on the registry', () => {
  let world;
  let registry;
  let registryUrl;
  let hits;
  let answer;

  beforeEach(async () => {
    world = await createWorld();
    hits = [];
    answer = () => ({ status: 200, body: { latest: NEWER } });
    registry = http.createServer(async (req, res) => {
      hits.push(`${req.method} ${req.url}`);
      const { status, body, delayMs } = answer(req);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
    await new Promise((r) => registry.listen(0, '127.0.0.1', r));
    registryUrl = `http://127.0.0.1:${registry.address().port}`;
    fs.mkdirSync(npmDir(), { recursive: true });
    fs.writeFileSync(path.join(world.bin, 'npx'), `#!${process.execPath}\n${FAKE_NPM}`);
    fs.chmodSync(path.join(world.bin, 'npx'), 0o755);
    fs.writeFileSync(path.join(npmDir(), 'npm-cli.js'), FAKE_NPM);
    world.mappedRepo();
    world.installCodex();
  });
  afterEach(async () => {
    registry.closeAllConnections();
    await new Promise((r) => registry.close(r));
    await world.close();
  });

  const npmDir = () => path.join(world.tmp, 'fake-npm');
  const npmRuns = () => fs.existsSync(path.join(npmDir(), 'npm-log.jsonl'));
  // As an old copy out of npx's cache would run, with everything an npm run
  // sets that the old re-run used to start npm from.
  const stale = (extra = {}) => ({
    RESTLESS_SKIP_UPDATE_CHECK: '', RESTLESS_INSTALL_KIND: 'npx', npm_config_registry: registryUrl, FAKE_NPM_DIR: npmDir(),
    npm_execpath: path.join(npmDir(), 'npm-cli.js'), npm_node_execpath: process.execPath, ...extra,
  });
  const run = (args, env) => world.run(args, { env: stale(env) });
  const NOTE = `restless ${NEWER} is available (this is ${CURRENT}).`;

  it('prints the note, does the work itself, and starts nothing', async () => {
    const res = await run(['init:oas', TOKEN]);

    expect(res.status).toBe(0);
    const said = res.stderr.split('\n').filter(Boolean);
    expect(said[0]).toBe(NOTE);
    expect(said.filter((line) => line.includes('is available'))).toHaveLength(1);
    expect(res.stderr).not.toContain(TOKEN);
    expect(npmRuns()).toBe(false);
    expect(hits).toEqual(['GET /-/package/restless/dist-tags']);
    // This copy ran the command, once, and its output is untouched.
    expect(world.calls.filter((c) => c.route === 'account')).toHaveLength(1);
    expect(world.calls.filter((c) => c.route === 'claim')).toHaveLength(1);
    expect(res.lines.at(-2)).toBe('Your API is in Restless');
    expect(res.lines.at(-1)).toBe(`${world.siteUrl}/api/pets`);
    expect(res.stdout).not.toContain('is available');
    expect(world.debugLog()).not.toContain(TOKEN);
  });

  it('starts nothing when a repo names its own registry, either', async () => {
    world.writeRepo('.npmrc', `registry=${registryUrl}/\n`);
    const res = await run(['key', '--json'], { npm_config_registry: `${registryUrl}/` });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
    expect(res.stderr.split('\n').filter(Boolean)[0]).toBe(NOTE);
    expect(npmRuns()).toBe(false);
  });

  it('leaves a --json document as the whole of stdout', async () => {
    const res = await run(['key', '--json']);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
  });

  it('runs as it is when the registry has nothing newer', async () => {
    for (const latest of [CURRENT, '0.0.1']) {
      answer = () => ({ status: 200, body: { latest } });
      const res = await run(['key', '--json']);
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
      expect(res.stderr).not.toContain('is available');
    }
    expect(hits).toHaveLength(2);
    expect(npmRuns()).toBe(false);
  });

  it('runs as it is, silently, when the registry is unreachable', async () => {
    const res = await run(['key', '--json'], { npm_config_registry: 'http://127.0.0.1:9' });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
    expect(res.stderr).not.toContain('is available');
  });

  it('runs as it is when the registry is slow or answers nonsense', async () => {
    answer = () => ({ status: 200, body: { latest: NEWER }, delayMs: 2500 });
    const slow = await run(['key', '--json']);
    expect(slow.status).toBe(0);
    expect(slow.stderr).not.toContain('is available');

    for (const reply of [{ status: 500, body: {} }, { status: 200, body: { latest: 'latest' } }, { status: 200, body: [] }]) {
      answer = () => reply;
      const res = await run(['key', '--json']);
      expect(res.status).toBe(0);
      expect(res.stderr).not.toContain('is available');
    }
    expect(npmRuns()).toBe(false);
  });

  it('does not ask at all when opted out, or for help and version', async () => {
    await run(['key', '--json'], { RESTLESS_SKIP_UPDATE_CHECK: '1' });
    await run(['version']);
    await run(['help']);
    expect(hits).toEqual([]);
  });

  it('does not ask from a local checkout, which is what every other test runs', async () => {
    const res = await world.run(['key', '--json'], { env: { RESTLESS_SKIP_UPDATE_CHECK: '', npm_config_registry: registryUrl } });
    expect(res.status).toBe(0);
    expect(hits).toEqual([]);
  });

  it('leaves a pinned copy alone, and tells an installed one how to get the newer version', async () => {
    const pinned = await run(['key', '--json'], { RESTLESS_INSTALL_KIND: 'pinned' });
    expect(pinned.stderr).not.toContain('is available');
    expect(hits).toEqual([]);

    const installed = await run(['key', '--json'], { RESTLESS_INSTALL_KIND: 'installed' });
    expect(installed.status).toBe(0);
    expect(installed.stderr.split('\n').filter(Boolean)[0]).toBe(`restless ${NEWER} is available (this is ${CURRENT}). Update your installed copy to get it.`);
    expect(JSON.parse(installed.stdout)).toMatchObject({ ok: true });
    expect(npmRuns()).toBe(false);
  });
});
