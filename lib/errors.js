import { red, dim } from './ui.js';
import { getActivePlan } from './runner.js';
import * as debug from './debug.js';
import * as telemetry from './telemetry.js';
import { helpLines, holdHelpForOffer } from './bug-report.js';

// Told about every reported error, before it is printed. A run with a live
// onboarding session uses this to show the failure on the dashboard page too,
// without every raise site having to know a session exists.
const errorListeners = [];

export function onReportedError(listener) {
  if (typeof listener === 'function') errorListeners.push(listener);
}

/**
 * Print a two-part error block: the specific failure on top, then a
 * consistent "we can help, book a call" fallback underneath. Every
 * surface that bails out of setup should funnel through this so users
 * never hit a dead end.
 *
 * `details` is an optional array of extra context lines to print dimmed
 * between the headline and the Calendly link (e.g. HTTP status, URL).
 * `help: false` leaves the Calendly link off, for a caller that prints it
 * later itself (`fatalError` hands it to the bug-report offer).
 *
 * Also paints whatever step/sub-step is currently active red, so the
 * plan at the top of the screen visually reflects where we died.
 */
export function reportError(headline, details = [], { help = true } = {}) {
  debug.log('error', { headline, details });
  for (const listener of errorListeners) {
    try { listener({ headline, details }); } catch {}
  }

  const plan = getActivePlan();

  // Telemetry gets a CODE and the step, never the headline or details -
  // both interpolate HTTP statuses, URLs, server text, and occasionally the
  // user's own input. Until raise sites pass a code of their own, every
  // failure files under `unknown`, which still answers the question this
  // funnel exists for: which step do runs die in.
  telemetry.recordError('unknown', plan?.activeStepIndex?.());
  if (plan) {
    plan.markActiveFailed();
    // Pin the error block inside the rendered frame so a late spinner tick
    // or message update can't wipe it. Without this, errors flashed and
    // disappeared when render() ran again with `\x1b[H\x1b[J` (clear).
    const lines = [
      `  ${red('✗')} ${headline}`,
    ];
    for (const line of details) {
      lines.push(`    ${dim(line)}`);
    }
    if (help) lines.push('', ...helpLines());
    plan.setError(lines);
    return;
  }

  // No active plan (early bootstrap, helper scripts) - fall back to plain
  // console.log; nothing else is owning the screen so it sticks.
  console.log('');
  console.log(`  ${red('✗')} ${headline}`);
  for (const line of details) {
    console.log(`    ${dim(line)}`);
  }
  if (help) {
    console.log('');
    for (const line of helpLines()) console.log(line);
  }
  console.log('');
}

/**
 * Sentinel thrown by `fatalError`. Top-level handlers in `bin/restless.js`
 * recognize this and exit cleanly without re-reporting (the error block
 * has already been pinned to the screen by `reportError`).
 */
export const FATAL_EXIT = Symbol.for('@restless/api/fatal-exit');
export class FatalExit extends Error {
  constructor(headline) {
    super(`fatal: ${headline}`);
    this.name = 'FatalExit';
    this[FATAL_EXIT] = true;
  }
}
export function isFatalExit(err) {
  return !!(err && err[FATAL_EXIT] === true);
}

const AGENT_SIGN_IN = {
  claude: { label: 'Claude Code', fix: 'Run `claude` and sign in with `/login` (or set ANTHROPIC_API_KEY),' },
  codex: { label: 'Codex', fix: 'Run `codex login` (or set OPENAI_API_KEY),' },
};

/**
 * The agent can't authenticate, so every AI step would fail the same way.
 * Providers throw it; `runAI` turns it into a fatal exit.
 */
export class AgentAuthError extends Error {
  constructor(agent, said = '') {
    const { label, fix } = AGENT_SIGN_IN[agent] || AGENT_SIGN_IN.claude;
    super(`${label} isn't logged in.`);
    this.name = 'AgentAuthError';
    this.headline = this.message;
    this.details = [
      ...(said ? [`${label} said: ${said}`] : []),
      fix,
      'then run this command again.',
    ];
  }
}

/**
 * Same as reportError, but **halts the calling stack** and exits the
 * process afterward. Throws a `FatalExit` synchronously so anything after
 * the call (more prompts, more steps) never runs - the previous design
 * called `debug.flushAndExit` without `await`, and the synchronous caller
 * kept going, which is how we ended up showing prompts after a failure.
 *
 * Use for unrecoverable failures that block the rest of setup.
 */
export function fatalError(headline, details = []) {
  // The run ends here, so a bug-report offer follows: it goes above the
  // "Stuck?" call link, which the offer prints once it's done.
  reportError(headline, details, { help: !holdHelpForOffer() });
  // Kick off the async exit (it awaits a debug upload up to 5s, then
  // process.exit). Fire-and-forget; the throw below is what guarantees
  // the immediate stack stops.
  debug.flushAndExit(1).catch(() => {});
  throw new FatalExit(headline);
}
