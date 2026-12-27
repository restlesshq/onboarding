import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { findGitRoot, isGitIgnored } from './project.js';
import { getGitRoot, safeAppendFileSync } from './pathGuard.js';

/**
 * Make sure the env file a key was just written to can't end up in a commit.
 *
 * For a run with nobody watching it (`init:oas`). The usual caller there is a
 * coding agent, and an agent that finishes with `git add -A` commits whatever
 * isn't ignored, so a warning nobody reads is not protection. The guided
 * `init` offers this same one-line fix in its final checks; here there is
 * nobody to offer it to, so it is applied and reported.
 *
 * Returns `{ state, gitignore? }`:
 *
 *   'ignored'      git already ignores the file. Nothing done.
 *   'added'        an entry was added to `gitignore` (repo-relative), and git
 *                  now ignores the file.
 *   'tracked'      the file is already committed. Ignoring it changes
 *                  nothing, and untracking someone's file is not ours to do,
 *                  so the caller has to say so loudly.
 *   'unprotected'  an entry was added and git still doesn't ignore the file
 *                  (a later `!.env` rule), or the entry couldn't be written.
 *   'no-git'       not a git repository, or no git: nothing to commit to.
 */
export function keepEnvOutOfGit(envFile) {
  const dir = path.dirname(envFile);
  const ignored = isGitIgnored(envFile, dir);
  if (ignored === null) return { state: 'no-git' };
  if (ignored) return { state: 'ignored' };
  if (isTracked(envFile, dir)) return { state: 'tracked' };

  const root = getGitRoot() || findGitRoot(dir);
  const gitignore = nearestGitignore(dir, root);
  const rel = path.relative(path.dirname(gitignore), envFile).split(path.sep).join('/');
  // A bare name (`.env`) is the entry everyone expects to see. A nested file
  // listed from higher up is anchored, so it ignores that file and no other.
  const entry = rel.includes('/') ? `/${rel}` : rel;
  const shown = path.relative(root, gitignore).split(path.sep).join('/') || '.gitignore';
  try {
    const existing = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, 'utf8') : '';
    const gap = existing && !existing.endsWith('\n') ? '\n' : '';
    safeAppendFileSync(gitignore, `${gap}${existing ? '\n' : ''}# Holds RESTLESS_KEY. Added by npx restless.\n${entry}\n`);
  } catch {
    return { state: 'unprotected' };
  }
  return isGitIgnored(envFile, dir) ? { state: 'added', gitignore: shown } : { state: 'unprotected', gitignore: shown };
}

function isTracked(file, cwd) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', file], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

/** The closest `.gitignore` at or above `dir`, or the one at the repo root (which may not exist yet). */
function nearestGitignore(dir, root) {
  const top = path.resolve(root);
  let at = path.resolve(dir);
  while (true) {
    const candidate = path.join(at, '.gitignore');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(at);
    if (at === top || parent === at || !(parent === top || parent.startsWith(top + path.sep))) break;
    at = parent;
  }
  return path.join(top, '.gitignore');
}
