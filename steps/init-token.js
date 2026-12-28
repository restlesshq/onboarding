import { dim, green, red } from '../lib/ui.js';
import { CLI_NAME, SITE_URL } from '../lib/config.js';
import {
  DONE_LINE, ONBOARDING_URL, openSession, resumeSession, saveSessionToken, clearSessionToken,
  endpointFraction, claimThroughSession, OWNED_LINE,
} from '../lib/onboarding-session.js';
import * as debug from '../lib/debug.js';

/**
 * `restless init <token>`: what the entry point needs to run the full setup
 * for the dashboard's onboarding session. `init:oas <token>` has its own file
 * (`steps/init-oas.js`); the session itself is `lib/onboarding-session.js`.
 *
 * Kept out of `bin/restless.js` so the token's handling reads in one place.
 */

/**
 * Open the session for the token on the command line, or exit. The first post
 * is the token check and it happens before any work: a token the server no
 * longer knows can't claim a project, so there is no point finding that out
 * at the end.
 */
export async function openOnboardingOrExit(token) {
  const session = openSession({ token, failOnExit: true });
  const checked = await session.check();
  debug.log('onboarding.token-check', { ok: checked.ok, status: checked.status });
  if (checked.expired) {
    console.log('');
    console.log(red(`  ✗ This command has expired. Get a new one at ${ONBOARDING_URL}`));
    console.log('');
    // The user's to fix, with a new command. Not a failed setup worth a log.
    debug.skipReport('onboarding: expired token');
    await debug.flushAndExit(1);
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
  const kept = session ? saveSessionToken(rootDir, token) : false;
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
    return { setupKey: claim.setupKey || setupKey };
  }

  if (asJson) {
    console.log(JSON.stringify({
      ok: true, claimed: true, message: DONE_LINE, url: `${SITE_URL}/api/${claim.slug}`,
      projectSlug: claim.slug, projectId, uploads: artifacts,
    }, null, 2));
  } else {
    console.log('');
    console.log(`  ${green('✓')} Uploaded your OpenAPI spec${artifacts.endpoints ? dim(` (${artifacts.endpoints} endpoints)`) : ''}.`);
    console.log(`  ${green('✓')} Connected to the account that started this setup. Nothing to open.`);
    printDone(claim.slug);
  }
  return { exitCode: 0 };
}
