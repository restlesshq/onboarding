#!/usr/bin/env node

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import { bold, dim, green, red, cyan, yellow, orange, brand, white, muted, ask, askYesNo, startSpinner, singleSelect, actionPicker, typeLine, typeOut, inlineStatus, waitForKey, animateLogoIn, printLogo, suppressInput, clearScreen, setLogoSubtitle, isAbortKey } from '../lib/ui.js';
import { runAI, loadPrompt, languagePromptVars, setProvider } from '../lib/ai.js';
import { createPlanManager } from '../lib/runner.js';
import { resolveProjectDirs, findGitRoot, isGitIgnored } from '../lib/project.js';
import { countOperations } from '../lib/oas-parse.js';
import { readSpecForUpload } from '../lib/oas-bundle.js';
import { setGitRoot } from '../lib/pathGuard.js';
import { flagValue, positionalArg, readFlag } from '../lib/args.js';
import generateOas from '../steps/generate-oas.js';
import prepareAccount from '../steps/prepare-account.js';
import installSdk from '../steps/install-sdk.js';
import { createSetupContext, redactSetupContext, getSdkLineSpec } from '../lib/setup-context.js';
import verifyOwnerId from '../steps/verify-owner-id.js';
import finalChecks, { startWiringReview } from '../steps/final-checks.js';
import setupAccount from '../steps/setup-account.js';
import testSetup from '../steps/test-setup.js';
import runInteractiveUpdate from '../steps/update-interactive.js';
import runFlagUpdate, { parseUpdateFlags, UPDATE_FLAGS } from '../steps/update-flags.js';
import { SITE_URL, CALENDLY_URL, CLI_NAME, DEMO_REPO, DEMO_REPO_SSH_URL, MAX_OAS_BYTES, TELEMETRY_DOCS_URL } from '../lib/config.js';
import { cloneDemoRepo, DEMO_DIR_NAME } from '../lib/demo-repo.js';
import { isInteractive, isAgent, detectAgent, agentLabel } from '../lib/env.js';
import { buildAgentPlan } from '../lib/agent-plan.js';
import { getSdkWriter } from '../lib/sdk-writers/index.js';
import { normalizeLanguage } from '../lib/sdk-writers/languages.js';
import { detectStack, docsRepoMessage, noCodeMessage, stackCheckDisabled, unsupportedStackMessage } from '../lib/detect-stack.js';
import { resolveOwningDir } from '../lib/install-target.js';
import { apiDirKey, loadSettings, saveSettings, upsertApi, usablePrefix, formatRequestId, stripRequestIdPrefix } from '../lib/settings.js';
import { findExistingEnvFile, existingRestlessKey, replaceRestlessKey } from '../steps/prepare-account.js';
import { generateWriteKey, ensureProject, hashWriteKey, loadProjectCreds, pollForLandedLog, rememberSetupEmail, saveSetupEmail, stageForClaim } from '../lib/project-init.js';
import { normalizeBaseUrl, parseStatus, describeDiagnosis, diagnoseFromHeaders, splitCurlIncludeOutput, fixContext } from '../lib/test-diagnosis.js';
import { checkOasServers, guessBaseUrl, isPlausibleBaseUrl } from '../lib/base-url.js';
import { safeWriteFileSync, safeAppendFileSync } from '../lib/pathGuard.js';
import { fatalError, isFatalExit } from '../lib/errors.js';
import { claudeSignedOut } from '../lib/claude-auth.js';
import { findSdkReferences, findOwnerIdPlaceholders, listFiles } from '../lib/grep-sdk.js';
import contextStep from '../steps/context.js';
import { signIn, loadAccountToken, pickProject, clearAccountToken, reportSignInFailure } from '../lib/context-auth.js';
import * as debug from '../lib/debug.js';
import * as bugReport from '../lib/bug-report.js';
import * as timings from '../lib/timings.js';
import * as telemetry from '../lib/telemetry.js';
import { renderReport, renderJson, summarize } from '../lib/timings-report.js';
import { runFeedback, FEEDBACK_FLAGS } from '../lib/feedback.js';
import { isInitCli, runInitCli } from '../steps/init-cli.js';
import { isInitEvents, runInitEvents, COMMAND as INIT_EVENTS, EVENTS_FLAGS } from '../steps/init-events.js';
import { isInitOas, runInitOas, COMMAND as INIT_OAS, OAS_FLAGS } from '../steps/init-oas.js';
import {
  DONE_LINE, ONBOARDING_URL, sessionTokenFromArgv, secretsFromArgv, openSession, resumeSession,
  saveSessionToken, clearSessionToken, endpointFraction, claimThroughSession,
} from '../lib/onboarding-session.js';

// Initialize debug capture FIRST, before anything else writes to stdout -
// the stream wrappers need to be in place to record the welcome screen.
// The onboarding token is a secret that arrives as a plain argument, and the
// debug log stores argv. It is handed over here so the log never holds it.
const debugEnabled = debug.init({ argv: process.argv, secrets: secretsFromArgv(process.argv) });
debug.attachExitHandlers();
// A run that fails offers to send its log to the team on the way out.
bugReport.install();

// ── Anonymous usage telemetry ─────────────────────────────────────────────
// Opt-out and enum-only - see `lib/telemetry.js` for exactly what can leave
// this machine. The CLI prints nothing about it: disclosure lives in
// `docs/telemetry.md`, the README, and `restless telemetry status`.
//
// Registered as a finalize hook so it rides the exit path debug.js already
// owns: a normal return, `flushAndExit`, `beforeExit`, an uncaught throw,
// and the SIGINT handler below all funnel through `debug.finalize`, which
// awaits its hooks. Registered AFTER the timings hook so the span data it
// reads has already been closed out.
// Filled in by the exit paths that know more than `beforeExit` does. A run
// that simply ends is `ok`; ctrl-c and fatal errors say otherwise below.
const telemetryExit = { outcome: 'ok' };

telemetry.init({ argv: process.argv });
debug.addFinalizeHook(async (exitCode) => {
  timings.closeOpenSpans('run-ended');
  // The handlers below know things the exit code doesn't (a ctrl-c exits 0,
  // and is not a failure); the exit code covers everything else, including
  // the `flushAndExit(1)` paths that never raise.
  const outcome = telemetryExit.outcome !== 'ok' ? telemetryExit.outcome
    : debug.wasInterrupted() ? 'interrupted'
      : (typeof exitCode === 'number' && exitCode > 0 ? 'error' : 'ok');
  await telemetry.flush({
    exitCode,
    outcome,
    summary: summarize(debug.snapshot()),
  });
});

// ── `--timings`: profile this run ─────────────────────────────────────────
// A development flag. Spans are recorded on every run regardless (they ride
// along in the debug log, same as every other event), so this only controls
// whether the report is printed when the process exits - `npx restless
// timings` renders the same thing from a log written earlier.
//
// Registered as a finalize hook so it fires on every exit path, including
// the ones that don't reach the bottom of a command: a fatal error, a
// ctrl-c, an uncaught throw. A run that died halfway is often the run you
// most want the timings for.
const timingsMode = process.argv.includes('--timings=json')
  ? 'json'
  : process.argv.includes('--timings')
    ? 'text'
    : null;
if (timingsMode) {
  debug.addFinalizeHook(() => {
    // Close anything still running so an interrupted step reports the
    // duration it actually reached instead of vanishing. Idempotent, and
    // already done by timings.js's own hook on the normal path.
    timings.closeOpenSpans('run-ended');
    const log = debug.snapshot();
    // stderr, not stdout: a run may be mid-pipe, and the report is
    // diagnostics rather than output.
    process.stderr.write(
      timingsMode === 'json'
        ? `${renderJson(log)}\n`
        : `${renderReport(log).join('\n')}\n`,
    );
  });
}

// Hard ceiling: no fs write, AI tool, or helper anywhere in this process
// is allowed to touch a path outside the git root the user invoked us
// from. Set BEFORE any user-flow code runs so even early bootstrap
// writes pass through the guard.
setGitRoot(findGitRoot(process.cwd()));

// Suppress Node's unsettled top-level await warning
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'Warning' && w.message.includes('unsettled top-level await')) return;
  console.warn(w);
});

// Handle Ctrl+C gracefully
let setupInProgress = false;
process.on('SIGINT', () => {
  // Show cursor in case it was hidden, move below current output
  process.stdout.write('\x1b[?25h\n');
  if (setupInProgress) {
    console.log(dim(`\n  Setup interrupted. Run \`npx ${CLI_NAME} init\` again to resume.`));
    // A ctrl-c gets no prompt (they chose to stop), but people quit when
    // they're stuck, so say how to send this run's log anyway.
    console.log(dim(`  Stuck? Send us this run's debugging info so we can help: npx ${CLI_NAME} submit-debug\n`));
  }
  // A ctrl-c is not a failure, and counting it as one would make the funnel
  // read as though setup breaks far more often than it does.
  debug.abortExit(0);
});

// Last-resort safety net. Any thrown error or rejected promise that nothing
// else caught funnels into fatalError so the user always sees something
// concrete instead of a silent exit / red step with no message.
function _surfaceFatal(err) {
  // FatalExit is the sentinel `fatalError` throws to stop the calling
  // stack - the error has already been reported and an async exit is in
  // flight. Just keep the screen alive while the exit completes.
  telemetryExit.outcome = 'error';
  if (isFatalExit(err)) {
    process.stdout.write('\x1b[?25h');
    return;
  }
  process.stdout.write('\x1b[?25h'); // make sure the cursor is visible
  const message = err?.message ? String(err.message) : String(err);
  const stack = err?.stack ? String(err.stack).split('\n').slice(0, 4) : [];
  try {
    fatalError(`Unexpected error: ${message}`, stack);
  } catch (e) {
    // fatalError throws FatalExit by design - swallow so the handler
    // doesn't re-fire on itself.
    if (!isFatalExit(e)) throw e;
  }
}
process.on('uncaughtException', _surfaceFatal);
process.on('unhandledRejection', _surfaceFatal);

// `where` on Windows: `which` isn't a command there, so both agents read as
// "not installed" and the CLI steered every Windows user to the paste flow.
const WHICH = process.platform === 'win32' ? 'where' : 'which';

function hasClaude() {
  try {
    execSync(`${WHICH} claude`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the prompt sent to Claude (either via the local SDK on "yes" or
 * printed for the user to paste elsewhere on "no"). The prompt is the
 * same in both cases so what the user sees if they pick "give me a
 * prompt" matches what they'd have gotten from the SDK run.
 */
function buildFixPrompt(log) {
  const har = log.har || {};
  const req = har.request || {};
  const res = har.response || {};
  const reqHeaders = Array.isArray(req.headers)
    ? req.headers.map((h) => `${h.name}: ${h.value}`).join('\n')
    : '';
  const resHeaders = Array.isArray(res.headers)
    ? res.headers.map((h) => `${h.name}: ${h.value}`).join('\n')
    : '';
  const reqBody = req.postData?.text || '(empty)';
  const resBody = res.content?.text || '(empty)';
  return [
    'A developer just got an HTTP error from their API and is asking for help fixing it.',
    '',
    '--- ERROR DETAILS ---',
    `Method: ${log.method || req.method || '?'}`,
    `URL: ${log.url || req.url || '?'}`,
    `Status: ${log.status || res.status || '?'}${res.statusText ? ' ' + res.statusText : ''}`,
    '',
    'Request headers:',
    reqHeaders || '(none captured)',
    '',
    'Request body:',
    reqBody,
    '',
    'Response headers:',
    resHeaders || '(none captured)',
    '',
    'Response body:',
    resBody,
    '--- END ---',
    '',
    'Your task:',
    '1. Find the code in this project that handles this endpoint or makes this call.',
    '2. Diagnose what went wrong, using the error code, response body, and any validation messages.',
    '3. Apply a minimal fix. Edit files in place; show the diff via your normal tools.',
    '',
    'If the failing endpoint is a third-party / upstream API (not in this repo), explain what the caller in THIS repo should change instead (different params, headers, payload shape, etc.).',
    '',
    'Keep the change tightly scoped to this error. Do not refactor surrounding code.',
  ].join('\n');
}

/**
 * Fire-and-forget telemetry. Sends an event name + tiny structured
 * context (method/status/fingerprint) so we can count auto-fix usage
 * without ever seeing the user's code, prompts, or bodies. Failures
 * are swallowed so a tracking outage never breaks the debug flow.
 */
async function trackDebugEvent(requestId, event, { log, source = 'cli' } = {}) {
  try {
    const payload = { event, source };
    if (log) {
      if (typeof log.method === 'string') payload.method = log.method;
      if (typeof log.status === 'number') payload.status = log.status;
      const fp = log.errorFingerprint?.key;
      if (typeof fp === 'string') payload.fingerprintKey = fp;
    }
    await fetch(`${SITE_URL}/api/logs/${requestId}/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      // Don't block the user on slow telemetry.
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
  } catch {
    /* swallow */
  }
}

/**
 * 3-way edit-permission picker. Only reached after the user has
 * already opted into "Fix it for me" at the top level, so by this
 * point they want help; the question is just whether they want the
 * Claude SDK to apply the edit, or they prefer to copy a prompt.
 *
 * Yes  -> run Claude Agent SDK in the user's repo (their tokens, their
 *         machine; the prompt is the only thing that leaves).
 * No   -> print the same prompt the SDK would have used so the dev
 *         can paste it into the AI of their choice.
 * Maybe-> explain the trust model, then re-prompt.
 */
async function offerFix({ log, requestId, cwd, p, CLI_NAME, displayId }) {
  const prompt = buildFixPrompt(log);

  while (true) {
    const choice = await singleSelect(
      [
        { label: 'Yes, use Claude SDK to edit', hint: 'Run Claude on your machine to find and fix the bug.' },
        { label: 'No, give me a prompt to fix it', hint: 'Print a prompt you can paste into any AI.' },
        { label: 'Maybe, tell me more first', hint: 'See exactly what happens before deciding.' },
      ],
      { message: 'Can I edit code directly?', defaultIndex: 0 },
    );

    if (choice === 0) {
      console.log('');
      void trackDebugEvent(requestId, 'fix.start', { log });
      try {
        await runAI(prompt, cwd);
        console.log('');
        console.log(`  ${p.green('✓')} Done. Review the changes with ${p.cyan('git diff')} before keeping them.`);
        console.log('');
        void trackDebugEvent(requestId, 'fix.complete', { log });
      } catch (err) {
        console.log(`\n  ${p.red('✗')} The fix run failed: ${err?.message || err}\n`);
        void trackDebugEvent(requestId, 'fix.failed', { log });
      }
      return;
    }

    if (choice === 1) {
      console.log('');
      console.log(`  ${p.bold('Paste this into your AI of choice:')}`);
      console.log(p.dim('  ' + '─'.repeat(60)));
      for (const line of prompt.split('\n')) console.log('  ' + line);
      console.log(p.dim('  ' + '─'.repeat(60)));
      console.log('');
      console.log(`  ${p.dim('Or re-run with:')} npx ${CLI_NAME} debug ${displayId}`);
      console.log('');
      void trackDebugEvent(requestId, 'fix.prompt_only', { log });
      return;
    }

    // Maybe: explain and loop back to the menu.
    console.log('');
    console.log(`  ${p.bold('Here\'s what "Yes" actually does:')}`);
    console.log(`    • Runs your locally-installed ${p.cyan('claude')} CLI in this repo (${cwd}).`);
    console.log(`    • Uses ${p.cyan('your')} Anthropic tokens. The request goes to ${p.cyan('api.anthropic.com')} and nowhere else.`);
    console.log(`    • Does not contact Restless servers, third parties, or upload anything.`);
    console.log(`    • File edits are confined to this git repo (path guard rejects writes outside it).`);
    console.log(`    • You can review every change with ${p.cyan('git diff')} before keeping it.`);
    console.log('');
    void trackDebugEvent(requestId, 'fix.explained', { log });
  }
}

function hasCodex() {
  try {
    execSync(`${WHICH} codex`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Codex stores auth in ~/.codex/auth.json after `codex login`. We also accept
// OPENAI_API_KEY as a fallback because env-only setups skip the login dance
// entirely. We check both rather than running `codex` itself, since spawning
// the CLI just to validate auth is slow and noisy.
function hasCodexAuth() {
  if (process.env.OPENAI_API_KEY) return true;
  try {
    return fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'));
  } catch {
    return false;
  }
}


const command = process.argv[2];

// What an unconfirmed test step means for the user, keyed by its last
// diagnosis. Read in the bug-report offer, so it's phrased for them.
const TEST_UNFINISHED = {
  unreachable: "we couldn't reach your server to confirm the SDK works",
  'no-sdk': "the SDK isn't capturing requests yet",
  'stale-key': "requests aren't reaching your Restless project (check RESTLESS_KEY)",
  default: 'we never confirmed the SDK is capturing requests',
};

/**
 * One-shot banner shown when `--debug` is on. Makes it impossible to
 * miss that the run is being captured and uploaded - keeps the user
 * in control even though they enabled it themselves. Returns nothing
 * when debug is off.
 */
async function showDebugBanner() {
  if (!debugEnabled) return;
  console.log('');
  console.log(`  ${bold(yellow('⚠  Debug mode is on.'))}`);
  console.log(`  ${dim('Everything in this run - your input, the AI tool calls, output, and errors -')}`);
  console.log(`  ${dim('will be uploaded to the Restless team when the CLI exits.')}`);
  console.log(`  ${dim('Normal runs send nothing. Re-run without --debug to disable.')}`);
  console.log('');
}

await showDebugBanner();

/**
 * Default screen. Shown when the CLI is run with no command (`npx restless`)
 * or an explicit `help` / `--help` / `-h`. Leads with the logo + the
 * one-liner pitch, then lists every command with a short hint, and ends
 * by pointing first-timers at `init`. Mirrors the welcome copy so the
 * brand voice is consistent whether you land here or in the setup flow.
 */
/**
 * Read the package version from this package's package.json. Resolved
 * relative to this file (not cwd) so it reports the installed CLI's
 * version no matter where the user ran it from. Falls back to a
 * placeholder if the file can't be read - the version string is
 * informational and should never be able to crash the CLI.
 */
// Root of the installed package - where the guides and prompts we ship live.
const PKG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Put text on the system clipboard. Returns false when there's no clipboard
 * tool available (headless Linux, a container, an SSH session), so callers
 * can fall back to printing the text instead of claiming a copy that never
 * happened.
 */
function copyToClipboard(text) {
  const cmds = process.platform === 'darwin' ? ['pbcopy']
    : process.platform === 'win32' ? ['clip']
    : ['wl-copy', 'xclip -selection clipboard', 'xsel --clipboard --input'];
  for (const cmd of cmds) {
    try {
      execSync(cmd, { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
      return true;
    } catch {}
  }
  return false;
}

/**
 * The welcome screen's [d] key: set up on the demo repo instead of the
 * user's own code.
 *
 * Does what we used to print and ask them to type:
 *
 *     git clone git@github.com:restlesshq/demo.git && cd demo && npx restless init
 *
 * The `init` half isn't a second process - we chdir into the clone and let
 * this run continue into the normal setup, so the demo gets the same screens,
 * the same debug log, and the same version of the CLI they already invoked.
 *
 * Returns the clone directory, or null when we couldn't get there (git
 * missing, no network, nowhere to put it) - having printed the two commands
 * to run by hand. The caller exits on null.
 */
function cloneDemoAndEnter() {
  console.log('');
  console.log(`  ${bold('Trying this on a demo repo.')}`);
  console.log('');
  console.log(`  ${dim(`We'll clone ${DEMO_REPO} and run setup in there, so you can`)}`);
  console.log(`  ${dim('watch the whole thing without it touching your own code.')}`);
  console.log('');

  const parentDir = process.cwd();
  const spinner = startSpinner(`Cloning ${DEMO_REPO}…`);
  let result;
  try {
    result = cloneDemoRepo({
      parentDir,
      onAttempt: (url) => spinner.update(`Cloning ${url}…`),
    });
  } finally {
    spinner.stop();
  }
  debug.log('init.demo-repo', {
    ok: result.ok,
    reason: result.reason,
    reused: result.reused,
    dir: result.dir,
    url: result.url,
    attempts: result.attempts,
  });

  if (!result.ok) {
    console.log('');
    if (result.reason === 'no-git') {
      console.log(`  ${red('✗')} ${bold("Couldn't find git")}, so we can't clone the demo repo.`);
    } else if (result.reason === 'no-dir') {
      console.log(`  ${red('✗')} ${bold('Nowhere to put the clone')} - ${cyan('./demo')} and its siblings are taken.`);
    } else {
      console.log(`  ${red('✗')} ${bold("Couldn't clone the demo repo.")}`);
      for (const attempt of result.attempts || []) {
        console.log(`    ${dim(`${attempt.url}: ${attempt.error || 'failed'}`)}`);
      }
    }
    console.log('');
    console.log(`  Clone it yourself and run setup there:`);
    console.log('');
    console.log(`    ${cyan(`git clone ${DEMO_REPO_SSH_URL}`)}`);
    console.log(`    ${cyan(`cd ${DEMO_DIR_NAME} && npx ${CLI_NAME} init`)}`);
    console.log('');
    return null;
  }

  // `cd demo`: everything downstream reads the cwd - the OAS scan, the SDK
  // install target, where `.restless/` lands. The path guard is re-pointed
  // with it so its ceiling is the demo clone rather than the repo the user
  // happened to be standing in when they pressed [d].
  process.chdir(result.dir);
  setGitRoot(findGitRoot(result.dir) || result.dir);

  console.log('');
  const shown = path.relative(parentDir, result.dir) || result.dir;
  if (result.reused) console.log(`  ${green('✓')} Using the demo repo you already have at ${cyan(shown)}`);
  else console.log(`  ${green('✓')} Cloned into ${cyan(shown)}`);
  console.log('');
  return result.dir;
}

function readVersion() {
  try {
    const pkgPath = path.join(PKG_DIR, 'package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function printHelp() {
  console.log('');
  printLogo();
  console.log('');
  console.log(`  ${white('Restless makes sure every API call turns out')} ${green('200 Okay')}${white('.')}`);
  console.log('');
  console.log(`  ${bold('Usage')}`);
  console.log(`    ${cyan(`npx ${CLI_NAME}`)} ${dim('<command>')}`);
  console.log('');
  console.log(`  ${bold('Commands')}`);
  const rows = [
    ['init', 'Set up Restless here: scan your code, install the SDK, wire it in'],
    ['init:cli', 'Add a feedback command to your own CLI, so its users can reach you'],
    [INIT_EVENTS, 'Set up MCP Events: declare event types and scaffold restlessEmit()'],
    [`${INIT_OAS} <token>`, 'Upload just your OpenAPI file, with the command your dashboard gives you'],
    ['context', 'Read this repo and teach the AI how your API is meant to be used'],
    ['debug <request-id>', 'Inspect a request, ask AI about it, or have it fixed for you'],
    ['feedback <request-id>', "Tell an API's maintainers what was confusing, missing, or broken"],
    ['update [projectId]', 'Refresh your spec, edit settings, and sync both to the dashboard'],
    ['submit-debug [log]', 'Send a run\'s debugging info to the Restless team so we can help (--email <you>)'],
    ['telemetry', 'Show or change whether anonymous usage data is sent'],
    ['help', 'Show this help'],
    ['--version', 'Print the installed CLI version'],
  ];
  const width = Math.max(...rows.map(([name]) => name.length));
  for (const [name, hint] of rows) {
    console.log(`    ${cyan(name.padEnd(width))}  ${dim(hint)}`);
  }
  console.log('');
  // Listed apart from the main commands: these are the pieces a coding agent
  // calls while doing the setup itself (run `init` inside one and it prints
  // the plan that uses them). A human running setup never needs them.
  console.log(`  ${bold('For coding agents')}`);
  const agentRows = [
    ['guide [oas|sdk]', 'Print the instructions for writing the spec / wiring the SDK'],
    ['key [--email <e>]', 'Register the project and put RESTLESS_KEY in .env'],
    ['register --oas <f>', 'Record a spec in .restless/settings.json'],
    ['verify --url <u>', 'Send one request, confirm the SDK saw it and the log landed'],
    ['login', 'Print the URL the user opens to claim the project'],
  ];
  const agentWidth = Math.max(...agentRows.map(([name]) => name.length));
  for (const [name, hint] of agentRows) {
    console.log(`    ${cyan(name.padEnd(agentWidth))}  ${dim(hint)}`);
  }
  console.log('');
  console.log(`    ${dim(`Not Claude Code or Codex? Add ${cyan('--agent <name>')}${'\x1b[2m'} (or set`)}`);
  console.log(`    ${dim(`${cyan('RESTLESS_AGENT')}${'\x1b[2m'}) so the project records which agent set it up.`)}`);
  console.log('');
  console.log(`  ${bold('Flags for')} ${cyan('context')}`);
  const contextFlags = [
    ['--project <id>', "Which project to send to (defaults to this repo's own)"],
    ['--full', 'Re-read everything, ignoring where the last run got to'],
    ['--dry-run', 'Show what would be sent, and send nothing'],
    ['--yes', 'Skip the confirmation'],
  ];
  const ctxWidth = Math.max(...contextFlags.map(([name]) => name.length));
  for (const [name, hint] of contextFlags) {
    console.log(`    ${cyan(name.padEnd(ctxWidth))}  ${dim(hint)}`);
  }
  console.log('');
  console.log(`  ${bold('Flags for')} ${cyan('init:cli')}`);
  const initCliFlags = [
    ['--project <slug>', 'Which project notes go to (otherwise you pick)'],
    ['--dir <path>', 'Which CLI, in a repo that has several'],
    ['--yes', 'Skip the confirmation'],
  ];
  const initCliWidth = Math.max(...initCliFlags.map(([name]) => name.length));
  for (const [name, hint] of initCliFlags) {
    console.log(`    ${cyan(name.padEnd(initCliWidth))}  ${dim(hint)}`);
  }
  console.log('');
  console.log(`  ${bold('Flags for')} ${cyan(INIT_EVENTS)}`);
  const eventsWidth = Math.max(...EVENTS_FLAGS.map(([name]) => name.length));
  for (const [name, hint] of EVENTS_FLAGS) {
    console.log(`    ${cyan(name.padEnd(eventsWidth))}  ${dim(hint)}`);
  }
  console.log('');
  console.log(`  ${bold('Flags for')} ${cyan(INIT_OAS)}`);
  const oasWidth = Math.max(...OAS_FLAGS.map(([name]) => name.length));
  for (const [name, hint] of OAS_FLAGS) {
    console.log(`    ${cyan(name.padEnd(oasWidth))}  ${dim(hint)}`);
  }
  console.log('');
  console.log(`  ${bold('Flags for')} ${cyan('feedback')}`);
  const feedbackWidth = Math.max(...FEEDBACK_FLAGS.map(([name]) => name.length));
  for (const [name, hint] of FEEDBACK_FLAGS) {
    console.log(`    ${cyan(name.padEnd(feedbackWidth))}  ${dim(hint)}`);
  }
  console.log('');
  // `update` needs no TTY when it's told exactly what to do, which is the
  // only way an agent or a CI job can drive it.
  console.log(`  ${bold('Flags for')} ${cyan('update')} ${dim('(any of these skips the prompts)')}`);
  const flagWidth = Math.max(...UPDATE_FLAGS.map(([name]) => name.length));
  for (const [name, hint] of UPDATE_FLAGS) {
    console.log(`    ${cyan(name.padEnd(flagWidth))}  ${dim(hint)}`);
  }
  console.log('');
  console.log(`  ${dim('New here? Run')} ${cyan(`npx ${CLI_NAME} init`)} ${dim('to get started.')}`);
  console.log(`  ${dim('Signed in to the dashboard? It gives you')} ${cyan(`npx ${CLI_NAME} init <token>`)}${dim(', which skips the sign-in here.')}`);
  console.log('');
}

/**
 * Open the dashboard's onboarding session for the token on the command line,
 * or exit. The first post is the token check and it happens before any work:
 * a token the server no longer knows can't claim a project, so there is no
 * point finding that out at the end.
 */
async function openOnboardingOrExit(token) {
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

// The token `init <token>` was given, if any. Without one, `init` is exactly
// the command it has always been.
const onboardingToken = sessionTokenFromArgv(process.argv);

if (command === '--version' || command === '-v' || command === 'version') {
  console.log(readVersion());
  await debug.flushAndExit(0);
} else if (!command || command === 'help' || command === '--help' || command === '-h') {
  printHelp();
  await debug.flushAndExit(0);
} else if (isInitCli(process.argv)) {
  // ── npx restless init:cli (also `init cli`) ────────────────────────────
  // Ahead of the agent branch below, which would otherwise hand an agent the
  // API-setup playbook. `init:cli` has its own agent handoff.
  setLogoSubtitle(`npx ${CLI_NAME} init:cli`);
  const code = await runInitCli({ deps: { hasClaude, hasCodex, hasCodexAuth } });
  await debug.flushAndExit(code);
} else if (isInitEvents(process.argv)) {
  // ── npx restless init:events (also `init events`) ──────────────────────
  // MCP Events setup. Everything lives in `steps/init-events.js`. Setup
  // commands beyond the main flow are namespaced `init:<thing>`.
  setLogoSubtitle(`npx ${CLI_NAME} ${INIT_EVENTS}`);
  const code = await runInitEvents();
  await debug.flushAndExit(code);
} else if (isInitOas(process.argv)) {
  // ── npx restless init:oas <token> (also `init oas`) ────────────────────
  // Ahead of the agent branch below: this command never hands over a
  // playbook. It edits no code, so it does the whole job itself, under an
  // agent or not. Everything lives in `steps/init-oas.js`.
  setLogoSubtitle(`npx ${CLI_NAME} ${INIT_OAS}`);
  const code = await runInitOas({ deps: { hasClaude, hasCodex, hasCodexAuth } });
  await debug.flushAndExit(code);
} else if (
  (command === 'init' || command === 'setup' || command === 'supercharge') &&
  isAgent() &&
  !process.argv.includes('--self-drive')
) {
  // ── Driven by a coding agent: hand over instructions, don't self-drive ──
  // Running our own model here means editing the caller's repo from inside a
  // child process: no diffs in their session, nothing to interrupt, and a
  // second agent re-deriving context the caller already has. Print the
  // playbook and let them do the code work in the open. `--self-drive`
  // restores the old behaviour for CI and for agents that would rather
  // delegate the whole thing.
  const { rootDir: agentRoot } = resolveProjectDirs(process.cwd());

  // `init <token>`: checked first, so an expired command stops before the
  // agent is handed a playbook it can't finish.
  const planSession = onboardingToken ? await openOnboardingOrExit(onboardingToken) : null;

  // Same gate the interactive path applies in generate-oas, checked here too
  // because this branch hands over a playbook and exits without ever reaching
  // detection. Without it an agent pointed at a Django repo gets told to run
  // `npm install @restlessai/sdk` and wire Express middleware.
  let agentLanguages = ['javascript'];
  if (!stackCheckDisabled()) {
    const stack = detectStack(agentRoot);
    debug.log('init.agent-plan.stack-check', {
      supported: stack.supported,
      foundCode: stack.foundCode,
      languages: stack.languages,
      setupLanguages: stack.setupLanguages,
      nodeEvidence: stack.nodeEvidence,
      docsEvidence: stack.docsEvidence,
      likelyDocs: stack.likelyDocs,
      extensions: stack.extensions,
    });
    // An empty folder counts as `supported` (nothing foreign was found), and
    // used to get the full playbook with "find the API yourself" - which an
    // agent can't act on when there is no API to find. A docs site is the
    // same mistake with a package.json in it: the customer pasted the
    // Get Started prompt into the repo for their docs, not their API, and
    // the playbook sent the agent hunting for an API that isn't there.
    if (!stack.supported || !stack.foundCode || stack.likelyDocs) {
      const { headline, details } = !stack.supported
        ? unsupportedStackMessage(stack, { rootDir: agentRoot, cliName: CLI_NAME })
        : stack.likelyDocs
          ? docsRepoMessage(stack, { rootDir: agentRoot, cliName: CLI_NAME })
          : noCodeMessage({ rootDir: agentRoot, cliName: CLI_NAME });
      try {
        fatalError(headline, details);
      } catch {
        // fatalError throws FatalExit to stop its caller; here we're already
        // at the exit, so swallow it and flush on the failure code.
      }
      await debug.flushAndExit(1);
    }
    agentLanguages = stack.setupLanguages;
  }

  // `agentSlug` is null when we can tell an agent is driving but not which
  // one (a piped run from an agent we have no marker for). The playbook uses
  // that to ask the reader to identify itself, so the next command it runs
  // can report a name instead of a blank.
  const agentSlug = detectAgent();

  // This process ends when the playbook is printed, and it is `login`, several
  // commands from now, that claims. So the token waits in the user's config
  // dir, keyed by this repo. If it can't be kept, the playbook falls back to
  // the email question and the claim link, which need no token.
  const tokenKept = planSession ? saveSessionToken(agentRoot, onboardingToken) : false;
  if (tokenKept) planSession.status('Your coding agent is setting things up', 5);
  // The latest `init` decides. One without a token asks for an email and ends
  // on a claim link, so a token left by an earlier run must not claim instead.
  else clearSessionToken(agentRoot);

  console.log(buildAgentPlan({
    rootDir: agentRoot,
    cli: CLI_NAME,
    agent: agentLabel(agentSlug),
    agentSlug,
    languages: agentLanguages,
    onboarding: tokenKept,
  }));
  debug.log('init.agent-plan', { agent: agentSlug, rootDir: agentRoot, onboarding: tokenKept });
  await debug.flushAndExit(0);

} else if (command === 'init' || command === 'setup' || command === 'supercharge') {
  // Set when the user picked the demo repo at the welcome screen ([d]): the
  // clone we chdir'd into, so the screens below can say where setup is
  // running. Null for an ordinary run in the user's own repo.
  let demoDir = null;
  // The account the welcome screen signed in as, carried to the claim step so
  // that is the account the project lands on, whatever else rewrote the cache.
  let welcomeSessionToken = null;
  // `init <token>`: the dashboard's onboarding session. The project is claimed
  // into that account at the end, so there is no sign-in here and no claim
  // link, and each step's progress shows on the onboarding page.
  const onboarding = onboardingToken ? await openOnboardingOrExit(onboardingToken) : null;

  // ── Welcome screen ────────────────────────────────────────────────────
  // Clear viewport + scrollback so the welcome starts at the top of the
  // terminal, matching where every subsequent screen lands after each
  // transition clears + homes the cursor.
  if (isInteractive()) {
  clearScreen();
  console.log('');
  // Swallow keystrokes for the whole animated intro so they don't echo into
  // the text being typed out (and don't queue up to skip the CTA). Restored
  // in the `finally` right before we start listening for the real keypress.
  const restoreInput = suppressInput();
  let arrowInterval = null;
  let welcomeKey;
  try {
  await animateLogoIn();
  console.log('');

  // "Restless helps make [400 Bad Request] into [200 Okay]."
  // Each status code shows a brief spinner, then settles into a colored
  // circle + the code, and typing continues. No erase-and-replace -
  // the spinner lands in place where the circle ends up.
  // Swap `spinnerStyle` to try: arc, halfcircle, piefill, pulse, sparkle, concentric, braille
  const spinnerStyle = 'concentric';

  await typeOut(white(`  Restless makes sure every `));
  await inlineStatus({ code: '400 Bad Request', success: false, style: spinnerStyle });
  await typeOut(white(` turns out `));
  await inlineStatus({ code: '200 Okay', success: true, style: spinnerStyle });
  await typeLine(white(`.`));
  console.log('');

  await typeLine(muted(`  It's not just another observability platform (although you can use it`), { delay: 11 });
  await typeLine(muted(`  to see what your users are up to!).`), { delay: 11 });
  console.log('');
  await typeLine(muted(`  Think of us more as an API success platform. We give humans, AI and`), { delay: 11 });
  await typeLine(muted(`  you the tools to quickly make successful calls.`), { delay: 11 });
  console.log('');
  await typeLine(`  ${bold('Ready to supercharge your API?')}`);
  console.log('');

  // Boxed CTA: the focal point of the welcome. The trailing ⏎ pulses while
  // we wait for input, so we hide the native blinking cursor - one cue
  // instead of two. Box, label, and ⏎ all use the brand blue so the
  // call to action ties back to the logo. Someone already signed in from an
  // earlier run skips the browser, so the button only promises it otherwise.
  const ctaText = onboarding || loadAccountToken()
    ? 'Press ENTER to get started'
    : 'Press ENTER to connect via GitHub';
  const boxBody = `  ${ctaText}  ⏎  `;
  const w = boxBody.length;
  console.log(`  ${brand('╭' + '─'.repeat(w) + '╮')}`);
  console.log(`  ${brand('│')}  ${brand(ctaText)}  ${brand('⏎')}  ${brand('│')}`);
  console.log(`  ${brand('╰' + '─'.repeat(w) + '╯')}`);
  console.log('');
  console.log(`  ${dim("We use AI for the setup, but we'll ask permission before we do anything.")}`);
  console.log(`  ${dim(`Press [${bold('d')}${'\x1b[2m'}] to try this on a demo repo · Press [${bold('h')}${'\x1b[2m'}] to set up time with a human`)}`);

  process.stdout.write('\x1b[?25l'); // hide terminal cursor while we own the screen
  process.stdout.write('\x1b7');     // save current row as the home position for the animation

  // Pulse: dim → blue → bold blue → blue, repeat. Cycles through ~1.1s.
  // The ⏎ lives 5 rows above the saved cursor (3 box rows + blank + 2 dim
  // copy rows). Its column is the box content offset: 2 indent + 1 border +
  // 2 pad + label + 2 pad = ctaText.length + 8.
  const iconCol = ctaText.length + 8;
  const enterFrames = [dim('⏎'), brand('⏎'), bold(brand('⏎')), brand('⏎')];
  let enterFrame = 0;
  arrowInterval = setInterval(() => {
    enterFrame = (enterFrame + 1) % enterFrames.length;
    process.stdout.write(`\x1b8\x1b[5A\x1b[${iconCol}G` + enterFrames[enterFrame] + '\x1b8');
  }, 280);
  } finally {
    // Hand stdin back the way waitForKey expects it (cooked, paused).
    restoreInput();
  }

  while (true) {
    welcomeKey = await waitForKey();
    if (
      welcomeKey === '\r' || welcomeKey === '\n' ||
      welcomeKey === 'd' || welcomeKey === 'D' ||
      welcomeKey === 'h' || welcomeKey === 'H'
    ) break;
  }

  clearInterval(arrowInterval);
  process.stdout.write('\x1b[?25h'); // show cursor again
  process.stdout.write('\n');         // start subsequent output on a fresh line

  if (welcomeKey === 'd' || welcomeKey === 'D') {
    // Clone the demo repo, cd into it, and fall through into the same setup
    // ENTER would have started - just pointed at the demo instead of their
    // own code. Nothing to do but leave when the clone didn't come down;
    // cloneDemoAndEnter has already printed the commands to run by hand.
    demoDir = cloneDemoAndEnter();
    if (!demoDir) await debug.flushAndExit(1);
  }

  if (welcomeKey === 'h' || welcomeKey === 'H') {
    const { execSync } = await import('child_process');
    console.log('');
    console.log(`  ${dim(`Opening ${CALENDLY_URL} in your browser...`)}`);
    console.log('');
    try {
      if (process.platform === 'darwin') execSync(`open "${CALENDLY_URL}"`);
      // The empty "" is the window title: without it `start` takes the
      // quoted URL as the title and opens a blank console instead.
      else if (process.platform === 'win32') execSync(`start "" "${CALENDLY_URL}"`);
      else execSync(`xdg-open "${CALENDLY_URL}"`);
    } catch {}
    await debug.flushAndExit(0);
  }

  // ENTER: sign in, then continue normal setup.
  // Clear the viewport + scrollback so the welcome doesn't linger.
  clearScreen();
  if (!onboarding && (welcomeKey === '\r' || welcomeKey === '\n')) {
    const session = await signIn({
      pressed: true,
      note: [
        'Connect via GitHub in your browser (Google works too).',
        "Come back here once you're done and we'll carry on.",
      ],
    });
    if (!session.ok) {
      reportSignInFailure(session, { retry: 'init' });
      await debug.flushAndExit(1);
    }
    welcomeSessionToken = session.token;
    // The sign-in prompt has done its job; start the next screen at the top.
    if (!session.cached) clearScreen();
  }
  } else {
    // Non-interactive (agent / CI / pipe): skip the animated welcome and its
    // ENTER / demo / human-handoff gate entirely - there's no TTY to drive
    // any of it, and an agent just needs setup to proceed.
    console.log('');
    console.log(`  ${bold('Restless')}: setting up in non-interactive mode.`);
    console.log('');
  }
  // ──────────────────────────────────────────────────────────────────────

  const plan = createPlanManager();

  // Logo + the four steps: the fixed part of the pre-setup screen. Anything
  // below it is a question, and questions get replaced rather than stacked -
  // so this is redrawable.
  function drawSetupHeader() {
    console.log('');
    // No separate printLogo() here - drawInitial draws the logo beside the
    // steps, the same frame the run itself uses, so nothing jumps when the
    // setup starts.
    plan.drawInitial();
    console.log('');
    // The welcome screen said what it cloned, but that screen is cleared by
    // now - and cleared again on the way to the alternatives picker. Part of
    // the header rather than one call site, so "which repo is this touching?"
    // is answerable from whichever screen the user is looking at.
    if (demoDir) {
      console.log(`  ${dim('Setting up on the demo repo at')} ${cyan(`./${path.basename(demoDir)}`)}`);
      console.log('');
    }
  }

  drawSetupHeader();
  const claudeInstalled = hasClaude();
  const codexInstalled = hasCodex();
  // Started now so its few seconds overlap the menu, and checked before
  // anything is installed or registered.
  const claudeSignedOutProbe = claudeInstalled ? claudeSignedOut() : Promise.resolve(false);
  // Three short promises beat a paragraph: the old copy explained the
  // architecture ("talks to our SDKs directly") when all anyone wants to know
  // is whose machine the AI runs on and whether anything leaves it.
  console.log(`  ${bold("Let's get you set up!")} Here's how it works:`);
  console.log('');
  console.log(`  ${dim('·')} We use your local Agent for setup`);
  console.log(`  ${dim('·')} Your code is never seen by Restless`);
  console.log(`  ${dim('·')} We won't upload anything until the end`);
  // No blank line here - the picker opens with one of its own.

  // Name the agent the user actually has. Offering "Claude or Codex" as a
  // first decision makes them choose a tool before they've agreed to the
  // approach; the alternatives live one level down, behind "No".
  const preferred = claudeInstalled || !codexInstalled ? 'claude' : 'codex';
  const preferredLabel = preferred === 'claude' ? 'Claude' : 'Codex';

  // `choice` keeps the meanings the branches below already handle:
  // 0 = Claude, 1 = Codex, 2 = book a call, 3 = learn more, 4 = copy a
  // prompt, 5 = manual setup.
  let choice;
  if (!isInteractive()) {
    // Non-interactive: never offer anything that needs a human. Prefer the
    // agent actually driving us - if Codex is running the CLI, `claude` may
    // not even be installed - then fall back to whatever's available so we
    // still surface a clear "install X" message if neither is.
    const agent = detectAgent();
    if (agent === 'codex' && codexInstalled) choice = 1;
    else if (agent === 'claude' && claudeInstalled) choice = 0;
    else if (claudeInstalled) choice = 0;
    else if (codexInstalled) choice = 1;
    else choice = 0;
    console.log(`  ${dim(`Using ${['Claude', 'Codex'][choice]} to run setup.`)}`);
  } else {
    const useAgent = await singleSelect(
      [
        {
          label: `Yes, use ${preferredLabel} ${dim('(recommended)')}`,
          hint: (preferred === 'claude' ? claudeInstalled : codexInstalled)
            ? `Runs locally on your machine. You'll see every change.`
            : `${preferredLabel} isn't installed yet - we'll show you how.`,
        },
        { label: 'No, other options', hint: 'Copy a prompt, set it up by hand, or talk to us first.' },
      ],
      { message: 'Is it okay if we set up using your Agent?', defaultIndex: 0 },
    );

    if (useAgent === 0) {
      choice = preferred === 'claude' ? 0 : 1;
    } else {
      // Replace, don't append. The three promises are about handing work to
      // their agent - moot once they've declined - and leaving the answered
      // question above the new one reads as two open questions at once.
      clearScreen();
      drawSetupHeader();
      const alt = await singleSelect(
        [
          { label: 'Copy a prompt for your Agent', hint: 'Paste it into any agent and it runs the setup itself.' },
          { label: 'Manual setup', hint: 'Do it by hand - we print the steps and the commands.' },
          { label: 'Book a quick installation call', hint: "We'll pair on it with you." },
          { label: 'Learn more', hint: 'Ask us anything about what setup does before deciding.' },
        ],
        { message: 'How would you like to set this up?', defaultIndex: 0 },
      );
      choice = [4, 5, 2, 3][alt];
    }
  }

  // Clear the viewport so after-selection stuff starts clean at the top.
  // Skip in non-interactive mode - clearing the scrollback just destroys the
  // output an agent is reading.
  if (isInteractive()) clearScreen();

  if (choice === 3) {
    // "Learn more" - a Q&A loop rather than a wall of text. Someone who
    // picked this has a specific worry (what gets read? what gets uploaded?
    // what happens to my middleware?), and a static page answers whichever
    // three we guessed at.
    console.log('');
    console.log(`  ${bold('Ask us anything about the setup')}`);
    console.log('');
    console.log(dim(`  What we touch, what we upload, how to undo it - anything.`));
    console.log(dim(`  Answered locally by ${preferredLabel}. Press ENTER on an empty line to leave.`));
    console.log('');

    const canAnswer = preferred === 'claude' ? claudeInstalled : codexInstalled;
    if (!canAnswer) {
      console.log(`  ${yellow('!')} ${preferredLabel} isn't installed, so we can't answer questions here.`);
      console.log('');
      console.log(`  The short version: we read your code locally to write an OpenAPI spec and`);
      console.log(`  wire in the SDK. Nothing is uploaded until the last step, when you sign in`);
      console.log(`  to claim the project.`);
      console.log('');
      await debug.flushAndExit(0);
    }
    setProvider(preferred);

    while (true) {
      const q = (await ask(`  ${cyan('?')} `)).trim();
      if (!q) break;
      console.log('');
      let answer;
      try {
        answer = await runAI(loadPrompt('learn-more-chat', { question: q, cli: CLI_NAME }), process.cwd());
      } catch (err) {
        answer = `Couldn't reach ${preferredLabel} (${err.message}).`;
      }
      for (const line of String(answer).trim().split('\n')) console.log(`  ${line}`);
      console.log('');
    }
    console.log('');
    console.log(`  Run ${cyan(`npx ${CLI_NAME} init`)} again when you're ready.`);
    console.log('');
    await debug.flushAndExit(0);
  }

  if (choice === 4) {
    // "Copy a prompt for your Agent" - the same playbook `init` prints when
    // it detects it's being run inside an agent, handed over for a paste.
    const { rootDir: promptRoot } = resolveProjectDirs(process.cwd());
    const promptText = buildAgentPlan({ rootDir: promptRoot, cli: CLI_NAME, agent: 'your agent' });
    const copied = copyToClipboard(promptText);

    console.log('');
    if (copied) {
      console.log(`  ${green('✓')} Copied to your clipboard.`);
      console.log('');
      console.log(`  Paste it into Claude Code, Codex, Cursor, or whatever you use. It has`);
      console.log(`  everything they need: the steps, the rules, and the commands to call.`);
    } else {
      console.log(`  ${bold('Paste this into your agent:')}`);
      console.log('');
      console.log(dim('  ─'.repeat(34)));
      for (const line of promptText.split('\n')) console.log(`  ${line}`);
      console.log(dim('  ─'.repeat(34)));
    }
    console.log('');
    console.log(dim(`  Your agent can also just run ${bold(`npx ${CLI_NAME} init`)}${'\x1b[2m'} itself - it prints these`));
    console.log(dim(`  same instructions when it detects an agent driving it.`));
    console.log('');
    await debug.flushAndExit(0);
  }

  if (choice === 5) {
    // "Manual setup" - real instructions now that each deterministic piece
    // has its own command. Previously this just offered to book a call.
    console.log('');
    console.log(`  ${bold('Setting up by hand')}`);
    console.log('');
    console.log(`  ${green('1.')} ${bold('Write an OpenAPI spec')} for your API at ${cyan('.restless/openapi.json')}, then:`);
    console.log(`     ${cyan(`npx ${CLI_NAME} register --oas .restless/openapi.json --dir <your-api-dir>`)}`);
    console.log(dim(`     Already have a spec? Point that command at it - any path works.`));
    console.log('');
    console.log(`  ${green('2.')} ${bold('Get your key')} (registers the project, writes ${cyan('RESTLESS_KEY')} to ${cyan('.env')}):`);
    console.log(`     ${cyan(`npx ${CLI_NAME} key`)}`);
    console.log('');
    console.log(`  ${green('3.')} ${bold('Install and wire the SDK.')} Install ${cyan('@restlessai/sdk')}, then follow:`);
    console.log(`     ${cyan(`npx ${CLI_NAME} guide sdk`)}`);
    console.log(dim(`     The one thing to get right: register the middleware above any auth`));
    console.log(dim(`     guard, so a rejected 401 still reaches the SDK.`));
    console.log('');
    console.log(`  ${green('4.')} ${bold('Check it.')} Start your server, then:`);
    console.log(`     ${cyan(`npx ${CLI_NAME} verify --url http://localhost:3000`)}`);
    console.log('');
    console.log(`  ${green('5.')} ${bold('Claim the project:')} ${cyan(`npx ${CLI_NAME} login`)}`);
    console.log('');
    console.log(dim(`  Stuck? ${bold(`npx ${CLI_NAME} init`)}${'\x1b[2m'} does all of this for you.`));
    console.log('');
    await debug.flushAndExit(0);
  }

  if (choice === 0 && !claudeInstalled) {
    console.log('');
    console.log(red('  ✗ Claude is not installed.\n'));
    console.log('  Install it with:');
    console.log(cyan('    npm install -g @anthropic-ai/claude-code'));
    console.log('');
    console.log(`  Then rerun ${cyan(`npx ${CLI_NAME} init`)}.\n`);
    await debug.flushAndExit(1);
  }

  if (choice === 1 && !codexInstalled) {
    console.log('');
    console.log(red('  ✗ Codex is not installed.\n'));
    console.log('  Install it with:');
    console.log(cyan('    npm install -g @openai/codex'));
    console.log('');
    console.log(`  Then rerun ${cyan(`npx ${CLI_NAME} init`)}.\n`);
    await debug.flushAndExit(1);
  }

  if (choice === 1 && !hasCodexAuth()) {
    console.log('');
    console.log(red("  ✗ Codex isn't logged in.\n"));
    console.log('  Sign in with:');
    console.log(cyan('    codex login'));
    console.log('');
    console.log(`  ${dim(`Or set ${cyan('OPENAI_API_KEY')}${'\x1b[2m'} in your env.`)}`);
    console.log('');
    console.log(`  Then rerun ${cyan(`npx ${CLI_NAME} init`)}.\n`);
    await debug.flushAndExit(1);
  }

  if (choice === 0 && await claudeSignedOutProbe) {
    console.log('');
    console.log(red("  ✗ Claude Code isn't logged in.\n"));
    console.log('  Sign in by running:');
    console.log(cyan('    claude'));
    console.log(`  ${dim(`and then ${cyan('/login')}${'\x1b[2m'} inside it.`)}`);
    console.log('');
    console.log(`  ${dim(`Or set ${cyan('ANTHROPIC_API_KEY')}${'\x1b[2m'} in your env.`)}`);
    console.log('');
    console.log(`  Then rerun ${cyan(`npx ${CLI_NAME} init`)}.\n`);
    await debug.flushAndExit(1);
  }

  // Pick the AI provider before any step calls runAI(). Manual / Learn-more
  // never reach here.
  if (choice === 0) setProvider('claude');
  else if (choice === 1) setProvider('codex');

  // The same choice in the two shapes the rest of the run needs: a label for
  // the screens ("Claude Code is reading your routes…") and a slug recorded
  // on the project as the agent that ran this setup.
  const setupAgent = ['claude', 'codex'][choice] || 'claude';
  const setupAiTool = setupAgent === 'codex' ? 'Codex' : 'Claude Code';

  // "Book a quick installation call" - hand off to a human.
  if (choice === 2) {
    console.log('');
    console.log(`  ${bold("Let's set it up together.")}`);
    console.log('');
    console.log(`  Pick a time that works and we'll walk through it with you - bring`);
    console.log(`  whatever's odd about your setup.`);
    console.log('');
    process.stdout.write(`  ${dim(`Press ENTER to open ${CALENDLY_URL} in your browser`)}`);
    while (true) {
      const k = await waitForKey();
      if (k === '\r' || k === '\n') break;
    }
    console.log('');
    console.log('');
    try {
      if (process.platform === 'darwin') execSync(`open "${CALENDLY_URL}"`);
      else if (process.platform === 'win32') execSync(`start "" "${CALENDLY_URL}"`);
      else execSync(`xdg-open "${CALENDLY_URL}"`);
    } catch {}
    await debug.flushAndExit(0);
  }
  // packageDir = where the user ran the command (scopes what we analyze)
  // rootDir = git root (where .restless/ lives)
  const { packageDir, rootDir } = resolveProjectDirs(process.cwd());

  // Pin the plan view; from here on, render() manages the whole screen.
  // No textual header - the logo + step list inside the plan is the heading.
  plan.setHeader(['']);
  plan.pin();
  setupInProgress = true;

  // With an onboarding session, every spinner status also becomes the page's
  // "happening right now" line, and the spec's endpoint count moves its bar.
  const setSpinner = onboarding
    ? onboarding.spinner(plan.setSpinner, (info) => {
      const fraction = endpointFraction(info);
      return fraction === null ? undefined : 12 + 23 * fraction;
    })
    : plan.setSpinner;
  onboarding?.startHeartbeat();
  onboarding?.status('Mapping your API', 10);

  // Step 1: Generate OAS file - always run so the user sees the intro screen,
  // even on re-runs where an OAS already exists. generateOas decides internally
  // whether to re-scan or reuse.
  const oasResult = await generateOas({
    packageDir,
    rootDir,
    update: plan.makeUpdater(0),
    setSpinner,
    aiTool: setupAiTool,
  });

  debug.log('discovered', {
    language: oasResult.detectedLanguage,
    framework: oasResult.detectedFramework,
    domain: oasResult.domain,
    apiRootDir: oasResult.apiRootDir,
  });

  // Build the SetupContext once we know the project shape. Every step
  // downstream reads from this object and writes back into it - no step
  // re-derives keyDelivery / envLoader / sdkLineSpec.
  //
  // `installDir` (where the dependency goes) and `apiDir` (where `.env` goes)
  // are the same directory by design - the SDK and the key it reads have to
  // land in the same project. They used to be computed by two separate
  // helpers, `resolveInstallDir` and `resolveApiDir`, which is how they were
  // able to disagree.
  const owningDir = resolveOwningDir(packageDir, oasResult.apiRootDir, oasResult.detectedLanguage);
  const ctx = createSetupContext({
    packageDir,
    rootDir,
    apiRootDir: oasResult.apiRootDir,
    installDir: owningDir,
    apiDir: owningDir,
    language: oasResult.detectedLanguage,
    framework: oasResult.detectedFramework,
    aiTool: setupAiTool,
    agent: setupAgent,
  });
  debug.log('setup-context', redactSetupContext(ctx));

  // Step 2: Install SDK. Order of subs (matches what the user sees):
  //   0. Install package
  //   1. Generate API key (delegated to prepareAccount via callback so the
  //      visible substep order matches the actual run order - install
  //      happens first, then key gen, then the AI wires the middleware)
  //   2. Configure SDK
  // The source-file edit in Configure SDK still triggers a watcher restart
  // that picks up the just-written .env from step 1.
  onboarding?.status('Installing the SDK', 40);
  await installSdk({
    ctx,
    update: plan.makeUpdater(1),
    setSpinner,
    prepareAccountStep: () => prepareAccount({ ctx, update: plan.makeUpdater(1), setSpinner }),
  });
  debug.log('setup-context-after-install', redactSetupContext(ctx));

  // Tag the debug log with the metrics project id so staff can join
  // back to the dashboard once the user claims this project (the same
  // UUID becomes Project.metricsId at claim time).
  const projectApi = loadSettings(rootDir).apis?.find((a) => a.projectId === ctx.projectId);
  debug.log('project', {
    id: ctx.projectId,
    name: projectApi?.name || null,
    domain: projectApi?.baseUrl || oasResult.domain || null,
  });

  // Still part of "Configure SDK" (sub 2), not a row of its own: semantic
  // verification of owner.id is an AI pass over the block the configure step
  // just wrote. It catches what the static heuristic in final-checks can't -
  // a tenant id pulled from req.body in a codebase where the static check
  // sees `req.user.tenantId` but the user object came from unsigned input
  // upstream.
  const verifyUpdate = plan.makeUpdater(1);
  verifyUpdate({ activeSub: 2, sub: { 0: 'done', 1: 'done' } });

  // These were the install's last two AI calls, run back to back, and both
  // only need the wired file - so the read-only one starts here and runs
  // under the owner.id pass instead of after it. `finalChecks` uses its
  // result only if the file is still byte-identical to what it reviewed,
  // since `verifyOwnerId` may rewrite the `owner.id` line; otherwise it
  // re-runs the review itself. See `startWiringReview`.
  const pendingReview = startWiringReview({ ctx });

  await verifyOwnerId({ ctx, update: (msg) => verifyUpdate({ ...msg, activeSub: 2 }), setSpinner });

  // Step 2 sub 3: Run final checks. Verifies the install is correct and
  // surfaces issues for the user to opt into fixing - it never edits the
  // SDK init line itself (that's the CLI's responsibility, not the AI's).
  const checks = await finalChecks({
    ctx,
    update: plan.makeUpdater(1),
    setSpinner,
    subIndex: 3,
    prevSubs: { 0: 'done', 1: 'done', 2: 'done' },
    pendingReview,
  });
  // The user can press on past failing checks, and setup lets them, but
  // they aren't fully set up, so the run ends with a bug-report offer.
  // Owner identity is the exception: leaving it unset or unconfirmed is the
  // user's call, and requests still flow, so it isn't a setup failure.
  const failing = (checks?.rows || []).filter((r) => !r.ok && r.kind !== 'owner-id');
  if (failing.length) {
    const labels = failing.map((r) => r.label).filter(Boolean);
    debug.markUnfinished(`setup checks still failing${labels.length ? ` (${labels.join(', ')})` : ''}`);
  }
  plan.makeUpdater(1)({ status: 'done', sub: { 0: 'done', 1: 'done', 2: 'done', 3: 'done' } });

  // Step 3: Test your setup (auto-detect the server, confirm the SDK sees
  // requests, and offer an AI fix loop when it doesn't).
  onboarding?.status('Testing your setup', 70);
  const tested = await testSetup({
    packageDir,
    rootDir,
    apiRootDir: oasResult.apiRootDir,
    setSpinner,
    update: plan.makeUpdater(2),
    domain: oasResult.domain,
    projectId: ctx.projectId,
    setupKey: ctx.setupKey,
    ctx,
  });
  // A failed or skipped test still moves on to the account step, which can
  // end on a celebration, so this is the record that the SDK never proved
  // it works.
  if (!tested?.success) debug.markUnfinished(TEST_UNFINISHED[tested?.diagnostic] || TEST_UNFINISHED.default);
  // The test step may have renewed the setup key mid-run; the claim must use the live one.
  if (tested?.setupKey) ctx.setupKey = tested.setupKey;

  // Step 4: Set up account (log in + upload OAS specs).
  const account = await setupAccount({
    rootDir,
    apiRootDir: oasResult.apiRootDir,
    update: plan.makeUpdater(3),
    setSpinner,
    apiKey: ctx.apiKey,
    projectId: ctx.projectId,
    setupKey: ctx.setupKey,
    sessionToken: welcomeSessionToken,
    onboarding,
  });

  setupInProgress = false;

  // These two lines, exactly, last. The dashboard's prompt tells a coding
  // agent that the first one means done. A slug means the project has an
  // owner, whether the session claimed it or the claim-link fallback did.
  if (onboarding && account?.slug) {
    console.log('');
    console.log(DONE_LINE);
    console.log(`${SITE_URL}/api/${account.slug}`);
  }

} else if (command === 'guide') {
  // ── npx restless guide [oas|sdk|<language>] ────────────────────────────
  // Hands out the same instruction sets the CLI's own model runs on, so a
  // calling agent works from the tested wording rather than an improvised
  // summary of it. Plain markdown on stdout - meant to be read by a model.
  const topic = (process.argv[3] || '').toLowerCase();

  if (topic === 'oas' || topic === 'spec' || topic === 'openapi') {
    const { rootDir: guideRoot, packageDir: guidePkgDir } = resolveProjectDirs(process.cwd());
    const guideSettings = loadSettings(guideRoot);
    const guideApi = guideSettings.apis?.[0];
    // Same deterministic base-URL guess the guided flow prefolds into its
    // user prompt - deploy manifests, env templates, the README. Handing the
    // agent a vetted candidate is what keeps localhost out of servers[0].url.
    const guess = guideApi?.baseUrl ? null : guessBaseUrl({ dirs: [guidePkgDir, guideRoot] });
    const domainInstruction = guess
      ? `${guess.url} (deterministic guess from ${guess.source} - verify it against the code; if it's wrong and you can't confirm the real public URL, ask the user)`
      : '(unknown. Ask the user for the API\'s PUBLIC base URL - never put localhost, 127.0.0.1, or a dev port in servers[0].url. If the user confirms no public URL exists, use a relative mount path like "/" instead)';
    // The prompt is normally rendered with values the guided run has already
    // worked out. Here the agent is the one who works them out, so the
    // placeholders that would carry them become instructions instead.
    const rendered = loadPrompt('generate-oas', {
      name: guideApi?.name || path.basename(guideRoot),
      oasFile: path.join(guideRoot, '.restless', 'openapi.json'),
      domain: guideApi?.baseUrl || domainInstruction,
      existingOasNote: '',
      internalNote: '',
      // The guided run pre-computes a route checklist and pastes it here.
      // You're the one reading the code, so the instruction takes its place -
      // otherwise the coverage rule below refers to a checklist that isn't there.
      endpointChecklist: 'Enumerate the routes yourself from the code first, and treat that list as the coverage checklist referred to below.',
      frameworkNote: '',
    });
    // Belt and braces: never leak raw template syntax into a model's context
    // if the prompt grows a placeholder this command doesn't know about.
    console.log(rendered.replace(/\{\{[a-zA-Z]+\}\}/g, '').replace(/\n{3,}/g, '\n\n'));
    await debug.flushAndExit(0);
  }

  // `guide sdk` must resolve to the language of THIS repo, not to JavaScript.
  // The agent playbook tells the reader to run exactly that command, so a
  // hardcoded default handed an agent working in a Django project the
  // Express/Next wiring instructions - confidently, and in full.
  //
  // Order: an explicit `guide python` wins, then what setup recorded in
  // .restless/settings.json, then a fresh detection pass, then JavaScript.
  let lang;
  if (topic && topic !== 'sdk') {
    lang = normalizeLanguage(topic);
  } else {
    const { rootDir: gRoot, packageDir: gPkg } = resolveProjectDirs(process.cwd());
    const recorded = loadSettings(gRoot).apis?.[0]?.language;
    if (recorded) {
      lang = normalizeLanguage(recorded);
    } else {
      let routed = [];
      try { routed = detectStack(gPkg).setupLanguages; } catch {}
      // Prefer a non-JS routed language: a Python repo with a package.json
      // for its frontend routes as both, and the SDK guide it needs is the
      // one for the API, not the one for the build tooling.
      lang = normalizeLanguage(routed.find((l) => l !== 'javascript' && l !== 'typescript') || routed[0] || 'javascript');
    }
  }
  // TypeScript shares the JavaScript guide.
  if (lang === 'typescript') lang = 'javascript';
  const guidePath = path.join(PKG_DIR, 'docs', 'sdks', `${lang}.md`);
  if (!fs.existsSync(guidePath) || lang.startsWith('_')) {
    // `_`-prefixed files are archived guides, not something to offer.
    const available = fs.readdirSync(path.join(PKG_DIR, 'docs', 'sdks'))
      .filter((f) => f.endsWith('.md') && !f.startsWith('_'))
      .map((f) => f.replace(/\.md$/, ''));
    console.log(red(`\n  ✗ No guide for "${topic}".\n`));
    console.log(`  Try: ${cyan(`npx ${CLI_NAME} guide oas`)} or ${cyan(`npx ${CLI_NAME} guide <${available.join('|')}>`)}\n`);
    debug.skipReport('unknown guide topic');
    await debug.flushAndExit(1);
  }
  console.log(fs.readFileSync(guidePath, 'utf8'));
  await debug.flushAndExit(0);

} else if (command === 'key') {
  // ── npx restless key [--json] [--inline] [--dir <apiRootDir>] [--email <e>] ─
  // Mint + register a project and put the key where the SDK will find it.
  // Ours to own: it generates a credential and registers it server-side,
  // which is not something a calling agent should improvise.
  const asJson = process.argv.includes('--json');
  const inline = process.argv.includes('--inline');
  const dirFlag = flagValue(process.argv, '--dir');
  // The address the user confirmed they sign in with. `login` sends it once the artifacts are staged,
  // and from then on the dashboard offers the project to whoever signs in with it.
  const emailFlag = readFlag(process.argv, '--email');
  const setupEmail = emailFlag.value?.trim().toLowerCase();
  if (emailFlag.present && !bugReport.isValidEmail(setupEmail)) {
    const msg = `--email needs the address the user signs in to Restless with${emailFlag.value ? `, not "${emailFlag.value}"` : ''}.`;
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    else console.log(red(`\n  ✗ ${msg}\n`));
    debug.skipReport('key: invalid --email');
    await debug.flushAndExit(1);
  }

  // --inline exists so a HUMAN can place the key themselves. An agent has
  // no use for the plaintext (the key goes into .env and the SDK reads it
  // from there), so printing it just parks a live credential in the agent's
  // transcript. Refuse by default; a human driving from inside an agent
  // shell can override with RESTLESS_INTERACTIVE=1.
  if (inline && isAgent() && process.env.RESTLESS_INTERACTIVE !== '1') {
    const msg = 'Refusing to print the key to an agent - it is written to .env and the SDK reads it from there. '
      + 'Nothing in setup needs it on stdout. (Human at the keyboard? Re-run with RESTLESS_INTERACTIVE=1.)';
    debug.log('error', { headline: msg });
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    else console.log(red(`\n  ✗ ${msg}\n`));
    await debug.flushAndExit(1);
  }
  const { rootDir: keyRoot, packageDir: keyPkgDir } = resolveProjectDirs(process.cwd());
  setGitRoot(findGitRoot(keyRoot) || keyRoot);

  const settingsForKey = loadSettings(keyRoot);
  const apiRootDir = apiDirKey(dirFlag || settingsForKey.apis?.[0]?.rootDir);
  // `npx restless key` runs standalone (the agent flow), so the language comes
  // from what setup recorded rather than from a live detection pass.
  const apiLanguage = settingsForKey.apis?.find((a) => a.rootDir === apiRootDir)?.language
    || settingsForKey.apis?.[0]?.language;
  const apiDir = resolveOwningDir(keyPkgDir, apiRootDir, apiLanguage);

  // Reuse a key that's already on disk rather than minting a second one for
  // the same project - a re-run that swaps the key underneath a running
  // server sends its logs to a project nobody is looking at.
  const existingEnvFile = findExistingEnvFile(apiDir, keyRoot);
  const existingKey = existingEnvFile ? existingRestlessKey(existingEnvFile) : null;
  let apiKey = existingKey || generateWriteKey();

  // An on-disk key is only reusable when we can prove which project it
  // belongs to - settings, or the creds this machine saved when it first
  // registered it. Re-registering an unproven key mints a project that
  // ingress will never route the key's uploads to (the unrecoverable
  // stale-key state), so an unrecognized key gets replaced instead.
  let result = null;
  let replacedStaleKey = false;
  try {
    if (existingKey) {
      result = await ensureProject({ rootDir: keyRoot, apiRootDir, apiKey, registerUnknown: false });
      if (!result) {
        apiKey = generateWriteKey();
        replacedStaleKey = true;
      }
    }
    if (!result) result = await ensureProject({ rootDir: keyRoot, apiRootDir, apiKey });
  } catch (err) {
    debug.log('error', { headline: err.message });
    if (asJson) console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
    else console.log(red(`\n  ✗ ${err.message}\n`));
    await debug.flushAndExit(1);
  }
  const { projectId, reused: reusedProject, recovered: recoveredProject } = result;
  // A claimed project has its owner already, so there is nothing for `login` to link.
  const emailSaved = setupEmail && !result.claimed ? rememberSetupEmail(projectId, setupEmail) : false;

  let envFile = null;
  if (!inline && replacedStaleKey) {
    envFile = existingEnvFile;
    replaceRestlessKey(existingEnvFile, apiKey);
  } else if (!inline && !existingKey) {
    envFile = existingEnvFile || path.join(apiDir, '.env');
    const line = `RESTLESS_KEY=${apiKey}`;
    if (existingEnvFile) safeAppendFileSync(envFile, `\n${line}\n`);
    else safeWriteFileSync(envFile, `${line}\n`);
  } else if (existingKey) {
    envFile = existingEnvFile;
  }

  const rel = envFile ? path.relative(keyPkgDir, envFile) : null;
  // Whether a naive `git add -A` would stage the key. true = safe, false =
  // it would, null = no git here so the question doesn't apply.
  const envIgnoredByGit = envFile ? isGitIgnored(envFile, keyRoot) : null;
  if (asJson) {
    const payload = {
      ok: true, projectId, envFile: rel, envIgnoredByGit,
      reusedExistingKey: !!existingKey && !replacedStaleKey,
      reusedProject: !!reusedProject,
      ...(recoveredProject && { recoveredProject: true }),
      ...(replacedStaleKey && { replacedStaleKey: true }),
      ...(setupEmail && { emailSaved }),
    };
    // The plaintext key reaches stdout only when --inline asked for exactly
    // that. In the default flow it's already in .env; echoing it again would
    // put a live credential in agent transcripts and shell history.
    if (inline) payload.apiKey = apiKey;
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log('');
    if (replacedStaleKey) {
      console.log(`  ${yellow('!')} The RESTLESS_KEY already in ${bold(rel || '.env')} doesn't match any project this`);
      console.log(`    machine set up, and re-registering an old key splits logs across projects.`);
    }
    const projectLine = recoveredProject
      ? 'Re-adopted the project this key was first registered to'
      : reusedProject ? 'Using the project from your last setup' : 'Project registered';
    console.log(`  ${green('✓')} ${projectLine} ${dim(`(${projectId})`)}.`);
    if (rel) {
      const keyLine = replacedStaleKey ? 'Minted a fresh key and updated'
        : existingKey ? 'Using the key already in' : 'Wrote RESTLESS_KEY to';
      console.log(`  ${green('✓')} ${keyLine} ${bold(rel)}.`);
    } else {
      console.log(`  ${bold('RESTLESS_KEY')}=${apiKey}`);
    }
    if (setupEmail && !result.claimed) {
      console.log(emailSaved
        ? `  ${green('✓')} ${cyan(`npx ${CLI_NAME} login`)} will link this project to ${bold(setupEmail)}.`
        : `  ${yellow('!')} Couldn't record ${bold(setupEmail)}. The claim link from ${cyan(`npx ${CLI_NAME} login`)} still works.`);
    }
    if (envIgnoredByGit === false) {
      console.log(`  ${yellow('!')} ${bold(rel)} is ${bold('not')} ignored by git - add it to ${bold('.gitignore')} before you commit.`);
    }
    console.log('');
    console.log(dim(`  Keep this key out of source control. Restart your server so it picks it up.`));
    console.log('');
  }
  // In a setup the dashboard started (`init <token>`), each command the agent
  // runs moves the onboarding page along.
  resumeSession(keyRoot)?.status('Project registered', 50);
  await debug.flushAndExit(0);

} else if (command === 'register') {
  // ── npx restless register --oas <file> [--dir <d>] [--name <n>] ────────
  // Record a spec an agent just wrote into `.restless/settings.json`, which
  // is what the SDK reads at startup and what later commands look up.
  const oasFlag = flagValue(process.argv, '--oas');
  if (!oasFlag) {
    console.log(red('\n  ✗ Missing --oas <file>.\n'));
    console.log(`  Usage: ${cyan(`npx ${CLI_NAME} register --oas .restless/openapi.json --dir api --name "My API"`)}\n`);
    debug.skipReport('register: missing --oas');
    await debug.flushAndExit(1);
  }
  const { rootDir: regRoot, packageDir: regPkgDir } = resolveProjectDirs(process.cwd());
  setGitRoot(findGitRoot(regRoot) || regRoot);

  const oasAbs = path.isAbsolute(oasFlag) ? oasFlag : path.resolve(process.cwd(), oasFlag);
  if (!fs.existsSync(oasAbs)) {
    console.log(red(`\n  ✗ No such file: ${oasFlag}\n`));
    debug.skipReport('register: no such file');
    await debug.flushAndExit(1);
  }
  let oasDoc;
  let oasText;
  try {
    oasText = fs.readFileSync(oasAbs, 'utf8');
    oasDoc = JSON.parse(oasText);
  } catch (err) {
    console.log(red(`\n  ✗ ${oasFlag} is not valid JSON: ${err.message}\n`));
    console.log(dim('  Fix the spec and re-run - the SDK and the dashboard both parse this file.\n'));
    debug.reportAfterRetry();
    await debug.flushAndExit(1);
  }

  // The spec's servers[0].url becomes the API's public base URL on the
  // dashboard, and the spec itself gets uploaded. Localhost and dev ports
  // must not ship - refuse here, where the agent still has to fix it before
  // the flow can continue, rather than warn and hope.
  const serverCheck = checkOasServers(oasDoc);
  if (!serverCheck.ok && !process.argv.includes('--allow-local-servers')) {
    console.log(red(`\n  ✗ servers[0].url is ${bold(serverCheck.url)} - a local/dev address, not a public base URL.`));
    console.log(`  This spec gets uploaded to the dashboard, so localhost and dev ports can't ship in it.`);
    console.log(`  Set ${cyan('servers[0].url')} to the API's real public URL - ask your user if you can't`);
    console.log(`  confirm it - or use a relative mount path like ${cyan('"/"')} if no public URL exists.`);
    console.log(dim(`  Intentional? Re-run with --allow-local-servers.\n`));
    debug.reportAfterRetry();
    await debug.flushAndExit(1);
  }

  // Checked here, not at upload time: an agent can still trim the spec now,
  // where at claim time the user just hears their new project has none.
  const upload = readSpecForUpload(oasAbs, oasFlag);
  if (!upload.ok) {
    debug.log('error', { headline: upload.error });
    console.log(red(`\n  ✗ ${upload.error}`));
    if (upload.detail) console.log(dim(`  ${upload.detail}`));
    console.log(dim('  The spec is uploaded as one document, so every $ref has to resolve.\n'));
    await debug.flushAndExit(1);
  }
  const oasBytes = Buffer.byteLength(upload.raw, 'utf8');
  if (oasBytes > MAX_OAS_BYTES) {
    const mb = (n) => `${(n / (1024 * 1024)).toFixed(1)} MB`;
    console.log(red(`\n  ✗ ${oasFlag} is ${mb(oasBytes)} - over the ${mb(MAX_OAS_BYTES)} the dashboard accepts.`));
    console.log(`  A spec this size won't upload, so the project would claim without one.`);
    console.log(`  Trim it and re-run: drop unused schemas, or split the API into`);
    console.log(`  more than one project and register each spec separately.\n`);
    debug.reportAfterRetry();
    await debug.flushAndExit(1);
  }

  const apiRootDir = apiDirKey(flagValue(process.argv, '--dir'));
  const name = flagValue(process.argv, '--name') || oasDoc?.info?.title || path.basename(regRoot);
  const oasRel = path.relative(regRoot, oasAbs);
  const settings = loadSettings(regRoot);
  // A stub from `key` running first carries the projectId under a guessed
  // rootDir of '.'. Adopt it rather than adding a second entry: that would
  // split projectId and spec, and `login` would claim a spec-less project.
  const stub = settings.apis?.length === 1 && settings.apis[0].projectId && !settings.apis[0].oasFile
    ? settings.apis[0]
    : null;
  // upsertApi matches on id first; without one it would push a duplicate and
  // the "Moved" line below would describe a move that did not happen.
  if (stub && !stub.id) stub.id = crypto.randomUUID();
  const existing = settings.apis?.find((a) => apiDirKey(a.rootDir) === apiRootDir) || stub;
  const movedFrom = stub && existing === stub && apiDirKey(stub.rootDir) !== apiRootDir ? apiDirKey(stub.rootDir) : null;
  // Only a plausible public URL is worth recording as baseUrl. Relative
  // servers and --allow-local-servers overrides keep whatever was there -
  // and a local address recorded by an older CLI gets scrubbed rather than
  // carried forward. A local URL never becomes the dashboard's idea of
  // this API.
  const publicBaseUrl = serverCheck.ok && !serverCheck.relative ? serverCheck.url : null;
  const keptBaseUrl = isPlausibleBaseUrl(existing?.baseUrl) ? existing.baseUrl : undefined;
  upsertApi(settings, {
    ...(existing || {}),
    name,
    rootDir: apiRootDir,
    oasFile: oasRel,
    oasSource: existing?.oasSource || { kind: 'agent' },
    baseUrl: publicBaseUrl || keptBaseUrl,
    requestIdPrefix: usablePrefix(existing?.requestIdPrefix, name),
    lastSyncedAt: new Date().toISOString(),
  });
  saveSettings(regRoot, settings);

  const ops = countOperations(oasDoc);
  console.log('');
  console.log(`  ${green('✓')} Registered ${bold(name)} ${dim(`(${ops} endpoint${ops === 1 ? '' : 's'})`)}.`);
  if (movedFrom) {
    console.log(`  ${yellow('!')} Moved the API ${bold(`npx ${CLI_NAME} key`)} registered at ${bold(movedFrom)} to ${bold(apiRootDir)}, keeping its project.`);
  }
  console.log(`  ${dim(`.restless/settings.json now points at ${oasRel}. Commit .restless/ with your code.`)}`);
  console.log('');
  resumeSession(regRoot)?.status(`OpenAPI file ready (${ops} endpoint${ops === 1 ? '' : 's'})`, 35);
  await debug.flushAndExit(0);

} else if (command === 'verify') {
  // ── npx restless verify --url <base> [--path /x] [--json] ──────────────
  // One real request, then read the response headers. Ours to own because
  // the verdict comes from headers the SDK sets, not from the status code -
  // a captured 401 is a pass, and that trips people (and agents) up.
  const asJson = process.argv.includes('--json');
  const urlFlag = flagValue(process.argv, '--url') || 'http://localhost:3000';
  const pathFlag = flagValue(process.argv, '--path') || '/';
  const base = normalizeBaseUrl(urlFlag) || urlFlag;
  const target = `${base}${pathFlag.startsWith('/') ? '' : '/'}${pathFlag}`;

  // Taken before the probe fires; the 15s back-window absorbs clock skew and
  // the SDK's upload batching, same as the guided test step.
  const since = new Date(Date.now() - 15000).toISOString();

  let raw = null;
  try {
    raw = execSync(`curl -i -sS --max-time 10 ${JSON.stringify(target)}`, {
      encoding: 'utf8', timeout: 12000, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    raw = null;
  }

  const result = { url: target };
  if (raw === null) {
    result.state = 'unreachable';
    result.detail = 'Nothing answered at that address.';
  } else {
    const { headers } = splitCurlIncludeOutput(raw);
    const diag = diagnoseFromHeaders(headers);
    result.state = diag.state;
    result.status = parseStatus(raw);
    if (diag.requestId) result.requestId = diag.requestId;

    // Second half of the verdict. A clean header only proves the SDK
    // captured the request; a log arriving in the registered project proves
    // the key maps where this setup thinks it does. Nothing landing after a
    // clean header is the stale-key signature - the exact failure that used
    // to sail through this command and surface as an empty dashboard.
    // `landed: null` = no registered project to poll, header is all we have.
    if (diag.state === 'ok') {
      const { rootDir: verifyRoot } = resolveProjectDirs(process.cwd());
      const entry = loadSettings(verifyRoot).apis?.find((a) => a.projectId) || null;
      const creds = entry?.projectId ? loadProjectCreds(entry.projectId) : null;
      if (creds?.setupKey) {
        const poll = await pollForLandedLog({ projectId: entry.projectId, setupKey: creds.setupKey, since });
        result.landed = poll.landed;
        if (poll.unauthorized) result.state = 'setup-expired';
        else if (!poll.landed) result.state = 'stale-key';
      } else {
        result.landed = null;
      }
    }

    if (result.state !== 'ok') {
      const { guidance } = fixContext(result.state, { localBase: base, cli: CLI_NAME });
      if (guidance) result.fix = guidance;
    }
  }

  // The SDK guide tells installers who can't find a stable owner id to
  // leave the 'NEEDS_CONFIGURATION' placeholder, and promises "the CLI
  // greps for them and asks the user." This is that grep for the agent
  // flow: capture can pass while the setup is still unfinished, so the
  // check fails until a real owner id replaces the placeholder.
  const placeholderFiles = findOwnerIdPlaceholders(resolveProjectDirs(process.cwd()).rootDir);
  if (placeholderFiles.length) {
    result.ownerIdNeedsConfiguration = true;
    result.ownerIdFiles = placeholderFiles;
    result.ownerIdFix =
      "owner.id is still the 'NEEDS_CONFIGURATION' placeholder. Ask the user which field in " +
      'their data model is the permanent, immutable owner id (a database primary key or ' +
      'workspace/tenant UUID - never an email, username, or API key), update the owner block ' +
      'in the setup callback, restart the server, and re-run this check.';
  }
  result.ok = result.state === 'ok' && !result.ownerIdNeedsConfiguration;

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const desc = describeDiagnosis(result.state, { localBase: base, attempt: 99 });
    console.log('');
    console.log(`  ${desc.icon}  ${desc.lines[0]}`);
    for (const l of desc.lines.slice(1)) console.log(`     ${l}`);
    if (result.landed) console.log(`     ${green('✓')} The log landed in your project too.`);
    if (result.status) console.log(dim(`     (HTTP ${result.status} - a rejected request still counts, as long as the SDK saw it.)`));
    if (result.ownerIdNeedsConfiguration) {
      console.log('');
      console.log(`  ${yellow('⚠')}  owner.id is still ${bold("'NEEDS_CONFIGURATION'")} in ${result.ownerIdFiles.join(', ')}.`);
      console.log(`     Ask the user which field is the permanent owner id (a db primary key or`);
      console.log(`     workspace UUID), update the setup callback, restart, and re-run this check.`);
    }
    console.log('');
  }
  // An agent runs this in a loop while it fixes things, so a failure is
  // offered as a bug report only once the fix above has been tried.
  if (!result.ok) {
    debug.log('error', {
      headline: result.ownerIdNeedsConfiguration && result.state === 'ok'
        ? "verify: owner.id is still 'NEEDS_CONFIGURATION'"
        : `verify: ${result.state}${result.detail ? ` - ${result.detail}` : ''}`,
    });
    debug.reportAfterRetry();
  }
  // Only a pass is news for the onboarding page: a failing check is one the
  // agent is about to fix and run again.
  if (result.ok) resumeSession(resolveProjectDirs(process.cwd()).rootDir)?.status('A live request reached Restless', 80);
  await debug.flushAndExit(result.ok ? 0 : 1);

} else if (command === 'login' || command === 'claim') {
  // ── npx restless login ─────────────────────────────────────────────────
  // Prints the claim URL. The setup key is handed to the server up front
  // and keyed by an opaque token, so it never lands in browser history,
  // an OAuth referer, or a screen share.
  const asJson = process.argv.includes('--json');
  const { rootDir: loginRoot } = resolveProjectDirs(process.cwd());
  const loginSettings = loadSettings(loginRoot);
  const entry = loginSettings.apis?.find((a) => a.projectId) || null;
  const creds = entry?.projectId ? loadProjectCreds(entry.projectId) : null;

  if (!creds?.setupKey) {
    const msg = entry?.projectId
      ? `No stored setup key for project ${entry.projectId}.`
      : 'This project has no Restless project yet.';
    debug.log('error', { headline: msg });
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    else {
      console.log(red(`\n  ✗ ${msg}\n`));
      console.log(`  Run ${cyan(`npx ${CLI_NAME} key`)} first.\n`);
    }
    await debug.flushAndExit(1);
  }

  // Stage the spec + settings BEFORE minting the login token. The claim
  // flow attaches whatever is pending at claim time - a login link handed
  // out without this upload claims an empty project (no endpoints, no
  // settings), which is exactly how the agent flow used to end.
  // Legacy creds files kept the write key in plaintext rather than its hash.
  const writeKeyHash = creds.apiKeyHash || (creds.apiKey ? hashWriteKey(creds.apiKey) : null);
  // Set when this setup began as `init <token>` from the dashboard: the token
  // was kept for this moment, and claims the project with no link to open.
  const loginSession = resumeSession(loginRoot);
  loginSession?.status('Uploading to Restless', 92);
  let artifacts;
  let setupKey;
  try {
    ({ artifacts, setupKey } = await stageForClaim({
      rootDir: loginRoot, projectId: entry.projectId, setupKey: creds.setupKey, writeKeyHash,
    }));
  } catch (err) {
    debug.log('error', { headline: err.message });
    if (asJson) console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
    else console.log(red(`\n  ✗ ${err.message}\n`));
    await debug.flushAndExit(1);
  }

  // Only once staging fully succeeded: after a claim the server refuses staged uploads, so linking
  // early or after a failed upload lets the dashboard claim a project without its spec or settings.
  const stagingFailed = artifacts.oas === 'failed' || artifacts.settings === 'failed';

  // ── Claim through the dashboard's session ──────────────────────────────
  // Skipped for a project that already has an owner. Anything short of a
  // claim falls through to the claim link below, as if there were no session.
  if (loginSession && artifacts.oas !== 'claimed') {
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
      await debug.flushAndExit(1);
    }
    loginSession.status('Connecting to your account', 97);
    const claim = await claimThroughSession({
      session: loginSession, rootDir: loginRoot, projectId: entry.projectId, setupKey, writeKeyHash,
    });
    if (claim.setupKey) setupKey = claim.setupKey;
    if (claim.outcome === 'claimed') {
      const url = `${SITE_URL}/api/${claim.slug}`;
      if (asJson) {
        console.log(JSON.stringify({
          ok: true, claimed: true, message: DONE_LINE, url, projectSlug: claim.slug,
          projectId: entry.projectId, uploads: artifacts,
        }, null, 2));
      } else {
        console.log('');
        if (artifacts.oas === 'uploaded') {
          console.log(`  ${green('✓')} Uploaded your OpenAPI spec${artifacts.endpoints ? dim(` (${artifacts.endpoints} endpoints)`) : ''}.`);
        }
        console.log(`  ${green('✓')} Connected to the account that started this setup. Nothing to open.`);
        console.log('');
        // These two lines, exactly, last: the first one means done.
        console.log(DONE_LINE);
        console.log(url);
      }
      await debug.flushAndExit(0);
    }
    debug.log('login.session-fallback', { outcome: claim.outcome, reason: claim.reason });
  }
  const emailLinked = !creds.setupEmail || artifacts.oas === 'claimed' ? null
    : stagingFailed ? false
    : await saveSetupEmail({ projectId: entry.projectId, setupKey, email: creds.setupEmail });

  const token = crypto.randomBytes(16).toString('hex');
  try {
    const res = await fetch(`${SITE_URL}/api/auth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, projectId: entry.projectId, setupKey }),
    });
    if (!res.ok) {
      // The server explains a refusal (an expired or spent key) better than a bare status does.
      const body = await res.json().catch(() => null);
      throw new Error(body?.message || `HTTP ${res.status}`);
    }
  } catch (err) {
    const msg = `Couldn't prepare the login link (${err.message}).`;
    debug.log('error', { headline: msg });
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    else console.log(red(`\n  ✗ ${msg}\n`));
    await debug.flushAndExit(1);
  }

  // Short form of `/login?token=<token>`; the site redirects it there.
  // People retype this out of a terminal, so keep it as short as possible.
  const loginUrl = `${SITE_URL}/init/${token}`;
  if (asJson) {
    console.log(JSON.stringify({
      ok: true, loginUrl, projectId: entry.projectId, uploads: artifacts,
      ...(emailLinked !== null && { emailLinked }),
    }, null, 2));
  } else {
    console.log('');
    if (artifacts.oas === 'uploaded') {
      console.log(`  ${green('✓')} Uploaded your OpenAPI spec${artifacts.endpoints ? dim(` (${artifacts.endpoints} endpoints)`) : ''}.`);
    } else if (artifacts.oas === 'claimed') {
      // Not a failure: the project already has an owner, so there is no
      // pending slot to stage into. The link below is still printed - it
      // just resolves to a project that is already theirs.
      console.log(`  ${green('✓')} This project is already claimed.`);
      console.log(`  ${dim(`To push a spec change to the dashboard, run ${cyan(`npx ${CLI_NAME} update`)}.`)}`);
    } else if (artifacts.oas === 'failed') {
      // Name the remedy: this used to be a lone warning above a claim URL that
      // looked successful, so the project stayed specless indefinitely.
      console.log(`  ${yellow('!')} ${artifacts.error || 'OAS upload failed.'}`);
      console.log(`  ${bold('The project will claim without a spec.')} Fix the error above, then after`);
      console.log(`  claiming run ${cyan(`npx ${CLI_NAME} update`)} to push it - nothing else retries this.`);
    }
    if (emailLinked) {
      console.log(`  ${green('✓')} Signing in as ${bold(creds.setupEmail)} also finds this project, link or no link.`);
    } else if (emailLinked === false && stagingFailed) {
      console.log(`  ${yellow('!')} Not linking ${bold(creds.setupEmail)} until the upload succeeds. Re-run ${cyan(`npx ${CLI_NAME} login`)} after fixing it.`);
    }
    console.log(`  ${bold('Open this to claim your project:')}`);
    console.log(`  ${cyan(loginUrl)}`);
    if (isAgent()) {
      console.log('');
      console.log(dim('  Setup finishes when your user opens this link: it connects the project to'));
      console.log(dim('  their account, which is where their logs become visible. It goes stale'));
      console.log(dim('  after a few hours. Pass that along plainly, and make the link the LAST'));
      console.log(dim('  line of your summary - it is their one next action.'));
    }
    console.log('');
  }
  await debug.flushAndExit(0);

} else if (command === 'reset') {
  const cwd = process.cwd();
  const { rootDir: resetRoot } = resolveProjectDirs(cwd);
  // Read the language BEFORE `.restless/` is deleted below - it is the only
  // record of what this project was set up as, and the grep for SDK wiring
  // needs it. Falls back to JavaScript, which is what every pre-Python
  // project recorded (or omitted).
  const resetLanguage = loadSettings(resetRoot).apis?.[0]?.language || 'javascript';
  const resetSdkName = getSdkWriter(resetLanguage).descriptor.packageSpecifier;

  console.log('');
  console.log(`  ${bold(yellow('This will reset Restless from this project.'))}`);
  console.log('');
  console.log(`  About to:`);
  console.log(`    ${dim('•')} Remove the ${cyan('.restless/')} directory`);
  console.log(`    ${dim('•')} Uninstall ${cyan(resetSdkName)} from your project manifests`);
  console.log(`    ${dim('•')} Ask AI to strip SDK setup code from your source files`);
  console.log(`    ${dim('•')} Remove ${cyan('RESTLESS_KEY')} from any ${cyan('.env*')} files`);
  console.log('');
  process.stdout.write(`  Continue? ${dim('[y/N] ')}`);
  const confirmed = await askYesNo('', { defaultValue: false });
  if (!confirmed) {
    console.log(dim('\n  Cancelled.\n'));
    await debug.flushAndExit(0);
  }

  console.log('');

  // a. Remove .restless/
  const restlessDir = path.join(resetRoot, '.restless');
  if (fs.existsSync(restlessDir)) {
    fs.rmSync(restlessDir, { recursive: true, force: true });
    console.log(green('  ✓ Removed .restless/'));
  } else {
    console.log(dim('  • No .restless/ directory found.'));
  }

  // b. Uninstall @restlessai/sdk from every package.json in the tree
  // (excluding node_modules and other obvious skip dirs).
  function findPackageJsons(root) {
    return listFiles(root, ['package.json']).map((f) => path.resolve(root, f));
  }

  // Only npm can remove a dependency for the user safely (see
  // `descriptor.autoUninstall`). Everything else gets told which manifest
  // still lists the SDK.
  //
  // This used to be a `=== 'python'` check on both sides, so Ruby and Go fell
  // through to the npm path: `api reset` on a Rails-plus-React repo scanned the
  // frontend's package.json, found no gem, and reported nothing to remove -
  // while in the worst case running `npm uninstall` in a directory that had
  // nothing to do with the SDK it was asked to remove.
  const resetWriter = getSdkWriter(resetLanguage);
  let uninstalledCount = 0;

  if (!resetWriter.descriptor.autoUninstall) {
    const listing = resetWriter.descriptor.manifests
      .map((m) => path.join(resetRoot, m))
      .filter((f) => {
        try { return fs.readFileSync(f, 'utf8').includes(resetSdkName); } catch { return false; }
      });
    if (listing.length) {
      for (const f of listing) {
        console.log(yellow(`  ! ${resetSdkName} is still listed in ${path.relative(resetRoot, f)} - remove that line and re-sync your environment.`));
      }
    } else {
      console.log(dim(`  • ${resetSdkName} not listed in any manifest.`));
    }
    uninstalledCount = listing.length;
  } else {
    for (const pkgPath of findPackageJsons(resetRoot)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const inDeps = pkg.dependencies && resetSdkName in pkg.dependencies;
        const inDev = pkg.devDependencies && resetSdkName in pkg.devDependencies;
        if (!inDeps && !inDev) continue;
        const pkgDir = path.dirname(pkgPath);
        const rel = path.relative(resetRoot, pkgPath) || 'package.json';
        try {
          execSync(`npm uninstall ${resetSdkName}`, { cwd: pkgDir, stdio: 'pipe' });
          console.log(green(`  ✓ Uninstalled ${resetSdkName} in ${rel}`));
          uninstalledCount++;
        } catch {
          console.log(yellow(`  ! Could not run npm uninstall in ${rel} - remove manually.`));
        }
      } catch {}
    }
    if (uninstalledCount === 0) {
      console.log(dim(`  • ${resetSdkName} not listed in any package.json.`));
    }
  }

  // d. Strip RESTLESS_KEY from .env files (no AI - we never let the model
  // read secret files). Plain regex on every .env* we can find.
  function findEnvFiles(root) {
    return listFiles(root, ['.env*']).map((f) => path.resolve(root, f));
  }

  const envFiles = findEnvFiles(resetRoot);
  let envStripped = 0;
  for (const envPath of envFiles) {
    try {
      const original = fs.readFileSync(envPath, 'utf8');
      const next = original
        .split('\n')
        .filter((line) => !/^\s*(export\s+)?RESTLESS_KEY\s*=/.test(line))
        .join('\n');
      if (next !== original) {
        fs.writeFileSync(envPath, next);
        const rel = path.relative(resetRoot, envPath);
        console.log(green(`  ✓ Removed RESTLESS_KEY from ${rel}`));
        envStripped++;
      }
    } catch {}
  }
  if (envStripped === 0) {
    console.log(dim('  • No RESTLESS_KEY entries found in .env files.'));
  }

  // c. Ask AI to remove SDK setup code from source files. Run last so
  // the model sees a project that's already half-cleaned (no .restless,
  // no package dep) - lower chance it tries to "fix" what we just
  // removed. We never tell it about the .env step; the prompt forbids
  // reading those anyway.
  // Language-aware: the default grep looks for `@restlessai/sdk` in JS files,
  // so on a Python project reset would report "nothing to remove" and leave
  // the wiring in place. `.restless/` is deleted by the time we get here, so
  // read the language before that happens (captured above as `resetLanguage`).
  // Same `resetWriter` the uninstall step above resolved.
  const sdkFiles = resetWriter.candidateWiringFiles(resetRoot);
  if (sdkFiles.length === 0) {
    console.log(dim(`  • No ${resetWriter.descriptor.packageSpecifier} references in source files.`));
  } else {
    const claudeOk = hasClaude();
    const codexOk = hasCodex() && hasCodexAuth();
    if (!claudeOk && !codexOk) {
      console.log(yellow('  ! No AI tool available - skipped source cleanup. References remain in:'));
      for (const f of sdkFiles) console.log(dim(`      ${f}`));
    } else {
      setProvider(claudeOk ? 'claude' : 'codex');
      console.log('');
      console.log(`  ${dim('Asking')} ${cyan(claudeOk ? 'Claude' : 'Codex')} ${dim('to strip SDK setup code from your source...')}`);
      try {
        const prompt = loadPrompt('remove-sdk', {
          ...languagePromptVars(resetLanguage),
          files: sdkFiles.map((f) => `- ${f}`).join('\n'),
        });
        await runAI(prompt, resetRoot);
        console.log(green('  ✓ Source cleanup complete.'));
      } catch (err) {
        console.log(yellow(`  ! AI cleanup failed: ${err.message}`));
        console.log(dim('    References that may remain:'));
        for (const f of sdkFiles) console.log(dim(`      ${f}`));
      }
    }
  }

  console.log('');
  console.log(green('  ✓ Reset complete.'));
  console.log('');
  await debug.flushAndExit(0);
} else if (command === 'telemetry') {
  // `status` | `enable` | `disable`, mirroring `vercel telemetry`. Bare
  // `telemetry` is `status`, because someone typing it wants to know where
  // they stand, not to be told they mistyped.
  const sub = process.argv[3] || 'status';
  const { mode, reason, endpoint, anonymousId: anonId } = telemetry.describeStatus();

  if (sub === 'status') {
    // Spell out WHICH rule decided it. "Disabled" with no reason is the
    // kind of answer that turns into a support thread.
    const explain = {
      'debug-mode': 'RESTLESS_TELEMETRY_DEBUG=1 - collected and printed, never sent',
      'env-disabled': 'RESTLESS_TELEMETRY_DISABLED=1 is set for this run',
      'do-not-track': 'DO_NOT_TRACK=1 is set',
      'opted-out': `you ran \`${CLI_NAME} telemetry disable\``,
      forced: 'RESTLESS_TELEMETRY_FORCE=1 is set',
      'linked-install': 'this is a local checkout or npm link, not a published install',
      'default-on': 'on by default; opt out any time',
    }[reason] || reason;

    console.log('');
    console.log(`  Telemetry is ${mode === 'on' ? green('enabled') : mode === 'debug' ? yellow('debug only') : dim('disabled')}.`);
    console.log(`  ${dim(explain)}`);
    console.log('');
    console.log(`  ${dim('Endpoint')}  ${dim(endpoint)}`);
    console.log(`  ${dim('Machine')}   ${dim(anonId || 'no id yet - nothing has been sent from here')}`);
    console.log('');
    console.log(`  ${dim(`See exactly what would be sent: ${cyan('RESTLESS_TELEMETRY_DEBUG=1')}${'\x1b[2m'} on any command.`)}`);
    console.log(`  ${dim(TELEMETRY_DOCS_URL)}`);
    console.log('');
  } else if (sub === 'enable' || sub === 'disable') {
    const want = sub === 'enable';
    if (telemetry.setStatus(want)) {
      console.log('');
      console.log(`  ${green('✓')} Telemetry ${want ? 'enabled' : 'disabled'}.`);
      // An opt-out that another rule would have overridden anyway is worth
      // saying, so nobody thinks the setting did not take.
      if (want && mode !== 'on' && reason !== 'opted-out') {
        console.log(`  ${dim(`Note: still off for this run - ${reason}.`)}`);
      }
      console.log('');
    } else {
      console.log('');
      console.log(`  ${red('✗')} Couldn't write ${dim('~/.restless/config.json')}.`);
      console.log(`  ${dim(`Set ${cyan('RESTLESS_TELEMETRY_DISABLED=1')}${'\x1b[2m'} in your environment instead.`)}`);
      console.log('');
      debug.skipReport('telemetry: config not writable');
      await debug.flushAndExit(1);
    }
  } else {
    console.log('');
    console.log(`  ${red('✗')} Unknown subcommand ${bold(sub)}.`);
    console.log(`  ${dim(`Usage: npx ${CLI_NAME} telemetry [status|enable|disable]`)}`);
    console.log('');
    debug.skipReport('telemetry: unknown subcommand');
    await debug.flushAndExit(1);
  }
} else if (command === 'clear') {
  const cwd = process.cwd();
  const { rootDir: clearRoot } = resolveProjectDirs(cwd);

  // Reset the site DB
  try {
    const res = await fetch(`${SITE_URL}/api/reset`, { method: 'POST' });
    if (res.ok) console.log(green('  ✓ Site database cleared.'));
  } catch {
    console.log(dim('  Site not running - skipped DB reset.'));
  }

  // Remove .restless/ directory
  const target = path.join(clearRoot, '.restless');
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true });
    console.log(green('  ✓ .restless/ removed.'));
  } else {
    console.log(dim('  No .restless/ directory found.'));
  }

  // Uninstall SDK package
  const pkgJson = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgJson)) {
    const pkg = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
    const deps = pkg.dependencies || {};
    const hasRestless = '@restlessai/sdk' in deps;
    const hasReadme = 'readmeio' in deps;

    if (hasRestless || hasReadme) {
      const toRemove = [
        hasRestless && '@restlessai/sdk',
        hasReadme && 'readmeio',
      ].filter(Boolean).join(' ');

      try {
        execSync(`npm uninstall ${toRemove}`, { cwd, stdio: 'pipe' });
        console.log(green(`  ✓ Uninstalled ${toRemove}.`));
      } catch {
        console.log(dim(`  Could not uninstall ${toRemove} - remove manually.`));
      }
    }
  }
} else if (command === 'debug') {
  const rawRequestIdArg = process.argv[3];
  if (!rawRequestIdArg) {
    console.log(red('\n  ✗ Missing request ID.\n'));
    console.log(`  Usage: npx ${CLI_NAME} debug <request-id>\n`);
    debug.skipReport('debug: missing request id');
    await debug.flushAndExit(1);
  }

  // Strip decorative prefix (e.g. "TST-abc123" → "abc123") - the prefix is interchangeable
  const requestId = stripRequestIdPrefix(rawRequestIdArg);

  // Load prefix for display - check per-API first, fall back to top-level for backwards compat
  const { packageDir: debugPackageDir, rootDir: debugRootDir } = resolveProjectDirs(process.cwd());
  const debugSettings = loadSettings(debugRootDir);
  const idPrefix = debugSettings.apis?.[0]?.requestIdPrefix || debugSettings.requestIdPrefix || '';

  // Parse --ask flag for non-interactive mode
  const askIndex = process.argv.indexOf('--ask');
  const inlineQuestion = askIndex !== -1 ? process.argv[askIndex + 1] : null;

  // Detect non-interactive environments (CI, piped output, Claude Code, etc.)
  const isTTY = process.stdout.isTTY && process.stdin.isTTY && !inlineQuestion;
  const isPlain = !isTTY || process.env.CLAUDECODE === '1';

  // Plain-text formatting helpers (no ANSI codes)
  const p = {
    bold: isPlain ? (s) => s : bold,
    dim: isPlain ? (s) => s : dim,
    green: isPlain ? (s) => s : green,
    red: isPlain ? (s) => s : red,
    cyan: isPlain ? (s) => s : cyan,
  };


  // Fetch log by request ID (UUID) - no projectId needed, the server searches all projects
  const logUrl = `${SITE_URL}/api/logs/${requestId}/public`;
  let log;
  let expired = null;
  // The server's 404 response also carries a `dashboardUrl` (resolved
  // against the matching project's verified custom domain when found,
  // primary host otherwise). Keep the most-recent one so we can hand
  // the visitor a branded URL even when we never saw the log itself.
  let notFoundDashboardUrl = null;
  async function fetchOnce() {
    try {
      const res = await fetch(logUrl);
      if (res.ok) return { log: await res.json() };
      if (res.status === 410) {
        const body = await res.json().catch(() => ({}));
        return { expired: body };
      }
      if (res.status === 404) {
        const body = await res.json().catch(() => ({}));
        if (body?.dashboardUrl) notFoundDashboardUrl = body.dashboardUrl;
      }
    } catch {}
    return null;
  }

  const first = await fetchOnce();
  if (first?.log) log = first.log;
  else if (first?.expired) expired = first.expired;

  // If not found AND not expired, wait for the SDK to flush and retry
  if (!log && !expired) {
    process.stdout.write(p.dim('\n  Waiting for log to be ingested...'));
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise(r => setTimeout(r, 1000));
      const got = await fetchOnce();
      if (got?.log) { log = got.log; break; }
      if (got?.expired) { expired = got.expired; break; }
      process.stdout.write('.');
    }
    console.log('');
  }

  if (expired || !log) {
    const dashboardUrl =
      (expired && expired.dashboardUrl) ||
      notFoundDashboardUrl ||
      `${SITE_URL}/logs/${requestId}`;
    console.log('');
    if (expired) {
      console.log(`  ${p.bold('This request is older than 5 minutes.')}`);
    } else {
      console.log(`  ${p.bold("Couldn't load that request from here.")}`);
    }
    console.log('');
    console.log(`  ${p.dim(`For security, \`npx ${CLI_NAME} debug\` only works for the first 5 minutes`)}`);
    console.log(`  ${p.dim('after a request. After that, the log is only viewable when')}`);
    console.log(`  ${p.dim("you're signed in.")}`);
    console.log('');
    console.log(`  ${p.bold('Open it on the dashboard:')}`);
    console.log(`  ${p.cyan(dashboardUrl)}`);
    if (!expired) {
      console.log('');
      console.log(p.dim('  (If this is a brand-new request, also confirm your API server is'));
      console.log(p.dim('  running and the SDK is wired up.)'));
    }
    console.log('');
    if (expired) debug.skipReport('debug: request past the 5-minute window');
    await debug.flushAndExit(1);
  }

  const har = log.har || {};
  const req = har.request || {};
  const res = har.response || {};
  const isError = log.status >= 400;

  // Status line
  console.log('');
  const statusLabel = isError ? p.red(`${log.status}`) : p.green(`${log.status}`);
  console.log(`  ${p.bold(log.method)} ${log.url} ${statusLabel}${log.duration != null ? p.dim(` ${Math.round(log.duration)}ms`) : ''}`);
  const displayId = formatRequestId(log.requestId, idPrefix);
  console.log(p.dim(`  ${new Date(log.createdAt + 'Z').toLocaleString()}  •  ${displayId}`));

  // User
  if (log.user && Object.keys(log.user).length > 0) {
    const parts = Object.entries(log.user).map(([k, v]) => `${p.dim(k + ':')} ${v}`).join('  ');
    console.log(`  ${parts}`);
  }

  // Request
  console.log(`\n  ${p.bold('Request')}`);
  console.log(isPlain ? '  ' + '─'.repeat(36) : dim('  ─'.repeat(36)));

  if (req.headers?.length) {
    for (const h of req.headers) {
      console.log(`  ${p.dim(h.name + ':')} ${h.value}`);
    }
  }

  if (req.postData?.text) {
    console.log('');
    try {
      const pretty = JSON.stringify(JSON.parse(req.postData.text), null, 2);
      for (const line of pretty.split('\n')) {
        console.log(`  ${p.cyan(line)}`);
      }
    } catch {
      console.log(`  ${req.postData.text}`);
    }
  }

  // Response
  console.log(`\n  ${p.bold('Response')} ${statusLabel} ${res.statusText || ''}`);
  console.log(isPlain ? '  ' + '─'.repeat(36) : dim('  ─'.repeat(36)));

  if (res.headers?.length) {
    for (const h of res.headers) {
      console.log(`  ${p.dim(h.name + ':')} ${h.value}`);
    }
  }

  if (res.content?.text) {
    console.log('');
    try {
      const pretty = JSON.stringify(JSON.parse(res.content.text), null, 2);
      for (const line of pretty.split('\n')) {
        console.log(`  ${isError ? p.red(line) : line}`);
      }
    } catch {
      console.log(`  ${res.content.text}`);
    }
  }

  // Footer. Prefer the server-resolved dashboardUrl (built against the
  // owning project's verified custom domain when set, primary host
  // otherwise) so the URL we print matches the customer's brand.
  const viewUrl = log.dashboardUrl || `${SITE_URL}/logs/${requestId}`;
  console.log(`\n  ${p.dim('View in browser:')} ${viewUrl}`);
  if (isPlain && !inlineQuestion) {
    console.log(`\n  ${p.bold('Ask AI about this request')} - ask a question in plain English about this log:`);
    console.log(`  npx ${CLI_NAME} debug ${displayId} --ask "why did this fail?"`);
    console.log(`  npx ${CLI_NAME} debug ${displayId} --ask "how do I fix this?"`);
    console.log(`  npx ${CLI_NAME} debug ${displayId} --ask "show me a working curl command"`);
  }
  console.log('');

  // ── Top-level "what next?" picker ──
  // After showing the error, give the user a clean fork: take an
  // active fix path (which then drills into the edit-permission
  // sub-menu) or chat about the log. The edit machinery is hidden
  // until the user actually opts into fixing, so people who just
  // want to read the log or ask a quick question never see it.
  //
  // Gated on: error log, interactive TTY, and the `claude` CLI being
  // on PATH locally (no point offering an edit flow that depends on a
  // tool the user doesn't have).
  let skipChat = false;
  if (isError && isTTY && hasClaude()) {
    const action = await singleSelect(
      [
        { label: 'Fix it for me', hint: 'Use your local Claude SDK to find and apply a fix.' },
        { label: 'Ask about it', hint: 'Open an interactive chat about this request.' },
      ],
      { message: 'What do you want to do?', defaultIndex: 0 },
    );
    if (action === 0) {
      await offerFix({
        log,
        requestId,
        cwd: debugRootDir || process.cwd(),
        p,
        CLI_NAME,
        displayId,
      });
      skipChat = true;
    }
    // action === 1 ("Ask about it") falls through to the chat block
    // below; nothing else to do here.
  }

  // ── AI: ask via site server ──
  const askUrl = `${SITE_URL}/api/logs/${requestId}/ask`;

  async function askAI(question) {
    const res = await fetch(askUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, source: 'cli' }),
    });
    if (res.status === 410) {
      const body = await res.json().catch(() => ({}));
      const err = new Error('expired');
      err.expired = body;
      throw err;
    }
    if (!res.ok) throw new Error(`Server error: ${res.status}`);
    const data = await res.json();
    return data.answer;
  }

  // ── --ask mode: single question, print answer, exit ──
  if (inlineQuestion) {
    process.stdout.write(p.dim('  Thinking...\n'));
    try {
      const answer = await askAI(inlineQuestion);
      console.log('');
      for (const line of answer.trim().split('\n')) {
        console.log(`  ${line}`);
      }
      console.log('');
      console.log(p.dim(`  Ask a follow-up: npx ${CLI_NAME} debug ${displayId} --ask "your question here"`));
      console.log('');
    } catch (err) {
      if (err && err.expired) {
        const expBody = err.expired;
        console.log(p.red(`\n  ✗ This request has expired (over 5 minutes old).\n`));
        console.log(`  ${p.bold('Next:')} log in to ask about it on the dashboard:`);
        console.log(`  ${p.cyan(expBody.dashboardUrl || `${SITE_URL}/logs/${requestId}`)}\n`);
      } else {
        console.log('  Could not generate a response.\n');
      }
    }
  } else if (isTTY && !skipChat) {
    // ── Interactive chat mode ──
    const separator = dim('─'.repeat(72));
    const claudeReady = hasClaude();
    console.log(separator);
    console.log(`  ${bold(cyan('Ask AI'))}  ${dim('Ask anything about this request in plain English')}`);
    console.log(`  ${dim('Examples: "why did this fail?" · "show me a working curl" · "what headers am I missing?"')}`);
    if (claudeReady) {
      console.log(`  ${dim('Type')} ${cyan('/fix')} ${dim('to have Claude apply a fix, or')} ${cyan('exit')} ${dim('to quit.')}`);
    } else {
      console.log(`  ${dim('Type "exit" to quit.')}`);
    }
    console.log(separator);
    console.log('');

    // Chat input using raw stdin (avoids readline issues after AI calls)
    function chatAsk(promptStr) {
      return new Promise((resolve) => {
        process.stdout.write(promptStr);
        let buffer = '';

        try { process.stdin.setRawMode(true); } catch {}
        process.stdin.resume();
        process.stdin.setEncoding('utf8');

        const onData = (key) => {
          if (key === '\r' || key === '\n') {
            process.stdin.setRawMode(false);
            process.stdin.pause();
            process.stdin.removeListener('data', onData);
            process.stdout.write('\n');
            resolve(buffer);
          } else if (key === '\x7f' || key === '\b') {
            if (buffer.length > 0) {
              buffer = buffer.slice(0, -1);
              process.stdout.write('\b \b');
            }
          } else if (isAbortKey(key)) {
            process.stdin.setRawMode(false);
            process.stdout.write('\n');
            // Sync handler: fire-and-forget. Nothing runs after, the inner
            // process.exit lands once the flush settles.
            debug.flushAndExit(0);
          } else if (key.charCodeAt(0) >= 32) {
            buffer += key;
            process.stdout.write(key);
          }
        };

        process.stdin.on('data', onData);
      });
    }

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const question = await chatAsk(`  ${bold(green('You ❯'))} `);
      if (!question || !question.trim()) continue;
      const trimmedQ = question.trim();
      const lowerQ = trimmedQ.toLowerCase();
      if (lowerQ === 'exit') {
        console.log(`\n  ${dim('Goodbye!')}\n`);
        break;
      }
      // Chat-mode shortcut: drop straight into the fix flow. Skips the
      // need to exit, re-run, and re-pick "Fix it for me" from the top
      // menu after the AI's answer has clarified what's wrong.
      if (lowerQ === '/fix' || lowerQ === 'fix it') {
        if (!claudeReady) {
          console.log(`\n  ${red('✗')} ${dim('Claude CLI not installed; install it to use /fix.')}\n`);
          continue;
        }
        console.log('');
        await offerFix({
          log,
          requestId,
          cwd: debugRootDir || process.cwd(),
          p: { bold, dim, green, red, cyan },
          CLI_NAME,
          displayId,
        });
        break;
      }

      const spinner = startSpinner('Thinking...');

      try {
        const answer = await askAI(question.trim());

        spinner.stop();

        const lines = answer.trim().split('\n');
        console.log('');
        for (const line of lines) {
          console.log(`  ${cyan('✦')} ${line}`);
        }
        console.log('');
      } catch (err) {
        spinner.stop();
        if (err && err.expired) {
          const expBody = err.expired;
          console.log(`\n  ${red('✗')} This request has expired (over 5 minutes old).`);
          console.log(`  ${dim('Log in to keep going:')} ${cyan(expBody.dashboardUrl || `${SITE_URL}/logs/${requestId}`)}\n`);
          break;
        }
        console.log(`\n  ${red('✗')} Could not generate a response. Try again.\n`);
      }
    }
  }

} else if (command === 'update') {
  // ── npx restless update [projectId] ────────────────────────────────────
  // Post-claim editor. Refreshes the spec (from wherever it came from)
  // and edits a handful of safe fields, then pushes both to the
  // dashboard.
  //
  // This block only resolves WHICH project and WHO is driving; the
  // flows themselves live in steps/, like every other command's do.
  const cwd = process.cwd();
  const { rootDir: updateRoot, packageDir: updatePkgDir } = resolveProjectDirs(cwd);
  // Every screen below is drawn with the logo, whose second row names the
  // running command. Left unset it claimed to be `init`.
  setLogoSubtitle(`npx ${CLI_NAME} update`);
  const updateSettings = loadSettings(updateRoot);

  if (!updateSettings.apis || updateSettings.apis.length === 0) {
    console.log('');
    console.log(red(`  ✗ No Restless project found in this directory.`));
    console.log(dim(`  Looking in: ${updateRoot}/.restless/settings.json`));
    console.log('');
    console.log(`  Run ${cyan(`npx ${CLI_NAME} init`)} first to set one up.`);
    console.log('');
    debug.skipReport('update: no project here');
    await debug.flushAndExit(1);
  }

  // How the flags were given, read once. `errors` means a flag was given
  // wrongly - a value flag with nothing after it used to be silently
  // indistinguishable from not passing it at all, so `update --base-url`
  // reported success having changed nothing.
  const parsedFlags = parseUpdateFlags(process.argv);
  if (parsedFlags.errors) {
    console.log('');
    for (const err of parsedFlags.errors) console.log(red(`  ✗ ${err}`));
    console.log('');
    console.log(dim(`  Run ${cyan(`npx ${CLI_NAME} help`)} for the full flag list.`));
    console.log('');
    debug.skipReport('update: bad flags');
    await debug.flushAndExit(1);
  }
  const updateFlags = parsedFlags.flags;

  // Which project. Positional, or `--project <id>`. The positional must not
  // swallow a flag: `update --base-url https://x` would otherwise look up a
  // project called "--base-url" and fail with a confusing "no API with that
  // projectId".
  const requestedProjectId =
    flagValue(process.argv, '--project') || positionalArg(process.argv, 3);
  let chosenApi;
  if (requestedProjectId) {
    chosenApi = updateSettings.apis.find((a) => a.projectId === requestedProjectId);
    if (!chosenApi) {
      console.log('');
      console.log(red(`  ✗ No API with projectId ${cyan(requestedProjectId)} found in .restless/settings.json.`));
      console.log('');
      const known = updateSettings.apis
        .filter((a) => a.projectId)
        .map((a) => `    ${dim('•')} ${a.projectId} ${dim(`(${a.name || a.rootDir || a.id})`)}`);
      if (known.length) {
        console.log(dim('  Known project IDs in this workspace:'));
        for (const line of known) console.log(line);
        console.log('');
      }
      debug.skipReport('update: unknown projectId');
      await debug.flushAndExit(1);
    }
  } else if (updateSettings.apis.length === 1) {
    chosenApi = updateSettings.apis[0];
  } else if (isInteractive()) {
    const labels = updateSettings.apis.map((a) => ({
      label: a.name || a.rootDir || a.id || '(unnamed)',
      hint: a.projectId ? dim(a.projectId) : '',
    }));
    const idx = await singleSelect(labels, {
      message: 'Which API are you updating?',
      defaultIndex: 0,
    });
    chosenApi = updateSettings.apis[idx];
  } else {
    // No TTY to pick with, and guessing which project a flag-driven run meant
    // is the one mistake here that is expensive to undo.
    console.log('');
    console.log(red(`  ✗ This workspace has ${updateSettings.apis.length} APIs and no TTY to pick one.`));
    console.log(dim(`  Add ${cyan('--project <id>')}:`));
    for (const a of updateSettings.apis.filter((x) => x.projectId)) {
      console.log(`    ${dim('•')} ${a.projectId} ${dim(`(${a.name || a.rootDir})`)}`);
    }
    console.log('');
    debug.skipReport('update: needs --project');
    await debug.flushAndExit(1);
  }

  if (!chosenApi?.projectId) {
    console.log('');
    console.log(red(`  ✗ That API has no projectId yet.`));
    console.log(dim(`  Finish ${cyan(`npx ${CLI_NAME} init`)} first - the projectId is set during setup.`));
    console.log('');
    await debug.flushAndExit(1);
  }

  // ── No TTY and no directive ────────────────────────────────────────
  // Same stance `init` takes: don't self-drive. Every screen in the
  // interactive flow needs a TTY, and a non-interactive picker silently
  // answers with its default - so a bare `update` under an agent or in CI
  // would appear to do something while actually editing nothing. Report the
  // state and hand over the flags instead. `--status` is read-only, so lead
  // with it.
  if (!isInteractive() && !updateFlags) {
    const agent = detectAgent();
    // An agent that named itself gets named back; one we only inferred from a
    // piped run has nothing to call it, and "no terminal" is the accurate
    // thing to say about why the prompts aren't coming.
    const who = agent ? agentLabel(agent) : 'no terminal';
    console.log('');
    console.log(`  ${bold('This project is set up.')} ${dim(`(${who} detected)`)}`);
    console.log('');
    console.log(`  ${dim('`update` is interactive by default, so it takes flags instead of prompting.')}`);
    console.log(`  ${dim('Start read-only, then act on what it tells you:')}`);
    console.log('');
    console.log(`    ${cyan(`npx ${CLI_NAME} update --status --json`)}`);
    console.log(`      ${dim('Whether the spec changed. Writes nothing, pushes nothing, needs no auth.')}`);
    console.log('');
    console.log(`    ${cyan(`npx ${CLI_NAME} update --refresh --json`)}`);
    console.log(`      ${dim('Re-run whatever produced the spec, then push it and the settings.')}`);
    console.log('');
    console.log(`    ${cyan(`npx ${CLI_NAME} update --oas <file|url> --json`)}`);
    console.log(`      ${dim('Point the project at a different spec and push it.')}`);
    console.log('');
    console.log(`  ${dim('Settings:')} ${cyan('--name')} ${cyan('--base-url')} ${cyan('--internal')}/${cyan('--external')} ${cyan('--prefix')}${dim(', or')} ${cyan('--sync')} ${dim('to push with no edits.')}`);
    console.log(`  ${dim(`Several APIs here? Add ${cyan('--project <id>')}.`)}`);
    console.log('');
    console.log(`  ${dim('Pushing needs a browser-approved session. Without one the edits still save')}`);
    console.log(`  ${dim(`locally and the JSON reports ${bold('synced: false')} with the reason - that is not a failure.`)}`);
    console.log('');
    debug.log('update.agent-plan', { agent, projectId: chosenApi.projectId });
    await debug.flushAndExit(0);
  }

  // ── Run it ─────────────────────────────────────────────────────────
  // Flags mean "do exactly this, don't ask me", which is the only form a
  // coding agent or a CI job can drive. Otherwise there is a human here.
  const updateCode = updateFlags
    ? await runFlagUpdate({
      rootDir: updateRoot,
      packageDir: updatePkgDir,
      apiEntry: chosenApi,
      flags: updateFlags,
    })
    : await runInteractiveUpdate({
      rootDir: updateRoot,
      packageDir: updatePkgDir,
      apiEntry: chosenApi,
    });
  await debug.flushAndExit(updateCode);
} else if (command === 'context') {
  // ── npx restless context ───────────────────────────────────────────────
  // Read this repo and propose what the AI should know about the API.
  //
  // Unlike every other command here, this one does NOT need to be run where
  // `init` was: the repos with the most to say about an API are often not the
  // one that implements it. So there is no settings.json to read a projectId
  // out of, and this block does what those blocks do with settings - work out
  // WHO is running and WHICH project they mean - by signing in and asking.
  const contextCwd = process.cwd();
  setLogoSubtitle(`npx ${CLI_NAME} context`);

  const session = await signIn({ interactive: isInteractive() });
  if (!session.ok) {
    reportSignInFailure(session);
    await debug.flushAndExit(1);
  }

  // Which project, in order of how much we should trust the answer.
  //
  // `--project <id>` is explicit and wins. Failing that, a repo that has been
  // through `init` already names its project in `.restless/settings.json`, and
  // asking someone with 22 projects to pick the one their own repo already
  // names is a question we can answer ourselves. Only a repo with neither
  // (a docs repo, a client SDK - the ones this command exists for) gets the
  // picker.
  const requestedProject = flagValue(process.argv, '--project');
  const localProject = requestedProject
    ? ''
    : (loadSettings(resolveProjectDirs(contextCwd).rootDir).apis || [])
      .map((a) => a.projectId)
      .find(Boolean) || '';

  let picked = await pickProject({
    token: session.token,
    preferredId: requestedProject || localProject,
    // A stale id in a committed settings file must not fail the run; a wrong
    // `--project` should. See `pickProject`.
    requirePreferred: !!requestedProject,
    interactive: isInteractive(),
  });

  // A cached session that the server has since rejected looks exactly like a
  // bad request from here, so spend the cache once and try again rather than
  // telling the user to go and delete a file.
  if (!picked.ok && picked.expired && session.cached) {
    clearAccountToken();
    const fresh = await signIn({ interactive: isInteractive() });
    if (!fresh.ok) {
      reportSignInFailure(fresh);
      await debug.flushAndExit(1);
    }
    session.token = fresh.token;
    picked = await pickProject({
      token: session.token,
      preferredId: requestedProject || localProject,
      requirePreferred: !!requestedProject,
      interactive: isInteractive(),
    });
  }

  if (!picked.ok) {
    console.log('');
    console.log(red(`  ✗ ${picked.error}`));
    if (picked.projects?.length) {
      console.log('');
      console.log(dim('  Projects on your account:'));
      for (const p of picked.projects) {
        console.log(`    ${dim('•')} ${p.projectId} ${dim(`(${p.name || p.slug})`)}`);
      }
    }
    console.log('');
    await debug.flushAndExit(1);
  }

  const contextCode = await contextStep({
    project: picked.project,
    token: session.token,
    cwd: contextCwd,
    cliVersion: readVersion(),
    yes: process.argv.includes('--yes') || process.argv.includes('-y'),
    dryRun: process.argv.includes('--dry-run'),
    full: process.argv.includes('--full'),
  });
  await debug.flushAndExit(contextCode);
} else if (command === 'timings') {
  // ── npx restless timings [file] [--json] [--list] ─────────────────────
  // Hidden, development-only (intentionally absent from `printHelp`).
  // A profiler for our own runs, never part of onboarding.
  debug.skipReport('timings');
  //
  // Timing spans ride along in the debug log every run writes to
  // ~/.restless/debug/, so this renders a profile of a run that has already
  // happened - no need to reproduce a slow `init` under a flag. `--timings`
  // on a live run prints the identical report through the same renderer.
  const explicitPath = positionalArg(process.argv, 3);

  if (process.argv.includes('--list')) {
    const logs = debug.listLocalLogs({ limit: 15 });
    console.log('');
    if (!logs.length) {
      console.log(`  ${dim('No local debug logs found.')}`);
    } else {
      console.log(`  ${bold('Recent runs')} ${dim('(newest first)')}`);
      for (const l of logs) console.log(`    ${cyan((l.command || '?').padEnd(14))} ${dim(l.file)}`);
      console.log('');
      console.log(`  ${dim(`npx ${CLI_NAME} timings <file>`)}`);
    }
    console.log('');
    await debug.flushAndExit(0);
  }

  const file = explicitPath || debug.findLatestLocalLog();
  if (!file) {
    console.log('');
    console.log(`  ${dim('No local debug logs found.')}`);
    console.log(`  ${dim(`Run \`npx ${CLI_NAME} init\` first, then re-run this to profile it.`)}`);
    console.log('');
    await debug.flushAndExit(1);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.log('');
    console.log(`  ${red('✗')} Couldn't read ${file}: ${err.message}`);
    console.log('');
    await debug.flushAndExit(1);
  }

  if (process.argv.includes('--json')) {
    console.log(renderJson(parsed));
    await debug.flushAndExit(0);
  }

  console.log(renderReport(parsed).join('\n'));
  console.log(`  ${dim(file)}`);
  console.log('');
  await debug.flushAndExit(0);
} else if (command === 'feedback') {
  // Send a note about an API to its maintainers, keyed by a request id.
  // Everything lives in `lib/feedback.js` so both modes (a human who is
  // prompted, an agent that passes `--message` or is told to) can be tested
  // without a TTY or a network; this only owns the exit.
  const { exitCode, skipReport } = await runFeedback(process.argv, { version: readVersion() });
  if (skipReport) debug.skipReport(skipReport);
  await debug.flushAndExit(exitCode);
} else if (command === 'submit-debug') {
  // Every run writes a local debug log to ~/.restless/debug/; this uploads
  // one to the Restless team as a bug report. It's the command a failed run
  // hands an agent (which can't answer the inline prompt) and the one to
  // run by hand later. Defaults to the most recent log; a path picks another.
  //
  // `--email` is the address the team replies to. An agent passes the one
  // its user confirmed; at a terminal we ask, prefilled from git. `--note`
  // is what the log can't hold: under an agent, the agent's own account of
  // what it changed and tried.
  //
  // Every exit here skips the bug-report offer: this command IS the report,
  // and offering to report a failed report would loop.
  debug.skipReport('submit-debug');
  const explicitPath = positionalArg(process.argv, 3);
  const emailFlag = flagValue(process.argv, '--email');
  const noteFlag = flagValue(process.argv, '--note');
  if (emailFlag && !bugReport.isValidEmail(emailFlag)) {
    console.log('');
    console.log(`  ${red(`"${emailFlag}" doesn't look like an email address.`)}`);
    console.log('');
    await debug.flushAndExit(1);
  }
  const file = explicitPath || debug.findLatestLocalLog();
  if (!file) {
    console.log('');
    console.log(`  ${dim('No local debug logs found.')}`);
    console.log(`  ${dim(`Run \`npx ${CLI_NAME} init\` first, then re-run this to send the log.`)}`);
    console.log('');
    await debug.flushAndExit(1);
  }
  console.log('');
  let email = emailFlag || '';
  let note = (noteFlag || '').slice(0, bugReport.MAX_NOTE_LENGTH);
  if (!email && isInteractive()) {
    email = await bugReport.askEmail();
  } else {
    console.log(`  ${dim(`Submitting ${file}`)}`);
  }
  const res = await debug.submitLocalLog(file, { report: { email, note, source: 'submit-debug' } });
  bugReport.reportOutcome(res, { email, localPath: file });
  await debug.flushAndExit(res.ok ? 0 : 1);
} else {
  console.log('');
  console.log(`  ${red(`Unknown command: ${command}`)}`);
  console.log('');
  printHelp();
  debug.skipReport('unknown command');
  await debug.flushAndExit(1);
}
