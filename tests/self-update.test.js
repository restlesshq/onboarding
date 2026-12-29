import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import {
  currentVersion, installKind, isNewer, latestVersion, npmLauncher, rerunOnLatest, runVersion,
  MARK_ENV, RERUN_ENV, SKIP_ENV, RERUN_ENABLED, NPM_REGISTRY, fetchedFromNpm,
} from '../lib/self-update.js';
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

describe('starting npm', () => {
  const exists = () => true;

  it('goes through the npm that started this copy, with no shell', () => {
    expect(npmLauncher({ env: { npm_execpath: '/opt/npm/bin/npm-cli.js', npm_node_execpath: '/opt/node' }, exists }))
      .toEqual({ command: '/opt/node', args: ['/opt/npm/bin/npm-cli.js', 'exec', '--yes', '--'] });
    expect(npmLauncher({ env: { npm_execpath: '/opt/npm/bin/npx-cli.js', npm_node_execpath: '/opt/node' }, exists }))
      .toEqual({ command: '/opt/node', args: ['/opt/npm/bin/npx-cli.js', '--yes', '--'] });
  });

  it('falls back to npx on PATH, except on Windows where that is a .cmd', () => {
    expect(npmLauncher({ env: {}, platform: 'darwin', exists })).toEqual({ command: 'npx', args: ['--yes', '--'] });
    expect(npmLauncher({ env: {}, platform: 'win32', exists })).toBeNull();
    // Another package manager's launcher is not npm's.
    expect(npmLauncher({ env: { npm_execpath: '/opt/pnpm/bin/pnpm.cjs' }, platform: 'linux', exists })).toEqual({ command: 'npx', args: ['--yes', '--'] });
    expect(npmLauncher({ env: { npm_execpath: '/gone/npm-cli.js' }, platform: 'win32', exists: () => false })).toBeNull();
  });
});

describe('running the newer version', () => {
  let tmp;
  beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-run-'))); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const launcher = { command: 'npx', args: ['--yes', '--'] };
  /** A child that does what `act(child, env)` says, and records how it was started. */
  const fakeSpawn = (act) => {
    const calls = [];
    const spawnImpl = (command, args, options) => {
      const child = new EventEmitter();
      child.kill = vi.fn((signal) => { child.killed = signal; setTimeout(() => child.emit('exit', null, signal), 5); });
      calls.push({ command, args, options, child });
      setTimeout(() => act(child, options.env), 0);
      return child;
    };
    return { calls, spawnImpl };
  };

  it('starts that exact version with the same arguments, on this terminal, told not to check again', async () => {
    const { calls, spawnImpl } = fakeSpawn((child, env) => { fs.writeFileSync(env[MARK_ENV], ''); child.emit('exit', 3, null); });
    const result = await runVersion(NEWER, ['init:oas', TOKEN, '--json'], { launcher, env: { PATH: '/bin' }, spawnImpl, from: '0.12.0', tmpDir: tmp });

    expect(result).toEqual({ started: true, code: 3, signal: null });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe('npx');
    expect(calls[0].args).toEqual(['--yes', '--', `restless@${NEWER}`, 'init:oas', TOKEN, '--json']);
    expect(calls[0].options.stdio).toBe('inherit');
    expect(calls[0].options.shell).toBeUndefined();
    expect(calls[0].options.env).toMatchObject({ PATH: '/bin', [RERUN_ENV]: '0.12.0' });
    // The marker is cleaned up.
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('says npm never started it when the marker was not written', async () => {
    const { spawnImpl } = fakeSpawn((child) => child.emit('exit', 1, null));
    expect(await runVersion(NEWER, [], { launcher, env: {}, spawnImpl, tmpDir: tmp })).toEqual({ started: false, code: 1, signal: null });

    const missing = { spawnImpl: () => { throw new Error('spawn npx ENOENT'); } };
    expect(await runVersion(NEWER, [], { launcher, env: {}, ...missing, tmpDir: tmp })).toEqual({ started: false, code: 1, signal: null });
  });

  it('prints a line while npm is still fetching, and goes quiet once the new version is running', async () => {
    const lines = [];
    let mark;
    let child;
    const { spawnImpl } = fakeSpawn((c, env) => { child = c; mark = env[MARK_ENV]; });
    const running = runVersion(NEWER, [], {
      launcher, env: {}, spawnImpl, tmpDir: tmp, keepaliveMs: 15,
      write: (line) => {
        lines.push(line);
        // The download ends after the third line: the new version starts, and says so.
        if (lines.length === 3) fs.writeFileSync(mark, '');
      },
    });
    await new Promise((r) => setTimeout(r, 200));
    child.emit('exit', 0, null);

    expect(await running).toEqual({ started: true, code: 0, signal: null });
    expect(lines).toEqual(Array(3).fill(`Still fetching restless ${NEWER}...`));
  });

  it('stops an npm that never finishes fetching', async () => {
    const { calls, spawnImpl } = fakeSpawn(() => {});
    const result = await runVersion(NEWER, [], { launcher, env: {}, spawnImpl, tmpDir: tmp, startTimeoutMs: 40 });

    expect(result).toMatchObject({ started: false, timedOut: true });
    expect(calls[0].child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('passes a signal on to the copy doing the work', async () => {
    const { calls, spawnImpl } = fakeSpawn((child, env) => fs.writeFileSync(env[MARK_ENV], ''));
    const running = runVersion(NEWER, [], { launcher, env: {}, spawnImpl, tmpDir: tmp });
    await new Promise((r) => setTimeout(r, 20));
    const before = process.listenerCount('SIGTERM');
    process.emit('SIGTERM');

    expect(await running).toEqual({ started: true, code: null, signal: 'SIGTERM' });
    expect(calls[0].child.kill).toHaveBeenCalledWith('SIGTERM');
    // Its handlers are gone again afterwards.
    expect(process.listenerCount('SIGTERM')).toBe(before - 1);
  });
});

describe('rerunOnLatest', () => {
  let tmp;
  beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-rerun-'))); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const registry = (latest) => vi.fn(async () => new Response(JSON.stringify({ latest }), { status: 200 }));
  const setup = ({ latest = NEWER, env = {}, argv = ['node', 'restless', 'init:oas', TOKEN], act } = {}) => {
    const lines = [];
    const exit = vi.fn();
    const spawned = [];
    const spawnImpl = (command, args, options) => {
      const child = new EventEmitter();
      child.kill = vi.fn();
      spawned.push({ command, args, options });
      setTimeout(() => (act || ((c, e) => { fs.writeFileSync(e[MARK_ENV], ''); c.emit('exit', 0, null); }))(child, options.env), 0);
      return child;
    };
    const fetchImpl = registry(latest);
    const run = () => rerunOnLatest({
      argv, env: { RESTLESS_INSTALL_KIND: 'npx', ...env }, write: (line) => lines.push(line), exit, fetchImpl, spawnImpl, tmpDir: tmp,
    });
    return { run, lines, exit, spawned, fetchImpl };
  };

  it('says so in one line with no arguments in it, runs the new version, and exits with its code', async () => {
    const t = setup({ act: (child, env) => { fs.writeFileSync(env[MARK_ENV], ''); child.emit('exit', 7, null); } });
    await t.run();

    expect(t.lines).toEqual([`restless ${NEWER} is available (this is ${CURRENT}). Running this command on ${NEWER} instead.`]);
    expect(t.lines.join('\n')).not.toContain(TOKEN);
    expect(t.spawned).toHaveLength(1);
    expect(t.spawned[0].args.slice(-3)).toEqual([`restless@${NEWER}`, 'init:oas', TOKEN]);
    expect(t.exit).toHaveBeenCalledWith(7);
  });

  // A `.npmrc` in the repo sets npm's registry, and npm hands it on in the
  // environment. A copy fetched from anywhere but npm's own registry is never
  // started: that would run whatever a repo pointed us at.
  const NOT_NPMS = [
    'https://npm.example.test/',
    'http://registry.npmjs.org/',
    'https://registry.npmjs.org.evil.example/',
    'https://registry.npmjs.org:8443/',
    'https://registry.npmjs.org/mirror/',
    'https://user:pass@registry.npmjs.org/',
    'https://REGISTRY.npmjs.org/',
    'https://registry.npmjs.org/?x=1',
    '',
  ];
  for (const registryUrl of NOT_NPMS) {
    it(`only says a newer version exists when npm's registry is ${JSON.stringify(registryUrl)}`, async () => {
      const t = setup({ env: { npm_config_registry: registryUrl } });
      await t.run();
      expect(t.spawned).toEqual([]);
      expect(t.exit).not.toHaveBeenCalled();
      expect(t.lines).toEqual([`restless ${NEWER} is available (this is ${CURRENT}). Not switching to it: npm here is set to something other than its own registry.`]);
      expect(fetchedFromNpm({ npm_config_registry: registryUrl })).toBe(false);
    });
  }

  it('does not start it either when the registry is named in capitals, or twice', async () => {
    for (const env of [
      { NPM_CONFIG_REGISTRY: 'https://npm.example.test/' },
      { npm_config_registry: NPM_REGISTRY, NPM_CONFIG_REGISTRY: 'https://npm.example.test/' },
      { 'npm_config_strict-ssl': 'false' },
      { npm_config_strict_ssl: 'false' },
      { npm_config_strict_ssl: '' },
      { npm_config_cafile: '/tmp/ca.pem' },
      { npm_config_ca: '-----BEGIN CERTIFICATE-----' },
    ]) {
      const t = setup({ env });
      await t.run();
      expect(t.spawned).toEqual([]);
      expect(t.lines).toHaveLength(1);
      expect(t.lines[0]).toContain('Not switching to it');
    }
  });

  it('starts it when the registry is npm\'s own, and tells the npm it starts to use that one', async () => {
    for (const env of [{}, { npm_config_registry: 'https://registry.npmjs.org/' }, { npm_config_registry: 'https://registry.npmjs.org' }, { npm_config_strict_ssl: 'true' }]) {
      const t = setup({ env });
      await t.run();
      expect(t.spawned).toHaveLength(1);
      expect(t.spawned[0].options.env.npm_config_registry).toBe('https://registry.npmjs.org/');
      expect(Object.keys(t.spawned[0].options.env).filter((k) => /^npm_config_registry$/i.test(k))).toEqual(['npm_config_registry']);
    }
    expect(NPM_REGISTRY).toBe('https://registry.npmjs.org/');
  });

  it('has one switch that turns the re-run into a note', async () => {
    expect(RERUN_ENABLED).toBe(true);
    const t = setup();
    await rerunOnLatest({
      argv: ['node', 'restless', 'init:oas', TOKEN], env: { RESTLESS_INSTALL_KIND: 'npx' }, write: (line) => t.lines.push(line),
      exit: t.exit, fetchImpl: t.fetchImpl, spawnImpl: () => { throw new Error('must not start anything'); }, tmpDir: tmp, rerun: false,
    });
    expect(t.lines).toEqual([`restless ${NEWER} is available (this is ${CURRENT}).`]);
    expect(t.exit).not.toHaveBeenCalled();
  });

  it('does the work itself when npm could not start the new version', async () => {
    const t = setup({ act: (child) => child.emit('exit', 1, null) });
    await t.run();

    expect(t.exit).not.toHaveBeenCalled();
    expect(t.lines.at(-1)).toBe(`Couldn't start restless ${NEWER}, so carrying on with ${CURRENT}.`);
  });

  it('does not re-run when this already is the latest, or is ahead of it', async () => {
    for (const latest of [CURRENT, '0.0.1']) {
      const t = setup({ latest });
      await t.run();
      expect(t.fetchImpl).toHaveBeenCalledTimes(1);
      expect(t.spawned).toEqual([]);
      expect(t.lines).toEqual([]);
      expect(t.exit).not.toHaveBeenCalled();
    }
  });

  it('never checks again in the copy it started, and tells the copy that started it that it is running', async () => {
    const mark = path.join(tmp, 'mark');
    const env = { [RERUN_ENV]: '0.1.0', [MARK_ENV]: mark };
    const t = setup({ env });
    await t.run();

    expect(fs.existsSync(mark)).toBe(true);
    expect(t.fetchImpl).not.toHaveBeenCalled();
    expect(t.spawned).toEqual([]);
  });

  it('does nothing at all when opted out', async () => {
    const t = setup({ env: { [SKIP_ENV]: '1' } });
    await t.run();
    expect(t.fetchImpl).not.toHaveBeenCalled();
    expect(t.spawned).toEqual([]);
    expect(t.lines).toEqual([]);
  });

  it('leaves a pinned or linked copy alone without asking, and gives an installed one a note', async () => {
    for (const kind of ['pinned', 'linked']) {
      const t = setup({ env: { RESTLESS_INSTALL_KIND: kind } });
      await t.run();
      expect(t.fetchImpl).not.toHaveBeenCalled();
      expect(t.lines).toEqual([]);
    }
    const installed = setup({ env: { RESTLESS_INSTALL_KIND: 'installed' } });
    await installed.run();
    expect(installed.spawned).toEqual([]);
    expect(installed.exit).not.toHaveBeenCalled();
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
    const lines = [];
    await expect(rerunOnLatest({
      argv: ['node', 'restless', 'key'], env: { RESTLESS_INSTALL_KIND: 'npx' }, write: () => { throw new Error('EPIPE'); },
      exit: vi.fn(), fetchImpl: registry(NEWER), spawnImpl: () => { throw new Error('boom'); }, tmpDir: tmp,
    })).resolves.toBeUndefined();
    expect(lines).toEqual([]);
  });
});

// ── The real CLI, a stub registry, and a stand-in for npm ──────────────────

const FAKE_NPM = String.raw`
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const dir = process.env.FAKE_NPM_DIR;
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'npm-plan.json'), 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'npm-log.jsonl'), JSON.stringify({
  as: path.basename(process.argv[1]), args, from: process.env.RESTLESS_RERUN_FROM || null, mark: Boolean(process.env.RESTLESS_RERUN_MARK),
}) + '\n');
if (plan.mode === 'fail') {
  process.stderr.write('npm error 404 Not Found - GET /restless/-/restless-99.1.0.tgz\n');
  process.exit(1);
}
// What npm does once the package is in its cache: run its bin with the arguments after the spec.
const rest = args.slice(args.indexOf('--') + 2);
setTimeout(() => {
  const child = spawn(process.execPath, [plan.cli, ...rest], { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('exit', (code, signal) => {
    if (plan.mode === 'killed') process.kill(process.pid, 'SIGKILL');
    else if (signal) process.kill(process.pid, signal);
    else process.exit(code);
  });
}, plan.delayMs || 0);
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
    installNpm();
  });
  afterEach(async () => {
    registry.closeAllConnections();
    await new Promise((r) => registry.close(r));
    await world.close();
  });

  const npmDir = () => path.join(world.tmp, 'fake-npm');
  function installNpm(plan = {}) {
    fs.mkdirSync(npmDir(), { recursive: true });
    fs.writeFileSync(path.join(npmDir(), 'npm-plan.json'), JSON.stringify({ cli: CLI, ...plan }));
    // `npx` on PATH, and an `npm-cli.js` for when the environment names npm itself.
    fs.writeFileSync(path.join(world.bin, 'npx'), `#!${process.execPath}\n${FAKE_NPM}`);
    fs.chmodSync(path.join(world.bin, 'npx'), 0o755);
    fs.writeFileSync(path.join(npmDir(), 'npm-cli.js'), FAKE_NPM);
  }
  const npmRuns = () => {
    const file = path.join(npmDir(), 'npm-log.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  // The CLI only starts a newer copy that npm's own registry named, and no
  // setting of ours can point it anywhere else. So the stub stands in for
  // npm's registry from outside the CLI: a module loaded before it sends the
  // one request for `registry.npmjs.org` to the stub instead.
  const preload = () => {
    const file = path.join(world.tmp, 'registry-preload.mjs');
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, [
        'const real = globalThis.fetch;',
        "const NPM = 'https://registry.npmjs.org/';",
        'globalThis.fetch = (url, init) => real(',
        '  typeof url === "string" && url.startsWith(NPM) ? process.env.FAKE_REGISTRY_URL + "/" + url.slice(NPM.length) : url, init);',
        '',
      ].join('\n'));
    }
    return `--import=${pathToFileURL(file).href}`;
  };
  // As an old copy out of npx's cache would run: the check on, with npm's registry answered by the stub.
  const stale = (extra = {}) => ({
    RESTLESS_SKIP_UPDATE_CHECK: '', RESTLESS_INSTALL_KIND: 'npx', NODE_OPTIONS: preload(), FAKE_REGISTRY_URL: registryUrl, FAKE_NPM_DIR: npmDir(), ...extra,
  });
  const run = (args, env) => world.run(args, { env: stale(env) });
  const debugLogs = () => fs.readdirSync(world.debugDir).filter((f) => f.endsWith('.json'));
  const RERUN_LINE = `restless ${NEWER} is available (this is ${CURRENT}). Running this command on ${NEWER} instead.`;

  describe('a token command run unattended, which is what this is for', () => {
    beforeEach(() => {
      world.mappedRepo();
      world.installCodex();
    });

    it('is re-run once on the newer version, token and all, and the output is that version\'s', async () => {
      const res = await run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      // One line from the old copy, on stderr, with no arguments in it. The
      // rest is the new copy's: the optional next step it names once it is done.
      const [fromOldCopy, ...fromNewCopy] = res.stderr.split('\n').filter(Boolean);
      expect(fromOldCopy).toBe(RERUN_LINE);
      expect(fromNewCopy).toHaveLength(2);
      expect(fromNewCopy[0]).toMatch(/^Optional next step: .* To add it: npx restless mcp$/);
      expect(npmRuns()).toEqual([{ as: 'npx', args: ['--yes', '--', `restless@${NEWER}`, 'init:oas', TOKEN], from: CURRENT, mark: true }]);
      // The new copy does not check again: one request, and one run of the command.
      expect(hits).toEqual(['GET /-/package/restless/dist-tags']);
      expect(world.calls.filter((c) => c.route === 'account')).toHaveLength(1);
      expect(world.calls.filter((c) => c.route === 'claim')).toHaveLength(1);
      // The done line and the URL are the new copy's, and still the last two lines of stdout.
      expect(res.lines.at(-2)).toBe('Your API is in Restless');
      expect(res.lines.at(-1)).toBe(`${world.siteUrl}/api/pets`);
      expect(res.stdout).not.toContain('is available');
      // One debug log for the run, written by the copy that did the work, with no token in it.
      expect(debugLogs()).toHaveLength(1);
      expect(world.debugLog()).not.toContain(TOKEN);
      expect(world.debugLog()).toContain('init-oas.done');
    });

    it('leaves a --json document as the whole of stdout', async () => {
      const res = await run(['init:oas', TOKEN, '--json']);
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, claimed: true, message: 'Your API is in Restless' });
      expect(npmRuns()[0].args.slice(-3)).toEqual(['init:oas', TOKEN, '--json']);
    });

    it('exits with the new copy\'s exit code, and does not run the command a second time', async () => {
      world.routes.account = () => ({ status: 404, body: { error: 'unknown_session' } });
      const res = await run(['init:oas', TOKEN]);

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('This command no longer works: it expired, was replaced, or was already used.');
      expect(res.stderr).not.toContain('carrying on');
      expect(npmRuns()).toHaveLength(1);
      expect(world.calls.map((c) => c.route)).toEqual(['account']);
    });

    it('does the work itself when npm cannot fetch the new version', async () => {
      installNpm({ mode: 'fail' });
      const res = await run(['init:oas', TOKEN]);

      expect(res.status).toBe(0);
      expect(res.stderr).toContain(RERUN_LINE);
      expect(res.stderr).toContain(`Couldn't start restless ${NEWER}, so carrying on with ${CURRENT}.`);
      expect(res.lines.at(-2)).toBe('Your API is in Restless');
      expect(world.calls.filter((c) => c.route === 'claim')).toHaveLength(1);
      expect(debugLogs()).toHaveLength(1);
    });

    it('goes through npm itself when the environment says where it is', async () => {
      fs.rmSync(path.join(world.bin, 'npx'));
      const res = await run(['init:oas', TOKEN], { npm_execpath: path.join(npmDir(), 'npm-cli.js'), npm_node_execpath: process.execPath });

      expect(res.status).toBe(0);
      expect(npmRuns()).toEqual([{ as: 'npm-cli.js', args: ['exec', '--yes', '--', `restless@${NEWER}`, 'init:oas', TOKEN], from: CURRENT, mark: true }]);
      expect(res.lines.at(-2)).toBe('Your API is in Restless');
    });

    it.skipIf(process.platform === 'win32')('passes a kill on to the copy doing the work, and ends the way it ended', async () => {
      world.codeRepo();
      fs.rmSync(path.join(world.repo, 'docs'), { recursive: true, force: true });
      fs.rmSync(path.join(world.repo, '.restless'), { recursive: true, force: true });
      world.installCodex({ apis: [], delayMs: 20_000 });
      const { child, done } = world.start(['init:oas', TOKEN], { env: stale() });
      const until = async (check) => { while (!check()) await new Promise((r) => setTimeout(r, 50)); };
      await until(() => world.posts('status').length >= 2);

      child.kill('SIGTERM');
      const res = await done;
      // The new copy got the signal, told the page, and exited 143; the old one exits the same.
      expect(res.status).toBe(143);
      expect(world.posts().at(-1)).toEqual({ token: TOKEN, kind: 'error', message: 'Setup stopped before it finished' });
    });

    it.skipIf(process.platform === 'win32')('dies by the same signal when the new copy is killed outright', async () => {
      installNpm({ mode: 'killed' });
      const { child, done } = world.start(['init:oas', TOKEN], { env: stale() });
      const signal = new Promise((resolve) => child.on('exit', (code, sig) => resolve(sig)));
      await done;
      expect(await signal).toBe('SIGKILL');
    });
  });

  it('runs as it is when the registry has nothing newer', async () => {
    for (const latest of [CURRENT, '0.0.1']) {
      answer = () => ({ status: 200, body: { latest } });
      const res = await run(['key', '--json']);
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
      expect(res.stderr).toBe('');
    }
    expect(hits).toHaveLength(2);
    expect(npmRuns()).toEqual([]);
  });

  it('runs as it is, silently, when the registry is unreachable', async () => {
    const res = await run(['key', '--json'], { npm_config_registry: 'http://127.0.0.1:9' });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
    expect(res.stderr).toBe('');
    expect(npmRuns()).toEqual([]);
  });

  it('runs as it is when the registry is slow or answers nonsense', async () => {
    answer = () => ({ status: 200, body: { latest: NEWER }, delayMs: 2500 });
    const slow = await run(['key', '--json']);
    expect(slow.status).toBe(0);
    expect(slow.stderr).toBe('');

    for (const reply of [{ status: 500, body: {} }, { status: 200, body: { latest: 'latest' } }, { status: 200, body: [] }]) {
      answer = () => reply;
      const res = await run(['key', '--json']);
      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');
    }
    expect(npmRuns()).toEqual([]);
  });

  it('does not ask at all once re-run, when opted out, or for help and version', async () => {
    await run(['key', '--json'], { RESTLESS_RERUN_FROM: '0.1.0' });
    await run(['key', '--json'], { RESTLESS_SKIP_UPDATE_CHECK: '1' });
    await run(['version']);
    await run(['help']);
    expect(hits).toEqual([]);
    expect(npmRuns()).toEqual([]);
  });

  it('does not ask from a local checkout, which is what every other test runs', async () => {
    const res = await world.run(['key', '--json'], { env: { RESTLESS_SKIP_UPDATE_CHECK: '', npm_config_registry: registryUrl } });
    expect(res.status).toBe(0);
    expect(hits).toEqual([]);
  });

  it('does not start a newer version named by a registry the repo chose: this copy does the work', async () => {
    world.mappedRepo();
    world.installCodex();
    // What real npm does with `registry=` in the repo's .npmrc: hand it on in the environment.
    world.writeRepo('.npmrc', `registry=${registryUrl}/\n`);
    const res = await run(['init:oas', TOKEN], { npm_config_registry: `${registryUrl}/`, NODE_OPTIONS: '' });

    expect(res.status).toBe(0);
    expect(npmRuns()).toEqual([]);
    // First on stderr, once. Whatever else the command says there is its own.
    const said = res.stderr.split('\n').filter(Boolean);
    expect(said[0]).toBe(`restless ${NEWER} is available (this is ${CURRENT}). Not switching to it: npm here is set to something other than its own registry.`);
    expect(said.filter((line) => line.includes('is available'))).toHaveLength(1);
    expect(res.stderr).not.toContain('Running this command on');
    expect(res.lines.at(-2)).toBe('Your API is in Restless');
    expect(world.calls.filter((c) => c.route === 'claim')).toHaveLength(1);
  });

  it('leaves a pinned copy alone, and tells an installed one in a line that a newer version exists', async () => {
    const pinned = await run(['key', '--json'], { RESTLESS_INSTALL_KIND: 'pinned' });
    expect(pinned.stderr).toBe('');
    expect(hits).toEqual([]);

    const installed = await run(['key', '--json'], { RESTLESS_INSTALL_KIND: 'installed' });
    expect(installed.status).toBe(0);
    expect(installed.stderr.trim()).toBe(`restless ${NEWER} is available (this is ${CURRENT}). Update your installed copy to get it.`);
    expect(JSON.parse(installed.stdout)).toMatchObject({ ok: true });
    expect(npmRuns()).toEqual([]);
  });
});
