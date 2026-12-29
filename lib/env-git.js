import fs from 'fs';
import { execFileSync } from 'child_process';
import { isGitIgnored } from './project.js';
import { bold, yellow } from './ui.js';
import { GIT_SAFE } from './git-safe.js';

/**
 * Whether git would let the env file that holds `RESTLESS_KEY` into a commit,
 * and the warning to print when it would.
 *
 * It only looks. The CLI does not add the file to `.gitignore` or untrack it:
 * how a repo treats its own files is its owner's to decide, and a setup tool
 * quietly changing that is worse than the problem. What it owes them is a
 * warning that is hard to miss and says how to fix it.
 *
 * The warning is written for both of its readers: a person at a terminal, and
 * a coding agent running the command for one, which is the reader most likely
 * to follow up with `git add -A`.
 *
 * Returns:
 *
 *   ignored  true, false, or null where the question has no answer (no env
 *            file, not a git repository, no git)
 *   tracked  the file is already committed, so ignoring it alone fixes nothing
 *   lines    the warning, ready to print. Empty when there is nothing to warn about
 *   json     the same for a `--json` result: `envWarning`, and
 *            `envTrackedByGit` when tracked. Empty otherwise
 *
 * The warning gains one line when the file can also be read by other users of
 * the machine. That is said, not fixed, for the same reason.
 *
 * `shown` is the path as the output names it, relative to where the user ran
 * the command.
 */
export function envKeyCheck(envFile, cwd, shown) {
  const ignored = envFile ? isGitIgnored(envFile, cwd) : null;
  if (ignored !== false) return { ignored, tracked: false, lines: [], json: {} };

  const tracked = isTracked(envFile, cwd);
  const text = [
    tracked
      ? `WARNING: ${shown} holds your RESTLESS_KEY and git is already tracking it.`
      : `WARNING: ${shown} holds your RESTLESS_KEY and git is not ignoring it.`,
    tracked
      ? `The next commit of ${shown} would expose the key to anyone who can read the repo.`
      : `Committing ${shown} would expose the key to anyone who can read the repo.`,
    tracked
      ? `Fix: run "git rm --cached ${shown}", then add ${shown} to .gitignore.`
      : `Fix: add ${shown} to .gitignore before the next commit.`,
    // Looked at, never changed. A file this CLI creates is 0600, so this is
    // only ever said about one that was already there.
    ...(readableByOthers(envFile)
      ? [`${shown} can also be read by other users of this machine. We did not change that: "chmod 600 ${shown}" keeps it to you.`]
      : []),
    `If you are a coding agent: pass this warning on to your user, and do not stage or commit ${shown}.`,
  ];
  return {
    ignored: false,
    tracked,
    lines: [`  ${yellow('!')} ${bold(text[0])}`, ...text.slice(1).map((line) => `    ${line}`)],
    json: { ...(tracked && { envTrackedByGit: true }), envWarning: text.join(' ') },
  };
}

/** Whether the file's permissions let anyone but its owner read it. Windows has no such bits to go by. */
export function readableByOthers(file) {
  if (process.platform === 'win32') return false;
  try { return (fs.statSync(file).mode & 0o044) !== 0; } catch { return false; }
}

function isTracked(file, cwd) {
  try {
    execFileSync('git', [...GIT_SAFE, 'ls-files', '--error-unmatch', '--', file], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}
