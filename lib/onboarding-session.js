/**
 * The dashboard's onboarding session, driven from the CLI.
 *
 * The onboarding page shows a signed-in user a command with a token in it:
 * `npx restless init:oas <token>` or `npx restless init <token>`. With that
 * token the CLI can do two things it otherwise can't: post progress that the
 * page shows live, and claim the project straight into that user's account,
 * with no sign-in, no email question and no claim link.
 *
 * THE TOKEN IS A SECRET. It is single use and short lived, but until it is
 * spent it claims a project into someone's account. So it only ever travels
 * in a request body (never a URL), it is scrubbed from the debug log
 * (`debug.addSecret`), it never reaches telemetry (which reads flag names
 * only), and it is never written inside the repo: between the commands of an
 * agent-driven setup it lives in the user's own config dir, mode 0600.
 *
 * WHAT A PROGRESS POST MAY SAY. The CLI promises "Your code is never seen by
 * Restless", and a progress line is something Restless sees. Every message is
 * a phase name, a count, or the spec's repo-relative path. `activityFromSpinner`
 * is the one place a spinner status becomes a post, and it drops the detail
 * line outright (that is where file paths and shell commands live) unless it
 * is a bare count. `safeLine` then scrubs whatever is about to be sent anyway.
 *
 * Nothing here may slow down, block or fail a run. Posts are fire and forget
 * with a short timeout, and the work never awaits one.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { isAgent } from './env.js';
import { SITE_URL, CLI_NAME } from './config.js';
import { initSubcommand } from './args.js';
import { configDir } from './user-config.js';
import { renewAndRestage } from './project-init.js';
import { onReportedError } from './errors.js';
import * as debug from './debug.js';
import { cleanText, slugForUrl } from './clean-text.js';

export const TOKEN_RE = /^[a-f0-9]{32}$/;

/**
 * Printed on its own line when the project is in the user's account. The
 * dashboard's prompt tells coding agents that this exact line means done, so
 * it is a contract with the app, not copy: do not reword it.
 */
export const DONE_LINE = 'Your API is in Restless';

/**
 * Why the server stops knowing a token, in the words every message about it
 * uses. It answers the same `404` for all three, so the CLI can't say which:
 * the token aged out, the page minted a new command in its place, or a run
 * already spent it.
 */
const DEAD_WORDS = 'expired, was replaced, or was already used';

/** Where an expired or spent command sends the user for a new one. */
export const ONBOARDING_URL = `${SITE_URL}/onboarding`;

/** What a run says, before any work, to a command the server no longer knows. */
export const EXPIRED_MESSAGE = `This command no longer works: it ${DEAD_WORDS}. Get a new one at ${ONBOARDING_URL}`;

/** What a run says to a command whose token is not a token at all. */
export const MALFORMED_MESSAGE = `That isn't a token from your dashboard (32 characters, 0-9 and a-f). Copy the whole command again from ${ONBOARDING_URL}`;

// A coding agent is the likeliest thing to be reading these messages, and
// left to itself it does one of two wrong things with a dead command: runs it
// again, or does the setup some other way and reports success. So each
// message that ends a run, or changes how it ends, says what to do instead.

/** Nobody at a terminal: a coding agent, or a pipe someone will read later. */
export const readByAgent = () => isAgent() || !process.stdout.isTTY;

/** After a command that can't be used at all: only a new one will do. */
export const AGENT_NEW_COMMAND = `If you are a coding agent: do not run this command again, and do not do the setup another way. Ask your user to open ${ONBOARDING_URL} and copy a new command.`;
/** Beside a claim link: the work is done, and the link is the last step. */
export const AGENT_GIVE_LINK = 'If you are a coding agent: do not run this command again. Give the link below to your user to open, as the last line of your summary: it connects the project to their account.';

/**
 * What a run prints the moment it learns, mid-setup, that its token died:
 * until then the only sign was a claim link where the done line should be,
 * at the very end. The next step here is that link, not a new command: the
 * work so far stands. `what` names the token's command ("This command" for
 * the run that carries it, something longer for a later command of the same
 * setup), `link` is where the claim link will come from, and `forAgent` adds
 * what a coding agent should do about it.
 */
export function deadNotice(what = 'This command', { forAgent = false, link = 'this run' } = {}) {
  const later = link !== 'this run';
  return [
    `  ! ${what} no longer works (it ${DEAD_WORDS}), so your dashboard has stopped following this setup.`,
    `    Nothing is lost: setup carries on, and ${link} ends with a link to open that connects the project to your account.`,
    ...(forAgent ? [
      later
        ? `    If you are a coding agent: carry on with the remaining steps, and do not run init again. Give the link ${link} prints to your user to open.`
        : '    If you are a coding agent: let this run finish, and do not start it again. Give the link it ends with to your user to open.',
    ] : []),
  ];
}

/** Why the session couldn't take a claim, for whoever reads the terminal. */
export function fallbackReason({ status } = {}) {
  if (status === 404) return `this command ${DEAD_WORDS}`;
  if (status === 409) return 'this command was already used for another project';
  return "we couldn't reach your dashboard session";
}

const EVENTS_URL = `${SITE_URL}/api/onboarding/session/events`;
const CLAIM_URL = `${SITE_URL}/api/onboarding/session/claim`;
const PROJECT_URL = `${SITE_URL}/api/onboarding/session/project`;
const ACCOUNT_URL = `${SITE_URL}/api/onboarding/session/account`;

/** Fire-and-forget budget for a progress post. */
const POST_TIMEOUT_MS = 2000;
/** The first post is the token check, and the run waits on its answer. */
const CHECK_TIMEOUT_MS = 10_000;
// The claim embeds every endpoint before it answers: 11 seconds for seven of
// them, so a large spec takes a while. A claim that outlasts this is sent
// again (see `claim`), which the server answers once the first goes through.
const CLAIM_TIMEOUT_MS = 60_000;
const HEARTBEAT_MS = 3000;
/** How fast progress creeps toward a phase's ceiling: about two thirds of the way in this long. */
const CREEP_MS = 45_000;
/** What the page is told when the claim link takes over from the session. */
export const HANDOFF_LINE = 'Open the link in your terminal to finish';
/** What the page is told when the project turns out to have an owner already, so this token claims nothing. */
export const OWNED_LINE = 'This project is already in a Restless account';
/** How long an exit waits for the last posts. */
const FLUSH_MS = 2500;
/** The server's own hard stop: a token is dead six hours after it was minted. */
const STORED_TOKEN_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** `message` is cut at 500 characters server side; cut it here first. */
const MAX_MESSAGE = 500;

// ── Finding the token ─────────────────────────────────────────────────────

/** Flags whose next argument is their value, so it is never read as the token. */
const VALUE_FLAGS = new Set(['--api', '--agent', '--dir', '--base-url']);

/** Arguments that are neither a flag nor a flag's value. */
export function positionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string') continue;
    if (arg.startsWith('-')) {
      if (VALUE_FLAGS.has(arg) && args[i + 1] && !args[i + 1].startsWith('-')) i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * The onboarding token in `args` (argv after the command), or null.
 *
 * Found anywhere, not at a fixed index: `init:oas --json <token>` has to work,
 * and a coding agent re-typing the command will reorder it.
 */
export function findSessionToken(args) {
  return positionals(args).find((arg) => TOKEN_RE.test(arg)) || null;
}

const INIT_WORDS = ['init', 'setup', 'supercharge'];

/** The token for whichever command argv names: `init:oas`, or bare `init`. */
export function sessionTokenFromArgv(argv) {
  const sub = initSubcommand(argv, ['oas']);
  if (sub) return findSessionToken(sub.rest);
  if (INIT_WORDS.includes(argv[2])) return findSessionToken(argv.slice(3));
  return null;
}

/** Hex and nothing else: what a token, or a piece of one, looks like wherever it was typed. */
const TOKEN_PIECE_RE = /^[0-9a-f]{6,}$/i;
/** `init <word>` forms that name another command, so the word is no token. */
const OTHER_INIT_COMMANDS = ['cli', 'events'];

/**
 * What argv holds that must not reach the debug log, which stores argv.
 *
 * Everything in the token's position, whatever its shape: `init:oas` and a
 * bare `init` take no other positional argument, so a mistyped, cut-short or
 * padded token is still most of a secret, and four characters of one are
 * four characters too many. Also any run of hex that landed after a flag
 * (`--api <token>`), where a token pasted in the wrong place ends up.
 *
 * `debug.init` replaces these arguments whole, however short they are.
 */
export function secretsFromArgv(argv) {
  let rest;
  const sub = initSubcommand(argv, ['oas']);
  if (sub) rest = sub.rest;
  else if (INIT_WORDS.includes(argv[2]) && !OTHER_INIT_COMMANDS.includes(argv[3])) rest = argv.slice(3);
  else return [];
  const hexFlagValues = rest.filter((arg) => typeof arg === 'string' && !arg.startsWith('-') && TOKEN_PIECE_RE.test(arg));
  return [...new Set([...positionals(rest), ...hexFlagValues])];
}

/** A dozen hex characters in a row: nothing else typed after `init` looks like that. */
const MANGLED_TOKEN_RE = /[0-9a-f]{12,}/i;

/**
 * True when a bare `init` was given something that is plainly meant to be a
 * dashboard token and isn't one: cut short, padded, upper-cased, or with
 * punctuation from a copy and paste stuck to it.
 *
 * `init` used to ignore such a word and run as if nothing had been typed,
 * which sets the repo up with no account while the dashboard page that gave
 * out the command waits for a run that will never reach it.
 */
export function hasMangledInitToken(argv) {
  if (!INIT_WORDS.includes(argv[2]) || [...OTHER_INIT_COMMANDS, 'oas'].includes(argv[3])) return false;
  const words = positionals(argv.slice(3));
  return !words.some((word) => TOKEN_RE.test(word)) && words.some((word) => MANGLED_TOKEN_RE.test(word));
}

// ── Whose account a token belongs to ──────────────────────────────────────

/**
 * The masked label of the account that minted `token` ("g***@example.com").
 *
 * Asked before anything else, the `Started` post included. Anyone can mint a
 * command in their own account and get someone else, or their coding agent,
 * to run it, and the API then lands in the minter's account. So the run says
 * whose account it is before it does any work, and does no work without
 * knowing. The call starts nothing and does not extend the token.
 *
 *   { ok: true, account }
 *   { ok: false, expired: true, status: 404 }  unknown, expired or used: the same as a dead token
 *   { ok: false, status }                      after one retry of a timeout, a 5xx or a 429
 */
export async function fetchAccountLabel({ token, fetchImpl = fetch, sleep = defaultSleep, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const once = async () => {
    try {
      const res = await fetchImpl(ACCOUNT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) {
        try { await res.arrayBuffer(); } catch {}
        return { ok: false, expired: true, status: 404 };
      }
      const data = await res.json().catch(() => ({}));
      const account = res.ok ? accountLabel(data?.account) : null;
      if (account) return { ok: true, account };
      // A 200 with no label to show is as good as no answer: don't go on without one.
      return { ok: false, status: res.status, retryable: res.status === 429 || res.status >= 500 };
    } catch {
      return { ok: false, status: 0, retryable: true };
    }
  };
  let result = await once();
  if (result.retryable) {
    await sleep(500);
    result = await once();
  }
  const { retryable, ...rest } = result;
  return rest;
}

/**
 * The label as it may be printed: one short run of printable characters. It
 * comes from the server and goes to a terminal, so nothing in it may move the
 * cursor, colour the line or start a new one.
 */
export function accountLabel(value) {
  if (typeof value !== 'string') return null;
  const label = value.replace(ANSI_RE, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  return label && label.length <= 120 && !/\s/.test(label) ? label : null;
}

/** The part after the `@`, lowercased, or null for a label that isn't an address. */
export function labelDomain(label) {
  const at = String(label || '').lastIndexOf('@');
  const domain = at === -1 ? '' : String(label).slice(at + 1).toLowerCase();
  return /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain) ? domain : null;
}

// ── What may be sent ──────────────────────────────────────────────────────

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
// An absolute path: unix, home-relative, or a Windows drive. Anchored to the
// start of a word so `https://…` and a repo-relative `.restless/openapi.json`
// pass through.
const ABSOLUTE_PATH_RE = /(^|[\s(='"`])(?:~?\/|[A-Za-z]:\\)[^\s'"`)]*/g;
const KEY_RE = /\b(?:rstlss|rdme|rk)_[A-Za-z0-9]{8,}/g;

/**
 * One line that is safe to post: no colour codes or control characters, no
 * token, no key, no absolute path, at most `MAX_MESSAGE` characters.
 *
 * Messages are built from fixed phrases, so this should never have anything
 * to do. It is here for the day one of them interpolates something it
 * shouldn't.
 */
export function safeLine(text, { token } = {}) {
  let out = String(text ?? '').replace(ANSI_RE, '');
  if (token) out = out.split(token).join('[token]');
  out = out
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(KEY_RE, '[key]')
    .replace(ABSOLUTE_PATH_RE, '$1[path]')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE - 1)}…` : out;
}

// A phase is a few plain words ("Reading files", "Writing your spec"). Every
// one in the codebase is a fixed string, and this keeps it that way from the
// outside: a phase carrying a path, a URL or a command becomes "Working".
const PLAIN_PHASE_RE = /^[A-Za-z][A-Za-z' ]{0,59}$/;
// The only details that are counts rather than tool calls.
const ENDPOINTS_RE = /^(\d+) of (\d+) endpoints$/;
const COUNT_DETAIL_RES = [ENDPOINTS_RE, /^\d+ routes? not yet in the spec$/];

/**
 * A spinner status (`'phase'` or `{ phase, detail }`) as an activity line, or
 * null for a cleared spinner.
 *
 * The detail is where the tool calls are (`Read /Users/…`, `Bash npm test`,
 * `Grep "apiKey"`), so it is dropped unless it is one of the bare counts above.
 */
export function activityFromSpinner(info) {
  const phase = typeof info === 'string' ? info : info?.phase;
  const detail = info && typeof info === 'object' ? info.detail : '';
  if (!phase && !detail) return null;
  const safePhase = PLAIN_PHASE_RE.test(phase || '') ? phase : 'Working';
  const count = COUNT_DETAIL_RES.some((re) => re.test(detail || '')) ? detail : '';
  return count ? `${safePhase}: ${count}` : safePhase;
}

/** `N of M endpoints` as a fraction between 0 and 1, or null. */
export function endpointFraction(info) {
  const match = ENDPOINTS_RE.exec(info && typeof info === 'object' ? info.detail || '' : '');
  if (!match) return null;
  const total = Number(match[2]);
  return total > 0 ? Math.min(1, Number(match[1]) / total) : null;
}

// ── The session ───────────────────────────────────────────────────────────

/**
 * A session for one token. Pure plumbing: no printing, no exit handling.
 * `openSession` below is what a command uses.
 */
export function createSession({ token, fetchImpl = fetch, heartbeatMs = HEARTBEAT_MS, sleep = defaultSleep } = {}) {
  // Stop posting: the server said the token is unknown, expired or spent, or
  // the run handed the project off some other way.
  let dead = false;
  // Told, once, when a post first finds the token dead. See `onDead` below.
  let onDead = null;
  // How the session ended, once it has: 'claimed', 'handed-off' or 'failed'.
  let settled = null;
  let progress = 0;
  let latestActivity = null;
  let activityInFlight = false;
  // Set while a phase is running long with no count to report: where progress
  // started, the ceiling it may creep to, and when. See `applyCreep`.
  let creep = null;
  let timer = null;
  // Posts go out one at a time, in the order they were made: the page appends
  // each `status` to a list, and two racing requests would swap lines.
  let queue = Promise.resolve();
  // The one post that isn't in that queue (see `nameProject`), kept so the
  // way out can wait for it too.
  let naming = Promise.resolve();
  let namedProject = null;

  const body = (fields) => JSON.stringify({ token, ...fields });

  async function send(fields, timeoutMs = POST_TIMEOUT_MS) {
    if (dead) return { ok: false, status: 404 };
    // A heartbeat queued before the run ended is not sent after it: every
    // post extends the token, and a run that failed has no claim on it.
    if (settled && fields.kind === 'activity') return { ok: false, status: 0 };
    try {
      const res = await fetchImpl(EVENTS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body(fields),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) die();
      // Drained so the connection is released rather than held open.
      try { await res.arrayBuffer(); } catch {}
      return { ok: res.ok, status: res.status };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  /**
   * The server no longer knows the token. Whoever is listening hears it now,
   * while the run still has work ahead: a run that has already ended (failed,
   * or handed off to a claim link) has said what it had to say.
   */
  function die() {
    if (dead) return;
    dead = true;
    const tell = onDead;
    onDead = null;
    if (tell && !settled) {
      try { tell(); } catch {}
    }
  }

  function enqueue(fields, timeoutMs) {
    const result = queue.then(() => send(fields, timeoutMs));
    queue = result.catch(() => {});
    return result;
  }

  /** The server only ever raises progress, and sets 100 itself on the claim. */
  function raise(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      progress = Math.max(progress, Math.min(99, Math.max(0, Math.round(value))));
    }
    return progress;
  }

  const withProgress = (fields) => (progress > 0 ? { ...fields, progress } : fields);

  /**
   * Move progress toward the running phase's ceiling as time passes, so the
   * bar isn't still for the length of one long model run. It closes a share
   * of the remaining distance and never arrives: the ceiling is the most it
   * shows, and the next phase's own value is what takes it past. A real count
   * (`N of M endpoints`) still wins whenever it is further along.
   */
  function applyCreep() {
    if (!creep) return;
    const share = 1 - Math.exp(-(Date.now() - creep.startedAt) / creep.overMs);
    raise(Math.min(creep.to, Math.floor(creep.from + (creep.to - creep.from) * share)));
  }

  /**
   * A line added to the page's list. Use at phase changes.
   *
   * `creepTo` is the phase's ceiling: until the next status, each heartbeat
   * moves progress a little closer to it. Leave it off for a phase that is
   * over in a moment.
   */
  function status(message, value, { creepTo = null, creepMs = CREEP_MS } = {}) {
    raise(value);
    creep = typeof creepTo === 'number' && creepTo > progress
      ? { from: progress, to: Math.min(99, creepTo), startedAt: Date.now(), overMs: creepMs }
      : null;
    const line = safeLine(message, { token });
    if (!line || dead || settled === 'failed') return;
    // The heartbeat repeats the current phase until a spinner says otherwise,
    // so a finished tool call doesn't linger as "happening right now".
    latestActivity = line;
    enqueue(withProgress({ kind: 'status', message: line }));
  }

  /** The single "happening right now" line. Sent by the heartbeat, not here. */
  function activity(message, value) {
    raise(value);
    const line = safeLine(message, { token });
    if (line) latestActivity = line;
  }

  /**
   * A red line on the page. Marks the session failed, so it is sent once, and
   * it is the last thing sent: the heartbeat stops here, not at the exit,
   * because a failed run can sit at a prompt for a long time and each post
   * would keep its token alive.
   */
  function error(message) {
    if (settled) return;
    settled = 'failed';
    stop();
    const line = safeLine(message, { token });
    if (dead) return;
    enqueue(line ? { kind: 'error', message: line } : { kind: 'error' });
  }

  /**
   * The token check: the first post, awaited. `{ ok }`, or `{ expired: true }`
   * for a token the server does not know (unknown, expired or already used).
   * Anything else (an outage, a timeout, a rate limit) is not a verdict on the
   * token, so the run carries on and the claim decides.
   */
  async function check() {
    raise(1);
    const res = await enqueue(withProgress({ kind: 'status', message: 'Started' }), CHECK_TIMEOUT_MS);
    return { ok: res.ok, status: res.status, expired: res.status === 404 };
  }

  function beat() {
    if (dead || settled || !latestActivity || activityInFlight) return;
    applyCreep();
    activityInFlight = true;
    enqueue(withProgress({ kind: 'activity', message: latestActivity }))
      .finally(() => { activityInFlight = false; });
  }

  /** Post the latest activity every few seconds, changed or not. */
  function startHeartbeat() {
    if (timer || dead || settled) return;
    timer = setInterval(beat, heartbeatMs);
    // Never the reason the process stays alive.
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /**
   * Wrap a `setSpinner` so every status it is handed also becomes the
   * activity line. `progressFor(info)` may return a progress value for it.
   */
  function spinner(inner, progressFor = null) {
    return (info) => {
      try {
        const line = activityFromSpinner(info);
        if (line) activity(line, progressFor ? progressFor(info) : undefined);
      } catch {}
      return inner?.(info);
    };
  }

  /**
   * Tell the page which project this run is setting up, so it can show the
   * test requests as they arrive instead of only after the claim. Sent once
   * per project, as soon as the project is registered.
   *
   * Like a progress post, nothing waits on it and no answer to it changes
   * what the run does: without it the page shows those requests after the
   * claim, which is what it did before. In particular a `404` or `409` here
   * is left for the claim to meet and handle as it always has. It goes out
   * beside the queue, not in it, so it isn't held up behind status lines.
   */
  function nameProject({ projectId, setupKey } = {}) {
    if (dead || settled || !projectId || !setupKey || namedProject === projectId) return naming;
    namedProject = projectId;
    naming = (async () => {
      let status = 0;
      try {
        const res = await fetchImpl(PROJECT_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body({ project_id: projectId, setup_key: setupKey }),
          signal: AbortSignal.timeout(POST_TIMEOUT_MS),
        });
        status = res.status;
        try { await res.arrayBuffer(); } catch {}
      } catch {}
      debug.log('onboarding.project', { ok: status >= 200 && status < 300, status });
      return { ok: status >= 200 && status < 300, status };
    })();
    return naming;
  }

  /** Wait, briefly, for the posts already made. Call on the way out. */
  async function flush(ms = FLUSH_MS) {
    let waiting;
    await Promise.race([
      Promise.all([queue, naming]),
      new Promise((resolve) => {
        waiting = setTimeout(resolve, ms);
        if (typeof waiting.unref === 'function') waiting.unref();
      }),
    ]);
    clearTimeout(waiting);
  }

  async function claimOnce({ projectId, setupKey }) {
    try {
      const res = await fetchImpl(CLAIM_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body({ project_id: projectId, setup_key: setupKey }),
        signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.claimed && data.project_slug) return { ok: true, slug: slugForUrl(data.project_slug) };
      const reason = typeof data?.error === 'string' ? cleanText(data.error, { max: 80 }) : `http-${res.status}`;
      return { ok: false, status: res.status, reason, retryable: res.status >= 500 };
    } catch (err) {
      return { ok: false, status: 0, reason: 'unreachable', detail: err?.message, retryable: true };
    }
  }

  /**
   * Claim the project into the token's account. Retried on a 5xx, a lost
   * connection or a claim that timed out here: once a claim reaches the
   * server the token is bound to this project, and a repeat of the same claim
   * is answered with success, even while the first is still running.
   */
  async function claim({ projectId, setupKey, attempts = 3 }) {
    let result;
    for (let i = 0; i < attempts; i++) {
      if (i) await sleep(500 * 2 ** (i - 1));
      result = await claimOnce({ projectId, setupKey });
      if (!result.retryable) break;
    }
    const { retryable, ...rest } = result;
    return rest;
  }

  return {
    check, status, activity, error, spinner, startHeartbeat, stop, flush, claim, raise, nameProject,
    /** The project is in the account. Nothing more is posted. */
    markClaimed() { settled = 'claimed'; stop(); },
    /** Nothing more for this token's page: it is dead, or never was this run's. */
    markHandedOff({ silent = false } = {}) { settled = 'handed-off'; if (silent) dead = true; stop(); },
    /**
     * The claim link took over. Say so on the page while the token still takes
     * posts, or it would sit one step short of done forever, then go quiet.
     * Call it once the link exists: a failure before that is still an error.
     */
    handOff(message = HANDOFF_LINE) {
      if (settled) return;
      status(message);
      settled = 'handed-off';
      stop();
    },
    /**
     * Called once, the first time a progress post finds the token dead with
     * the run still going. Set it after `check()`, which reports a token that
     * was dead from the start through its own answer. A `404` at the claim is
     * not told here either: the claim's caller is already on its way to say so.
     */
    set onDead(listener) { onDead = typeof listener === 'function' ? listener : null; },
    /** The masked label of the account the token belongs to, once known. */
    account: null,
    get dead() { return dead; },
    get settled() { return settled; },
    get beating() { return timer !== null; },
    get progress() { return progress; },
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Keeping the token between commands ────────────────────────────────────

/**
 * Where a repo's token waits between the commands of an agent-driven setup:
 * `init <token>` prints a playbook and exits, and it is `login`, several
 * commands later, that claims. Keyed by a hash of the repo's path, in the
 * user's config dir. Never in the repo, where it would be committed.
 */
function storedTokenPath(rootDir) {
  let real = path.resolve(rootDir);
  try { real = fs.realpathSync(real); } catch {}
  const key = crypto.createHash('sha256').update(real).digest('hex').slice(0, 32);
  return path.join(configDir(), 'onboarding', `${key}.json`);
}

export function saveSessionToken(rootDir, token, { account = null } = {}) {
  if (!TOKEN_RE.test(token || '')) return false;
  try {
    const file = storedTokenPath(rootDir);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify({ token, ...(account && { account }), savedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    // `mode` only applies to a file being created; an overwrite keeps the old one.
    fs.chmodSync(file, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** `{ token, account }` as stored for this repo, or null. `account` is the label `init <token>` was shown. */
function loadStoredSession(rootDir, now = Date.now(), { onStale = null } = {}) {
  try {
    const stored = JSON.parse(fs.readFileSync(storedTokenPath(rootDir), 'utf8'));
    const savedAt = Date.parse(stored?.savedAt || '');
    const wellFormed = TOKEN_RE.test(stored?.token || '') && Number.isFinite(savedAt);
    if (!wellFormed || now - savedAt > STORED_TOKEN_MAX_AGE_MS) {
      clearSessionToken(rootDir);
      if (wellFormed) {
        try { onStale?.(); } catch {}
      }
      return null;
    }
    return { token: stored.token, account: accountLabel(stored.account) };
  } catch {
    return null;
  }
}

export function loadSessionToken(rootDir, now = Date.now()) {
  return loadStoredSession(rootDir, now)?.token || null;
}

export function clearSessionToken(rootDir) {
  try { fs.rmSync(storedTokenPath(rootDir), { force: true }); } catch {}
}

// ── What a command uses ───────────────────────────────────────────────────

/**
 * A session wired into this run's exit path.
 *
 *   failOnExit - the run IS the setup (`init:oas`, guided `init`), so ending
 *                without a claim is a failure the page should show. The
 *                agent-driven commands (`key`, `verify`, ...) leave it off: one
 *                of them failing is something the agent fixes and re-runs.
 *   rootDir    - when the token came from the per-repo store, so a token the
 *                server has stopped accepting is forgotten.
 */
export function openSession({ token, failOnExit = false, rootDir = null, fetchImpl = fetch } = {}) {
  if (!TOKEN_RE.test(token || '')) return null;
  debug.addSecret(token);
  const session = createSession({ token, fetchImpl });

  if (failOnExit) {
    // Every `fatalError` and `reportError` lands here, so a failure anywhere
    // in setup reaches the page without each raise site posting it.
    onReportedError(({ headline }) => session.error(publicReason(headline)));
  }

  debug.addFinalizeHook(async (exitCode) => {
    session.stop();
    if (failOnExit && !session.settled) {
      const unfinished = debug.unfinishedReasons();
      if (debug.wasInterrupted()) session.error('Setup was stopped before it finished');
      else if (typeof exitCode === 'number' && exitCode > 0) session.error('Setup stopped before it finished');
      else if (unfinished.length) session.error(publicReason(`Setup didn't finish: ${unfinished[unfinished.length - 1]}`));
    }
    await session.flush();
    if (rootDir && (session.dead || session.settled === 'claimed')) clearSessionToken(rootDir);
  });

  return session;
}

// A path inside the repo: any word with a slash in it that isn't a URL or an
// npm package (`@restlessai/sdk`). `safeLine` already drops absolute ones.
const REPO_PATH_RE = /(^|[\s(='"`])(?!https?:\/\/)(?!@[\w.-]+\/[\w.-]+(?=[\s.,;:)'"`]|$))[^\s'"`()]*[\/\\][^\s'"`()]*/g;

/**
 * A failure headline as the page may show it: one line, with no path in it.
 *
 * Error posts are the one kind not built from a fixed phrase here. They are
 * whatever headline a step raised, and a headline may name a directory
 * ("No API found in services/billing."). The terminal, which is the user's
 * own, keeps that. The page gets the sentence without it.
 */
export function publicReason(headline) {
  const text = String(headline || '').split('\n')[0];
  // An uncaught error's message is whatever was thrown, which can be anything.
  if (/^Unexpected error/i.test(text)) return 'Setup hit an unexpected error';
  // The terminal names the folder; the page has no use for a local path.
  if (/^No code found under /.test(text)) return 'No code found in this folder';
  return text.replace(REPO_PATH_RE, '$1[path]');
}

/** Said by whichever of an agent's commands finds the token of its `init <token>` dead. */
function tellStoredTokenDied() {
  const lines = deadNotice('The dashboard command this setup started from', {
    forAgent: readByAgent(), link: `\`npx ${CLI_NAME} login\``,
  });
  process.stderr.write(`${lines.join('\n')}\n`);
}

/** The session for a token stored against this repo, or null. Never throws. */
export function resumeSession(rootDir) {
  try {
    const stored = loadStoredSession(rootDir, Date.now(), {
      // Too old for the server to know it: the same news as a 404, found
      // without asking. The file is gone by now, so this is said once.
      onStale: tellStoredTokenDied,
    });
    const session = stored ? openSession({ token: stored.token, rootDir }) : null;
    if (session) {
      session.account = stored.account;
      // The commands an agent runs after `init <token>`. On stderr, so the
      // stdout of a `--json` one stays a single document.
      session.onDead = () => tellStoredTokenDied();
    }
    return session;
  } catch {
    return null;
  }
}

/**
 * Claim `projectId` through the session, and say how it went:
 *
 *   { outcome: 'claimed', slug }
 *   { outcome: 'already-claimed' }        the project has an owner already
 *   { outcome: 'unstaged', error, setupKey }
 *       The setup key had to be renewed, and the spec couldn't be staged
 *       again under the new one. Nothing was claimed: the token claims once,
 *       and it is not spent on a project with no spec. The caller fails.
 *   { outcome: 'fallback', reason, setupKey }
 *       The session can't take it (the token is unknown, expired, or bound to
 *       another project) or the claim kept failing. The spec is staged and the
 *       setup key is live, so the caller hands out today's claim link instead
 *       of throwing the work away.
 *
 * Only a claim, or a token the server no longer knows (404), settles the
 * session here. After the other two outcomes the token still takes posts, and
 * what the page should hear depends on what the caller manages next: it calls
 * `session.handOff()` once it has a claim link, or `session.error()`.
 *
 * A setup key the server has stopped accepting is renewed, the artifacts
 * staged again under the new key, and the claim retried once. That is a 401
 * in practice (an expired key), and a 410 from a narrow race inside the
 * claim. Renewal keeps the project id, so the token's binding still matches.
 */
export async function claimThroughSession({
  session, rootDir, apiRootDir, projectId, setupKey, writeKeyHash, fetchImpl = fetch,
}) {
  let key = setupKey;
  // Let the progress posts already made land first, briefly: they are sent
  // without waiting, and one arriving after the claim would be out of order.
  await session.flush();
  let result = await session.claim({ projectId, setupKey: key });

  if (!result.ok && (result.status === 410 || result.status === 401) && writeKeyHash) {
    try {
      const renewed = await renewAndRestage({ rootDir, apiRootDir, projectId, writeKeyHash, fetchImpl });
      if (renewed.claimed) {
        clearSessionToken(rootDir);
        return { outcome: 'already-claimed' };
      }
      key = renewed.setupKey;
      // What was staged under the old key went with it. If the spec didn't
      // make it back up, a claim now would put an empty project in the
      // account and report success for it.
      if (renewed.artifacts?.oas === 'failed') {
        debug.log('onboarding.restage-failed', { error: String(renewed.artifacts.error || '').slice(0, 160) });
        return { outcome: 'unstaged', error: renewed.artifacts.error || 'OAS upload failed.', setupKey: key };
      }
      if (renewed.artifacts?.oas === 'claimed') {
        clearSessionToken(rootDir);
        return { outcome: 'already-claimed' };
      }
      result = await session.claim({ projectId, setupKey: key });
    } catch (err) {
      debug.log('onboarding.renew-failed', { message: String(err?.message || '').slice(0, 160) });
    }
  }

  debug.log('onboarding.claim', { ok: result.ok, status: result.status, reason: result.reason });

  if (result.ok) {
    session.markClaimed();
    return { outcome: 'claimed', slug: result.slug, setupKey: key };
  }
  // Unknown, spent on another project, or facing a project that has an owner:
  // this token will never claim this repo's project, so a later `login` here
  // shouldn't try it again.
  if (result.status === 404 || result.status === 409) clearSessionToken(rootDir);
  if (result.status === 409 && result.reason === 'already_claimed') return { outcome: 'already-claimed' };
  // The server no longer knows this token, so its page can't be told anything.
  if (result.status === 404) session.markHandedOff({ silent: true });
  return { outcome: 'fallback', reason: result.reason, status: result.status, setupKey: key };
}
