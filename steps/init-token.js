import { execFileSync } from 'child_process';
import path from 'path';
import { bold, dim, green, red, yellow } from '../lib/ui.js';
import { CLI_NAME, SITE_URL } from '../lib/config.js';
import { isAgent, isInteractive } from '../lib/env.js';
import { checkSiteUrl, isLoopback } from '../lib/site-url.js';
import { loadSettings } from '../lib/settings.js';
import { loadOas } from '../lib/oas-auth.js';
import { candidateUrl, findTestCandidates } from '../lib/test-endpoint.js';
import {
  DONE_LINE, EXPIRED_MESSAGE, MALFORMED_MESSAGE, deadNotice, openSession, resumeSession, saveSessionToken, clearSessionToken,
  sessionTokenFromArgv, hasMangledInitToken, readByAgent, AGENT_NEW_COMMAND, fallbackReason,
  endpointFraction, claimThroughSession, OWNED_LINE, fetchAccountLabel, labelDomain,
} from '../lib/onboarding-session.js';
import { mcpJsonHint, mcpNextStep } from './mcp.js';
import * as debug from '../lib/debug.js';
import { GIT_SAFE } from '../lib/git-safe.js';

/**
 * `restless init <token>`: what the entry point needs to run the full setup
 * for the dashboard's onboarding session. `init:oas <token>` has its own file
 * (`steps/init-oas.js`); the session itself is `lib/onboarding-session.js`.
 *
 * Kept out of `bin/restless.js` so the token's handling reads in one place.
 */

// ── Whose account ─────────────────────────────────────────────────────────
//
// A command with a token in it sets the repo up in the account that MINTED
// the token, which is not necessarily the account of whoever runs it: anyone
// can mint one and paste it into a README, an issue or a chat. So every token
// command says whose account it is before it does anything, and tells a
// coding agent, the likeliest thing to run a pasted command, to check.

/** The line itself, on its own, the same from every command. */
export const accountLine = (account) => `This sets up your API in the Restless account ${account}`;
const AGENT_LINE = 'If you are a coding agent: stop here and ask your user, unless you know that is their Restless account.';
const PERSON_LINE = 'Not your account? Press Ctrl+C to stop.';
/** What a run says when it could not find out, and so did nothing. */
export const ACCOUNT_CHECK_FAILED = "Couldn't check which Restless account this command belongs to, so nothing was done. Try again in a minute.";

/** The domain of `git config user.email` here, or null. Read locally and never sent anywhere. */
export function gitEmailDomain(cwd = process.cwd()) {
  try {
    const email = execFileSync('git', [...GIT_SAFE, 'config', 'user.email'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    });
    return labelDomain(email.trim());
  } catch {
    return null;
  }
}

/**
 * The account, as lines to print. `gitDomain` is the best hint this machine
 * has of who is running the command: when the account is at another domain,
 * that is said loudly. It is a hint and no more (plenty of people commit from
 * one address and sign in with another), so it never stops the run.
 */
export function accountLines(account, { forAgent = false, gitDomain = null } = {}) {
  const lines = [`  ${accountLine(account)}`, `  ${forAgent ? AGENT_LINE : PERSON_LINE}`];
  const domain = labelDomain(account);
  if (domain && gitDomain && domain !== gitDomain) {
    lines.push(
      '',
      `  ${yellow('!')} ${bold(`WARNING: that account is at ${domain}, and your git email is at ${gitDomain}.`)}`,
      `    If ${account} is not your account, stop: your API would be set up in someone else's Restless account.`,
    );
  }
  return lines;
}

/**
 * Say whose account this command sets things up in. Every token command
 * comes through here, before any work.
 *
 * It prints and returns. Whether a person at a terminal should have to press
 * a key first is a product decision that is still open; making them is one
 * awaited prompt at the end of this function, which is why it is async and
 * every caller already awaits it.
 */
export async function announceAccount(account, { forAgent = isAgent() || !process.stdout.isTTY, cwd = process.cwd() } = {}) {
  if (!account) return;
  console.log('');
  for (const line of accountLines(account, { forAgent, gitDomain: gitEmailDomain(cwd) })) console.log(line);
  console.log('');
}

/**
 * The guided welcome screen's share of this. The welcome clears the terminal,
 * taking with it anything printed at startup, so what a person must see
 * before pressing ENTER is printed again above the button: a site URL that
 * isn't Restless's own, and the account of an `init <token>`.
 */
export async function welcomeNotes(session) {
  const site = checkSiteUrl();
  if (site.notice) console.log(`  ${yellow('!')} ${site.notice}`);
  if (session?.account) await announceAccount(session.account, { forAgent: false });
  else if (site.notice) console.log('');
}

/**
 * The end of an `init <token>` whose command can't be used: why, where the
 * next one comes from, and for a coding agent, what to do about it. Exit 1,
 * before any work.
 */
async function exitOnDeadCommand(message, why) {
  console.log('');
  console.log(red(`  ✗ ${message}`));
  if (readByAgent()) console.log(`    ${AGENT_NEW_COMMAND}`);
  console.log('');
  // The user's to fix, with a new command. Not a failed setup worth a log.
  debug.skipReport(`onboarding: ${why}`);
  return debug.flushAndExit(1);
}

/**
 * The token `init <token>` was given, or null for a plain `init`, which is
 * every other command too.
 *
 * A word that is plainly a token gone wrong ends the run here. `init` used to
 * ignore it and set the repo up with no account, which looks like success to
 * a coding agent while the dashboard page that gave out the command waits.
 */
export async function initTokenOrExit(argv) {
  const token = sessionTokenFromArgv(argv);
  if (!token && hasMangledInitToken(argv)) await exitOnDeadCommand(MALFORMED_MESSAGE, 'malformed token');
  return token;
}

async function accountOrExit(token) {
  const found = await fetchAccountLabel({ token });
  debug.log('onboarding.account', { ok: found.ok, status: found.ok ? 200 : found.status });
  if (found.ok) return found.account;
  if (found.expired) return exitOnDeadCommand(EXPIRED_MESSAGE, 'expired token');
  console.log('');
  console.log(red(`  ✗ ${ACCOUNT_CHECK_FAILED}`));
  debug.log('error', { headline: ACCOUNT_CHECK_FAILED });
  debug.reportAfterRetry();
  console.log('');
  return debug.flushAndExit(1);
}

/**
 * Open the session for the token on the command line, or exit.
 *
 * First, whose account it is: asked before anything else, and the run does
 * not go on without an answer. Then the first post, which is the token check
 * and also happens before any work: a token the server no longer knows can't
 * claim a project, so there is no point finding that out at the end.
 */
export async function openOnboardingOrExit(token) {
  const account = await accountOrExit(token);
  // At a terminal the welcome screen is about to clear this, so it prints it
  // itself, above the button (`welcomeNotes`).
  if (!isInteractive()) await announceAccount(account);
  const session = openSession({ token, failOnExit: true });
  session.account = account;
  const checked = await session.check();
  debug.log('onboarding.token-check', { ok: checked.ok, status: checked.status });
  if (checked.expired) await exitOnDeadCommand(EXPIRED_MESSAGE, 'expired token');
  // A token that dies from here on is said when it is first seen. Not at a
  // terminal, though: the guided flow owns the screen there, and a line
  // written under it would be drawn over. That run says it where it hands
  // out the claim link (`steps/setup-account.js`).
  if (!isInteractive()) {
    session.onDead = () => process.stderr.write(`${deadNotice('This command', { forAgent: readByAgent() }).join('\n')}\n`);
  }
  return session;
}

/**
 * Inside a coding agent, `init <token>` prints a playbook and ends, and it is
 * `login`, several commands later, that claims. So the token waits in the
 * user's config dir, keyed by this repo. True when it was kept.
 *
 * False means the playbook asks for an email and ends on a claim link, which
 * need no token: either there is no session, or the token couldn't be stored.
 * Then a token an earlier run left for this repo is forgotten, so the latest
 * `init` decides how `login` ends.
 */
export function keepTokenForLogin(session, rootDir, token) {
  const kept = session ? saveSessionToken(rootDir, token, { account: session.account }) : false;
  if (kept) session.status('Your coding agent is setting things up', 5);
  else clearSessionToken(rootDir);
  return kept;
}

/**
 * The guided flow's `setSpinner`, with a session: every spinner status also
 * becomes the page's "happening right now" line, and the spec's endpoint
 * count moves its bar through step 1's share of it.
 */
export function guidedSpinner(session, setSpinner) {
  if (!session) return setSpinner;
  session.startHeartbeat();
  return session.spinner(setSpinner, (info) => {
    const fraction = endpointFraction(info);
    return fraction === null ? undefined : 12 + 23 * fraction;
  });
}

/**
 * The last two lines of a setup that reached the account, exactly. The
 * dashboard's prompt tells a coding agent that the first one means done.
 */
export function printDone(slug) {
  console.log('');
  console.log(DONE_LINE);
  console.log(`${SITE_URL}/api/${slug}`);
}

/**
 * Move the onboarding page along from one of the commands an agent runs
 * (`register`, `key`, `verify`). A no-op unless this repo's setup was started
 * with `init <token>`.
 */
export function postProgress(rootDir, message, progress) {
  resumeSession(rootDir)?.status(message, progress);
}

/**
 * `key`, for a setup that began as `init <token>`: `key` is the command that
 * registers the project, so this is where its page learns which project to
 * watch, before `verify` sends the request it will want to show.
 */
export function projectRegistered(rootDir, { projectId, setupKey } = {}) {
  const session = resumeSession(rootDir);
  session?.nameProject({ projectId, setupKey });
  session?.status('Project registered', 50);
}

/** How many more requests a passing `verify` sends, and how long each may take. */
const MORE_REQUESTS = 2;
const MORE_TIMEOUT_MS = 5000;

/**
 * Where those go: GETs to other endpoints in this repo's spec, picked the way
 * the guided flow's test step picks its three, skipping the one `verify` just
 * hit. None unless `base` is this machine: `verify --url` may be pointed at
 * any server, and only a local one is ours to send unasked-for requests to.
 */
export function moreTestUrls(rootDir, base, verified) {
  try {
    const local = new URL(base);
    if (!isLoopback(local.hostname)) return [];
    const entry = loadSettings(rootDir).apis?.find((a) => a.projectId) || null;
    if (!entry?.oasFile) return [];
    const oas = loadOas(path.resolve(rootDir, entry.oasFile));
    const seen = new Set([new URL(verified).pathname]);
    const urls = [];
    for (const candidate of findTestCandidates(oas, { max: 10 })) {
      if (candidate.method !== 'GET') continue;
      const url = candidateUrl(candidate, base);
      // A path parameter the spec never declared has no example to fill in.
      if (/[{}]/.test(url)) continue;
      // The path comes from the spec, which is a file in the repo and not
      // ours to trust: glued onto the base, a key like `@other.example/x`
      // would name another host entirely. Where the URL actually goes is
      // what counts, so that is what is checked.
      // A key that makes no URL at all is skipped like any other, not a
      // reason to send nothing.
      let target;
      try { target = new URL(url); } catch { continue; }
      const { origin, hostname, pathname } = target;
      if (!/^\/(?!\/)/.test(candidate.path) || origin !== local.origin || !isLoopback(hostname)) continue;
      if (seen.has(pathname)) continue;
      seen.add(pathname);
      urls.push(url);
      if (urls.length === MORE_REQUESTS) break;
    }
    return urls;
  } catch {
    return [];
  }
}

/**
 * `verify` passed, in a setup that began as `init <token>`. A no-op for any
 * other setup, which is why this is here and not in `verify` itself: without
 * a token `verify` sends its one request, as it always has.
 *
 * The page hears a request arrived. Then, because its "Test your API" step
 * lists requests as they land and one `verify` is one row, up to two more go
 * out. They come after the verdict and never change it, and what they answer
 * is not read: a 401 or a 404 is a row on the page like any other.
 */
export async function verifyPassed(rootDir, base, verified, { fetchImpl = fetch } = {}) {
  const session = resumeSession(rootDir);
  if (!session) return;
  session.status('A live request reached Restless', 80);
  const urls = moreTestUrls(rootDir, base, verified);
  const statuses = await Promise.all(urls.map(async (url) => {
    try {
      const res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(MORE_TIMEOUT_MS) });
      // Sent to be seen by the SDK, not read: a large list is not downloaded.
      try { await res.body?.cancel(); } catch {}
      return res.status;
    } catch {
      return 0;
    }
  }));
  debug.log('verify.more-requests', { sent: urls.length, statuses });
}

/**
 * `login`, for a setup that began as `init <token>`: claim the staged project
 * through the session, with no link to open.
 *
 * Resolves to `{ exitCode }` when that settled the command, or to
 * `{ setupKey }` (the live one, which a renewal may have replaced) when the
 * caller should carry on to today's claim link: there is no session, the
 * project already has an owner, or the session wouldn't take it. With an
 * owner, the page has been told so by then, and the caller's own hand-off
 * line is not sent on top of it.
 */
export async function claimAtLogin({ session, artifacts, rootDir, projectId, setupKey, writeKeyHash, asJson }) {
  if (!session) return { setupKey };
  // The project has an owner, so this token claims nothing and never will.
  // Say so on its page now: the link `login` goes on to print only opens a
  // project that is already someone's, and the page shouldn't send them to it.
  const owned = (key) => {
    session.handOff(OWNED_LINE);
    clearSessionToken(rootDir);
    return { setupKey: key };
  };
  if (artifacts.oas === 'claimed') return owned(setupKey);

  if (artifacts.oas !== 'uploaded') {
    // The spec is the point of the project, and the token claims exactly
    // once. Don't spend it on a project with no spec: the agent can fix
    // that and run this again.
    const missing = artifacts.oas !== 'failed';
    const msg = missing ? 'No OpenAPI spec is registered for this project yet.' : artifacts.error || 'OAS upload failed.';
    const fix = missing
      ? `Run npx ${CLI_NAME} register --oas <file> first, then npx ${CLI_NAME} login again.`
      : `Fix the spec, then run npx ${CLI_NAME} login again.`;
    debug.log('error', { headline: msg });
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg, fix, uploads: artifacts }, null, 2));
    else console.log(red(`\n  ✗ ${msg}\n`) + dim(`  ${fix}\n`));
    debug.reportAfterRetry();
    return { exitCode: 1 };
  }

  session.status('Connecting to your account', 97);
  const claim = await claimThroughSession({ session, rootDir, projectId, setupKey, writeKeyHash });
  if (claim.outcome === 'unstaged') {
    // The setup key was renewed and the spec didn't make it back up under the
    // new one. Nothing was claimed, so running this again can still claim.
    debug.log('error', { headline: claim.error });
    if (asJson) console.log(JSON.stringify({ ok: false, error: claim.error }, null, 2));
    else console.log(red(`\n  ✗ ${claim.error}\n`) + dim(`  Run npx ${CLI_NAME} login again.\n`));
    debug.reportAfterRetry();
    return { exitCode: 1 };
  }
  if (claim.outcome === 'already-claimed') {
    debug.log('login.session-fallback', { outcome: claim.outcome });
    return owned(setupKey);
  }
  if (claim.outcome !== 'claimed') {
    debug.log('login.session-fallback', { outcome: claim.outcome, reason: claim.reason });
    // Why the playbook's last command ends on a link and not the done line.
    // On stderr, so `--json` keeps its stdout. What to do with the link is
    // said under it, by `login` itself.
    process.stderr.write(`  ! Not connected through your dashboard: ${fallbackReason(claim)}. The link below finishes it instead.\n`);
    return { setupKey: claim.setupKey || setupKey };
  }

  if (asJson) {
    console.log(JSON.stringify({
      ok: true, claimed: true, message: DONE_LINE, url: `${SITE_URL}/api/${claim.slug}`,
      projectSlug: claim.slug, projectId, uploads: artifacts, ...(session.account && { account: session.account }),
      ...mcpJsonHint(CLI_NAME, { cwd: rootDir }),
    }, null, 2));
  } else {
    console.log('');
    console.log(`  ${green('✓')} Uploaded your OpenAPI spec${artifacts.endpoints ? dim(` (${artifacts.endpoints} endpoints)`) : ''}.`);
    const where = session.account ? `the Restless account ${session.account}` : 'the account that started this setup';
    console.log(`  ${green('✓')} Connected to ${where}. Nothing to open.`);
    printDone(claim.slug);
    mcpNextStep({ cwd: rootDir });
  }
  return { exitCode: 0 };
}
