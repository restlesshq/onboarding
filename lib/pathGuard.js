import fs from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import { GIT_SAFE } from './git-safe.js';

// Hard boundary set once at startup (in `bin/restless.js`) to the git root of
// the directory the user invoked the CLI from. Every file write performed
// by this CLI - and every Write / Edit / Bash the AI tries to do via the
// Claude Agent SDK - is checked against this boundary. Nothing escapes.
let _gitRoot = null;

export function setGitRoot(root) {
  if (!root) {
    _gitRoot = null;
    return;
  }
  _gitRoot = path.resolve(root);
}

export function getGitRoot() {
  return _gitRoot;
}

/**
 * Pure textual containment check. Returns true iff `target`, after
 * `path.resolve`, is `root` itself or a descendant of `root`. Symlinks
 * are NOT followed - if you need symlink-aware containment, realpath
 * the inputs first.
 */
export function isInsideRoot(target, root = _gitRoot) {
  if (!root) return false;
  const r = path.resolve(root);
  const t = path.resolve(target);
  if (t === r) return true;
  const rel = path.relative(r, t);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * `target` with every symlink in it followed. For a path that does not exist
 * yet (a file about to be written), the nearest folder that does exist is
 * followed and the rest is added back, so a new file inside a linked folder
 * is seen where it would really land.
 *
 * Returns null for links that loop back on themselves (`a -> b`, `b -> a`):
 * such a path has no real place, and every caller treats that as outside.
 */
export function realPathOf(target) {
  let existing = path.resolve(target);
  const rest = [];
  // As many links as an operating system follows before it gives up.
  let linksLeft = 40;
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      // A link that points at nothing still exists as a link: follow it by hand.
      let link = null;
      try { link = fs.readlinkSync(existing); } catch {}
      if (link !== null) {
        if (--linksLeft < 0) return null;
        existing = path.resolve(parent, link);
        continue;
      }
      if (parent === existing) return path.join(existing, ...rest);
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/**
 * Whether `target` is inside `root` once symlinks are followed on both. This
 * is the check that matters for anything read from or written to a repo we
 * did not write: `.env -> ~/.zshrc` is inside the repo as text, and not in fact.
 */
export function isRealInside(target, root = _gitRoot) {
  if (!root) return false;
  const real = realPathOf(target);
  const realRoot = realPathOf(root);
  return !!real && !!realRoot && isInsideRoot(target, root) && isInsideRoot(real, realRoot);
}

/** Thrown for a path that leaves the repo. The message is written for the person, and is safe to print as it is. */
export class OutsideRepoError extends Error {
  constructor(what, target) {
    // No target: links that loop back on themselves lead nowhere at all.
    super(`${what} ${target ? `points outside this repo (${target})` : 'is a link that loops back on itself'}. Restless only reads and writes files inside the repo it runs in, so it stopped here.`);
    this.code = 'EOUTSIDEROOT';
  }
}

/**
 * Throw if `target` is outside the configured git root. Default labels
 * keep the error message meaningful so the user can see which call
 * tried to escape.
 */
export function assertInsideRoot(target, label = 'path') {
  if (!_gitRoot) {
    const err = new Error('pathGuard: git root not configured. Call setGitRoot() at process start.');
    err.code = 'EROOTUNSET';
    throw err;
  }
  if (!isInsideRoot(target, _gitRoot)) {
    const err = new Error(
      `${label} ${target} is outside the git root ${_gitRoot}. ` +
      'The CLI never writes outside the git repository it was run in.',
    );
    err.code = 'EOUTSIDEROOT';
    throw err;
  }
  // The same question with symlinks followed: a `.env` or a `.restless`
  // that is a link to somewhere else is inside the repo only as text.
  if (!isRealInside(target, _gitRoot)) {
    throw new OutsideRepoError(path.relative(_gitRoot, path.resolve(target)) || '.', realPathOf(target));
  }
}

/**
 * Before a model is told to write `target`: it is really inside the repo, and
 * it is not a link. Our own writes are checked as they happen; a model's are
 * not ours to check, so the path it is handed is checked first. A link is
 * refused even when it stays in the repo: `.restless/openapi.json ->
 * ../package.json` would have the model write a spec over `package.json`.
 */
export function assertModelMayWrite(target) {
  assertInsideRoot(target, 'model write');
  let link = false;
  try { link = fs.lstatSync(target).isSymbolicLink(); } catch {}
  if (!link) return;
  const err = new Error(`${path.relative(_gitRoot, path.resolve(target))} is a link, and Restless does not write a spec through a link. Make it a real file, or remove it, and run this again.`);
  err.code = 'EOUTSIDEROOT';
  throw err;
}

/** fs.writeFileSync, but the path must be inside the git root. */
export function safeWriteFileSync(p, data, opts) {
  assertInsideRoot(p, 'writeFileSync');
  return fs.writeFileSync(p, data, opts);
}

/** fs.appendFileSync, but the path must be inside the git root. */
export function safeAppendFileSync(p, data, opts) {
  assertInsideRoot(p, 'appendFileSync');
  return fs.appendFileSync(p, data, opts);
}

/** fs.mkdirSync, but the path must be inside the git root. */
export function safeMkdirSync(p, opts) {
  assertInsideRoot(p, 'mkdirSync');
  return fs.mkdirSync(p, opts);
}

/**
 * Every checkout of the repository at `root` (main checkout plus all git
 * worktrees), as absolute paths. Empty when git can't answer.
 */
export function listCheckouts(root = _gitRoot) {
  if (!root) return [];
  try {
    const out = execFileSync('git', [...GIT_SAFE, 'worktree', 'list', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => path.resolve(l.slice('worktree '.length)));
  } catch {
    return [];
  }
}

/**
 * The checkout that owns `target`: the deepest of `checkouts` containing it,
 * so a worktree nested inside the main checkout owns its own files.
 */
export function owningCheckout(target, checkouts) {
  let best = null;
  for (const c of checkouts) {
    if (isInsideRoot(target, c) && (!best || c.length > best.length)) best = c;
  }
  return best;
}
