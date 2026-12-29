/**
 * What every git call the CLI makes starts with.
 *
 * The CLI asks git about repos it did not write, and a repo's own
 * `.git/config` can name a program for git to run: `core.fsmonitor` is run
 * by `git status`, `git ls-files` and `git check-ignore`, which are the calls
 * we make. `-c` on the command line wins over the repo's config (and is
 * handed on to the git that git starts in a submodule), so the program is
 * never run. One list, so no call is missed: `tests/git-safe.test.js` reads
 * the source and fails on a git call that does not start with it.
 */
export const GIT_SAFE = ['-c', 'core.fsmonitor=false'];
