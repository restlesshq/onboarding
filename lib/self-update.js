import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { IS_LINKED_INSTALL } from './config.js';

/**
 * Run the newest version, not the cached one.
 *
 * `npx restless` reuses whatever copy npm cached the first time, and on some
 * npm versions it never looks again. So a command typed today can run a CLI
 * from months ago, and the commands the dashboard hands out, which coding
 * agents run with nobody watching, are exactly the ones that most need to be
 * current. At the start of a command this asks the npm registry what the
 * latest version is and, when the running copy is an older one out of npx's
 * cache, runs the same command on the new version instead and exits with its
 * result.
 *
 * What it will not do:
 *
 *   - fail or slow a run. The check has one second; offline, slow, an error or
 *     an answer it can't read all mean "carry on as you are", silently. If the
 *     new version can't be started, this version does the work.
 *   - replace a copy somebody chose. A pinned `npx restless@1.2.3`, a copy
 *     installed in a project or globally, and a local checkout are left
 *     running. An installed copy gets a one-line note.
 *   - start a copy that did not come from npm. The registry npm uses can be
 *     set by an `.npmrc` in the repo the command runs in, so a newer version
 *     is only started when npm is set to its own registry and checks
 *     certificates the usual way (`fetchedFromNpm`). Otherwise: a one-line
 *     note, and this copy does the work.
 *   - run twice. The copy it starts is told not to check again, and only that
 *     copy writes the run's debug log and telemetry: this happens before
 *     either is set up here.
 *
 * Everything it prints goes to stderr, so a command's own output (a `--json`
 * document, `Your API is in Restless` as the last lines) is the new version's,
 * untouched. Nothing it prints or logs contains the arguments, which is where
 * an onboarding token is.
 */

const PKG_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = 'restless';
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
/** npm's own registry, spelled the way npm spells it. The only place a newer copy is ever fetched from. */
export const NPM_REGISTRY = `${DEFAULT_REGISTRY}/`;

/**
 * The one switch for starting a newer version. `false` turns every re-run
 * into the one-line note that a newer version exists: nothing is fetched and
 * nothing is started.
 */
export const RERUN_ENABLED = true;

/** Set to anything to skip the check: no request, no note, no re-run. */
export const SKIP_ENV = 'RESTLESS_SKIP_UPDATE_CHECK';
/** Set on the copy this one starts, to the version that started it, so it never checks again. */
export const RERUN_ENV = 'RESTLESS_RERUN_FROM';
/**
 * A file the started copy creates as its first act, so this one can tell
 * "npm could not fetch or start the new version" (no file: do the work here)
 * from "the new version ran and failed" (file: its exit code is the answer).
 *
 * This is a protocol between versions. A version that stops creating the file
 * would have its failures retried by the older copy that started it, so it
 * stays for as long as any released version may start this one.
 */
export const MARK_ENV = 'RESTLESS_RERUN_MARK';
/** `npx` | `pinned` | `installed` | `linked`, forcing `installKind`. For tests and manual checks, like `RESTLESS_LINKED`. */
const KIND_ENV = 'RESTLESS_INSTALL_KIND';

const CHECK_TIMEOUT_MS = 1000;
/** A line at least this often while npm downloads: nothing watching an unattended run should think it hung. */
const KEEPALIVE_MS = 20_000;
/** How long npm gets to fetch and start the new version before this one does the work itself. */
const START_TIMEOUT_MS = 180_000;

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Commands that answer at once and from this copy alone: not worth a request, or a second process. */
function isInstant(argv) {
  const command = argv[2];
  return !command || ['help', '--help', '-h', 'version', '--version', '-v'].includes(command)
    || argv.includes('--help') || argv.includes('-h');
}

export function currentVersion(pkgRoot = PKG_ROOT) {
  try {
    const version = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version;
    return VERSION_RE.test(version || '') ? version : null;
  } catch {
    return null;
  }
}

/** Is version `a` newer than `b`? False for anything that isn't a version. */
export function isNewer(a, b) {
  const left = VERSION_RE.exec(a || '');
  const right = VERSION_RE.exec(b || '');
  if (!left || !right) return false;
  for (let i = 1; i <= 3; i++) {
    if (Number(left[i]) !== Number(right[i])) return Number(left[i]) > Number(right[i]);
  }
  // Same numbers: a release is newer than its own pre-release, and nothing else is.
  return !left[4] && Boolean(right[4]);
}

/** npm's name for the folder it caches an `npx` install in: a hash of what was asked for. */
const npxHash = (spec) => crypto.createHash('sha512').update(spec).digest('hex').slice(0, 16);

/**
 * Where this copy came from, which decides what a newer version means for it:
 *
 *   'npx'        out of npx's cache, asked for as `restless` or
 *                `restless@latest`. Nobody chose this version: re-run.
 *   'pinned'     out of npx's cache, asked for as anything else
 *                (`restless@1.2.3`, a tag, alongside other packages). Somebody
 *                chose it: leave it be, and don't spend a request finding out.
 *   'installed'  in a project's `node_modules` or a global prefix (or another
 *                package manager's cache). Theirs to update: a note.
 *   'linked'     a local checkout or an `npm link`. A developer's copy.
 */
export function installKind({ pkgRoot = PKG_ROOT, env = process.env, linked = IS_LINKED_INSTALL } = {}) {
  if (['npx', 'pinned', 'installed', 'linked'].includes(env[KIND_ENV])) return env[KIND_ENV];
  if (linked) return 'linked';

  // npm caches an npx install at `<cache>/_npx/<hash>/node_modules/<package>`.
  const parts = path.resolve(pkgRoot).split(/[\\/]/);
  const at = parts.lastIndexOf('_npx');
  if (at === -1 || parts[at + 2] !== 'node_modules') return 'installed';

  const unpinned = [PACKAGE, `${PACKAGE}@latest`];
  // Newer npm records what was asked for beside the install. Older npm only
  // names the folder after a hash of it, which is enough to recognize the two
  // specs that pin nothing.
  try {
    const asked = JSON.parse(fs.readFileSync(path.join(parts.slice(0, at + 2).join(path.sep), 'package.json'), 'utf8'))?._npx?.packages;
    if (Array.isArray(asked)) return asked.length === 1 && unpinned.includes(asked[0]) ? 'npx' : 'pinned';
  } catch {}
  return unpinned.map(npxHash).includes(parts[at + 1]) ? 'npx' : 'pinned';
}

/** Every value npm would read for one setting from the environment: it takes any case, and `-` for `_`. */
function npmSettings(env, name) {
  const wanted = `npm_config_${name}`;
  return Object.keys(env)
    .filter((key) => key.toLowerCase().replace(/-/g, '_') === wanted)
    .map((key) => String(env[key] ?? ''));
}

/** `env` without any spelling of one npm setting. */
function withoutNpmSetting(env, name) {
  const wanted = `npm_config_${name}`;
  return Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase().replace(/-/g, '_') !== wanted));
}

/**
 * Would the npm we start fetch this package from npm itself? Only when the
 * registry is npm's own, exactly (npm leaves the setting out of the
 * environment when it is the default), and nothing has switched off
 * certificate checks or swapped the authorities they are checked against.
 * An `.npmrc` in the repo can set every one of these, and the repo is not
 * ours to trust.
 */
export function fetchedFromNpm(env = process.env) {
  if (!npmSettings(env, 'registry').every((value) => value === NPM_REGISTRY || value === DEFAULT_REGISTRY)) return false;
  if (!npmSettings(env, 'strict_ssl').every((value) => value === 'true')) return false;
  return [...npmSettings(env, 'cafile'), ...npmSettings(env, 'ca')].every((value) => !value);
}

/**
 * The registry's `latest` version of this package, or null. One small request
 * that names the package and nothing else. Never throws, and never takes
 * longer than `timeoutMs`, whatever the network is doing.
 */
export async function latestVersion({ env = process.env, fetchImpl = fetch, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const registry = String(env.npm_config_registry || DEFAULT_REGISTRY).replace(/\/+$/, '');
  let timer;
  const giveUp = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  const ask = (async () => {
    try {
      const res = await fetchImpl(`${registry}/-/package/${PACKAGE}/dist-tags`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const latest = (await res.json())?.latest;
      // It becomes part of a command line, so it is a version or it is nothing.
      return typeof latest === 'string' && VERSION_RE.test(latest) ? latest : null;
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([ask, giveUp]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How to start `npm exec`, without a shell. Through the npm that started this
 * copy when the environment names it (always, under npx), which also works on
 * Windows where `npx` is a `.cmd` that can't be started directly. Otherwise
 * `npx` from PATH, and on Windows nothing: the caller prints a note instead.
 */
export function npmLauncher({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const cli = env.npm_execpath;
  if (cli && exists(cli)) {
    const node = env.npm_node_execpath && exists(env.npm_node_execpath) ? env.npm_node_execpath : process.execPath;
    const name = path.basename(cli);
    if (name === 'npm-cli.js') return { command: node, args: [cli, 'exec', '--yes', '--'] };
    if (name === 'npx-cli.js') return { command: node, args: [cli, '--yes', '--'] };
  }
  return platform === 'win32' ? null : { command: 'npx', args: ['--yes', '--'] };
}

/**
 * Start `version` with `args`, on this terminal, and wait for it.
 *
 *   { started: true, code, signal }   the new version ran: that is the result
 *   { started: false, code, signal }  npm could not fetch or start it
 *   { started: false, timedOut: true } npm was still fetching after `startTimeoutMs`, and was stopped
 *
 * Signals that reach this process are passed on, so stopping the command
 * stops the copy doing the work. While npm is still fetching, a line goes to
 * stderr every `keepaliveMs`.
 */
export function runVersion(version, args, {
  launcher, env = process.env, spawnImpl = spawn, from = null, write = () => {},
  keepaliveMs = KEEPALIVE_MS, startTimeoutMs = START_TIMEOUT_MS, tmpDir = os.tmpdir(),
} = {}) {
  return new Promise((resolve) => {
    const mark = path.join(tmpDir, `restless-rerun-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    const started = () => fs.existsSync(mark);
    let child;
    let settled = false;
    let keepalive = null;
    let deadline = null;
    let timedOut = false;
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const forward = Object.fromEntries(signals.map((signal) => [signal, () => { try { child?.kill(signal); } catch {} }]));

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearInterval(keepalive);
      clearTimeout(deadline);
      for (const signal of signals) process.removeListener(signal, forward[signal]);
      const result = { started: started(), code, signal, ...(timedOut && !started() && { timedOut: true }) };
      try { fs.rmSync(mark, { force: true }); } catch {}
      resolve(result);
    };

    for (const signal of signals) process.on(signal, forward[signal]);
    try {
      child = spawnImpl(launcher.command, [...launcher.args, `${PACKAGE}@${version}`, ...args], {
        stdio: 'inherit',
        // The environment outranks an `.npmrc`: the npm started here fetches from npm's own registry, whatever a file says.
        env: { ...withoutNpmSetting(env, 'registry'), npm_config_registry: NPM_REGISTRY, [RERUN_ENV]: from || 'unknown', [MARK_ENV]: mark },
      });
    } catch {
      return finish(1, null);
    }
    child.on('error', () => finish(1, null));
    child.on('exit', (code, signal) => finish(code, signal));

    keepalive = setInterval(() => {
      if (started()) return clearInterval(keepalive);
      write(`Still fetching ${PACKAGE} ${version}...`);
    }, keepaliveMs);
    deadline = setTimeout(() => {
      // Too long for a download. Stop npm and let this version do the work.
      if (started()) return;
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
    }, startTimeoutMs);
    if (typeof deadline.unref === 'function') deadline.unref();
  });
}

/**
 * Call first, before anything else in the entry point. Returns when this copy
 * should do the work; when a newer one did it instead, the process ends here
 * with that copy's exit code, or its signal.
 */
export async function rerunOnLatest({
  argv = process.argv, env = process.env, write = (line) => process.stderr.write(`${line}\n`),
  exit = (code) => process.exit(code), fetchImpl = fetch, spawnImpl = spawn, rerun = RERUN_ENABLED, ...options
} = {}) {
  try {
    // Started by an older copy: say so, the one thing it is waiting to hear.
    if (env[MARK_ENV]) {
      try { fs.writeFileSync(env[MARK_ENV], `${process.pid}\n`); } catch {}
      delete env[MARK_ENV];
    }
    if (env[RERUN_ENV] || env[SKIP_ENV] || isInstant(argv)) return;

    const kind = installKind({ env, ...options });
    if (kind === 'linked' || kind === 'pinned') return;
    const current = currentVersion(options.pkgRoot);
    if (!current) return;
    const latest = await latestVersion({ env, fetchImpl, timeoutMs: options.timeoutMs });
    if (!latest || !isNewer(latest, current)) return;

    const launcher = kind === 'npx' ? npmLauncher({ env }) : null;
    if (!launcher) {
      write(`${PACKAGE} ${latest} is available (this is ${current}). Update your installed copy to get it.`);
      return;
    }
    if (!rerun) {
      write(`${PACKAGE} ${latest} is available (this is ${current}).`);
      return;
    }
    if (!fetchedFromNpm(env)) {
      write(`${PACKAGE} ${latest} is available (this is ${current}). Not switching to it: npm here is set to something other than its own registry.`);
      return;
    }

    write(`${PACKAGE} ${latest} is available (this is ${current}). Running this command on ${latest} instead.`);
    const ran = await runVersion(latest, argv.slice(2), { launcher, env, spawnImpl, from: current, write, ...options });
    if (!ran.timedOut) {
      // Stopped by a signal, by the user or whatever is running this: stop the same way.
      if (ran.signal) return endBySignal(ran.signal, exit);
      if (ran.started || ran.code === 0) return exit(ran.code ?? 0);
    }
    write(`Couldn't start ${PACKAGE} ${latest}, so carrying on with ${current}.`);
  } catch {
    // Whatever went wrong here is not a reason for the command to fail.
  }
}

/** End as the child did, so a shell or an agent sees the same signal. */
function endBySignal(signal, exit) {
  try {
    process.kill(process.pid, signal);
    // A signal with a handler still registered may not end the process.
    setTimeout(() => exit(128 + (os.constants.signals[signal] || 0)), 200);
  } catch {
    exit(128 + (os.constants.signals[signal] || 0));
  }
  return new Promise(() => {});
}
