import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { IS_LINKED_INSTALL } from './config.js';

/**
 * Say when a newer version exists. Nothing more.
 *
 * `npx restless` runs the newest version by itself on every npm that this
 * package's Node range ships with: npm 9 and later look at the registry and
 * take the new `latest` over a cached copy. So there is nothing for the CLI
 * to fetch or start, and it never does: a tool that downloads and runs code
 * on its own is a risk no check here would be worth.
 *
 * What is left is a note. At the start of a command this asks the registry
 * npm is set to for the latest version and, when the running copy is older,
 * prints one line on stderr saying so. An old npm that kept a cached copy, or
 * a copy installed in a project or globally, is how that happens.
 *
 * What it will not do:
 *
 *   - fail or slow a run. The check has one second; offline, slow, an error or
 *     an answer it can't read all mean "carry on", silently.
 *   - speak for a copy somebody chose. A pinned `npx restless@1.2.3` and a
 *     local checkout are not checked at all.
 *   - act on what the registry says. The answer is compared as a version
 *     number and printed; a registry set by an `.npmrc` in the repo can make
 *     the note appear, and nothing else.
 *
 * The line goes to stderr, so a command's own output (a `--json` document,
 * `Your API is in Restless` as the last lines) is untouched. It holds two
 * version numbers and no arguments, which is where an onboarding token is.
 */

const PKG_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = 'restless';
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/** Set to anything to skip the check: no request, no note. */
export const SKIP_ENV = 'RESTLESS_SKIP_UPDATE_CHECK';
/** `npx` | `pinned` | `installed` | `linked`, forcing `installKind`. For tests and manual checks, like `RESTLESS_LINKED`. */
const KIND_ENV = 'RESTLESS_INSTALL_KIND';

const CHECK_TIMEOUT_MS = 1000;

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
 *                `restless@latest`. Nobody chose this version: a note.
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
 * Call first, before anything else in the entry point. Prints at most one
 * line, on stderr, and always returns: the copy that is running does the work.
 */
export async function noteNewerVersion({
  argv = process.argv, env = process.env, write = (line) => process.stderr.write(`${line}\n`), fetchImpl = fetch, ...options
} = {}) {
  try {
    if (env[SKIP_ENV] || isInstant(argv)) return;
    const kind = installKind({ env, ...options });
    if (kind === 'linked' || kind === 'pinned') return;
    const current = currentVersion(options.pkgRoot);
    if (!current) return;
    const latest = await latestVersion({ env, fetchImpl, timeoutMs: options.timeoutMs });
    if (!latest || !isNewer(latest, current)) return;
    write(kind === 'installed'
      ? `${PACKAGE} ${latest} is available (this is ${current}). Update your installed copy to get it.`
      : `${PACKAGE} ${latest} is available (this is ${current}).`);
  } catch {
    // Whatever went wrong here is not a reason for the command to fail.
  }
}
