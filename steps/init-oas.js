import fs from 'fs';
import path from 'path';
import { bold, dim, green, cyan, yellow } from '../lib/ui.js';
import { CLI_NAME, SITE_URL } from '../lib/config.js';
import { readFlag, initSubcommand } from '../lib/args.js';
import { detectAgent, runUnattended } from '../lib/env.js';
import { setProvider } from '../lib/ai.js';
import { claudeSignedOut } from '../lib/claude-auth.js';
import { resolveProjectDirs, findGitRoot } from '../lib/project.js';
import { envKeyCheck } from '../lib/env-git.js';
import { setGitRoot } from '../lib/pathGuard.js';
import { resolveOwningDir } from '../lib/install-target.js';
import { apiDirKey } from '../lib/settings.js';
import { hashWriteKey, stageForClaim, startClaimLink } from '../lib/project-init.js';
import { onReportedError, isFatalExit } from '../lib/errors.js';
import {
  DONE_LINE, ONBOARDING_URL, positionals, findSessionToken, openSession, endpointFraction,
  claimThroughSession, publicReason,
  fetchAccountLabel, EXPIRED_MESSAGE, MALFORMED_MESSAGE, deadNotice, fallbackReason,
  readByAgent, AGENT_NEW_COMMAND, AGENT_GIVE_LINK,
} from '../lib/onboarding-session.js';
import { announceAccount, ACCOUNT_CHECK_FAILED } from './init-token.js';
import generateOas from './generate-oas.js';
import { publicHttpsUrl } from '../lib/base-url-scan.js';
import { agentAskLines, describeSources, SET_BASE_URL_LATER } from '../lib/base-url-ladder.js';
import { describeBaseUrlFix } from '../lib/spec-base-url.js';
import { provisionProjectKey } from './prepare-account.js';
import { cleanText } from '../lib/clean-text.js';
import * as debug from '../lib/debug.js';
import * as telemetry from '../lib/telemetry.js';
import { mcpNextStep, mcpJsonHint } from './mcp.js';

/**
 * `restless init:oas <token>`: get this repo's OpenAPI file into Restless,
 * and nothing else. Uses the spec already in the repo or writes one from the
 * code, uploads it, and claims the project into the account whose dashboard
 * minted the token. No SDK is installed and nothing is tested.
 *
 * The dashboard's onboarding page shows this command to a signed-in user, and
 * the usual caller is a coding agent told to "run this command and follow its
 * steps". So unlike `init`:
 *
 *   - It never prints the agent playbook. It does the work itself, under an
 *     agent or not, because there is nothing here for the agent to do in the
 *     open: no code is edited.
 *   - It never asks. Every question takes its default and says which.
 *   - It prints plain lines, and something at least every 30 seconds, so a
 *     harness watching for output doesn't decide it hung.
 *   - Every failure exits non-zero with a one-line reason on stderr.
 *
 * Progress is posted to the page as it goes. See `lib/onboarding-session.js`
 * for what a post may and may not contain.
 */

export const COMMAND = 'init:oas';

/** True when argv selects this command: `init:oas`, `init oas`, or either under an init alias. */
export function isInitOas(argv) {
  return initSubcommand(argv, ['oas']) !== null;
}

/** Flag reference, shared by `--help` here and the main help screen. */
export const OAS_FLAGS = [
  ['--api <dir>', 'Which API to set up, in a repo that has several'],
  ['--base-url <url>', "Your API's public production address, if you know it"],
  ['--json', 'One JSON result on stdout. Progress goes to stderr'],
];

export function oasUsage(cli = CLI_NAME) {
  const width = Math.max(...OAS_FLAGS.map(([name]) => name.length));
  return [
    '',
    `  ${bold('Usage')}`,
    `    ${cyan(`npx ${cli} ${COMMAND} <token>`)} ${dim('[options]')}`,
    '',
    `  Uploads this repo's OpenAPI file to Restless: the one already here, or one`,
    `  written from your code. No SDK is installed. Never asks a question.`,
    '',
    `  ${cyan('<token>')} comes with the command your dashboard shows you:`,
    `    ${dim(ONBOARDING_URL)}`,
    '',
    `  ${bold('Options')}`,
    ...OAS_FLAGS.map(([name, hint]) => `    ${cyan(name.padEnd(width))}  ${dim(hint)}`),
    '',
  ].join('\n');
}

// Fixed progress for each phase, so a late or repeated post can only ever
// match what the page already shows. The server sets 100 itself when the
// claim succeeds; nothing here sends it.
//
// The three phases a model runs in (looking, writing, checking) can each
// take a minute or more, so progress also creeps toward the next phase's
// value while one runs. See `status` in `lib/onboarding-session.js`.
const PROGRESS = {
  agent: 5,
  looking: 10,
  writing: 25,
  written: 80,
  checking: 85,
  baseUrl: 88,
  uploading: 92,
  connecting: 97,
};

/** The scan is the short model run: its small share of the bar moves at its pace. */
const SCAN_CREEP_MS = 20_000;

/** How long the terminal may stay silent before a "still working" line. */
const KEEPALIVE_MS = 20_000;

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function formatElapsed(ms) {
  const total = Math.floor(ms / 1000);
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${total % 60}s`;
}

/**
 * Take over stdout for the run: plain text when nobody's terminal is on the
 * other end, everything to stderr under `--json` (so stdout carries exactly
 * one JSON document), and a clock of when something was last printed.
 *
 * A wrapper rather than a print helper because most of what this command
 * prints is printed by the steps it calls, which write to stdout themselves.
 * Never undone: the command owns the process from here to its exit.
 */
function takeOverOutput({ asJson }) {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const state = { lastOutputAt: Date.now() };
  const plain = (chunk, isTTY) => (typeof chunk === 'string' && !isTTY ? chunk.replace(ANSI_RE, '') : chunk);

  process.stdout.write = (chunk, ...rest) => {
    state.lastOutputAt = Date.now();
    return asJson
      ? stderrWrite(plain(chunk, process.stderr.isTTY), ...rest)
      : stdoutWrite(plain(chunk, process.stdout.isTTY), ...rest);
  };

  return {
    state,
    /** The real stdout, for the one JSON document. */
    result: (value) => stdoutWrite(`${JSON.stringify(value, null, 2)}\n`),
    /** One line on stderr, for the reason a run failed. */
    reason: (line) => stderrWrite(`${oneLine(line)}\n`),
  };
}

/** A failure as one plain line: a thrown error's message can run to a stack trace. */
function oneLine(text) {
  const first = String(text ?? '').replace(ANSI_RE, '').split('\n').map((l) => l.trim()).find(Boolean) || 'Setup failed';
  return first.replace(/:$/, '');
}

/** Claude Code or Codex, installed and signed in, preferring the one driving this run. */
async function chooseProvider({ hasClaude, hasCodex, hasCodexAuth }) {
  const claude = { id: 'claude', label: 'Claude Code' };
  const codex = { id: 'codex', label: 'Codex' };
  const codexReady = () => hasCodex() && hasCodexAuth();
  // Under Codex, `claude` may not even be installed, and vice versa.
  if (detectAgent() === 'codex' && codexReady()) return codex;
  if (hasClaude() && !(await claudeSignedOut())) return claude;
  if (codexReady()) return codex;
  return null;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Run the command. Resolves to an exit code rather than exiting, so
 * `bin/restless.js` owns the exit. `deps` carries the AI-tool probes that
 * live in the entry point.
 */
export async function runInitOas({
  argv = initSubcommand(process.argv, ['oas'])?.rest || [],
  cwd = process.cwd(),
  deps,
  fetchImpl = fetch,
} = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(oasUsage());
    return 0;
  }

  const asJson = argv.includes('--json');
  // Nobody answers a prompt here, whatever the terminal looks like.
  runUnattended();
  const out = takeOverOutput({ asJson });

  let session = null;
  let failed = false;

  /**
   * End the run as a failure: the page, stderr, the JSON result, the exit code.
   * `page` is what the onboarding page shows instead, for a reason that quotes
   * something (a server's reply, a parser's complaint) the page shouldn't.
   */
  function fail(reason, { details = [], code = 'unknown', userError = false, page = reason, next = null } = {}) {
    if (failed) return 1;
    failed = true;
    session?.error(publicReason(page));
    debug.log('init-oas.error', { reason, details });
    if (userError) debug.skipReport(`init-oas: ${code}`);
    telemetry.recordError(code);
    out.reason(reason);
    // `next`: what to do about a failure that running this again won't fix.
    // On stderr with the reason, where a coding agent looks first.
    if (next) out.reason(next);
    for (const line of details) console.log(`  ${dim(line)}`);
    if (asJson) out.result({ ok: false, error: reason, ...(next && { next }) });
    return 1;
  }

  // A command that can't be used, whatever is wrong with it, has one way
  // forward: a new one from the dashboard. A coding agent is told so in as
  // many words, or it retries, or does the setup some other way.
  const deadCommand = (reason) => fail(reason, { userError: true, next: readByAgent() ? AGENT_NEW_COMMAND : null });

  // ── 1. The token ────────────────────────────────────────────────
  const token = findSessionToken(argv);
  if (!token) {
    // Never echoed back: a mistyped token is still most of a token.
    const reason = positionals(argv).length
      ? MALFORMED_MESSAGE
      : `${COMMAND} needs the token from your dashboard. Copy the whole command from ${ONBOARDING_URL}`;
    console.log(oasUsage());
    return deadCommand(reason);
  }

  const apiFlag = readFlag(argv, '--api');
  if (apiFlag.present && !apiFlag.value) return fail('--api needs a directory, e.g. --api services/api', { userError: true });
  if (apiFlag.value && !isDirectory(path.resolve(cwd, apiFlag.value))) {
    return fail(`--api ${apiFlag.value}: no such directory here.`, { userError: true });
  }

  // The production address, when whoever runs this already knows it. It is
  // then recorded as given and nothing is searched for.
  const baseUrlFlag = readFlag(argv, '--base-url');
  const statedBaseUrl = baseUrlFlag.present ? publicHttpsUrl(baseUrlFlag.value || '', { stated: true }) : null;
  if (baseUrlFlag.present && !statedBaseUrl) {
    return fail("--base-url needs your API's public https address, e.g. --base-url https://api.acme.com (never localhost or a private address).", { userError: true });
  }

  // ── 2. Whose account is it? ─────────────────────────────────────
  // Before anything else, the first post included. This command asks nothing
  // and signs nobody in, so the one thing between a pasted command and an API
  // landing in a stranger's account is saying whose account the token is for.
  // No answer, no work.
  const label = await fetchAccountLabel({ token, fetchImpl });
  debug.log('init-oas.account', { ok: label.ok, status: label.ok ? 200 : label.status });
  if (label.expired) return deadCommand(EXPIRED_MESSAGE);
  if (!label.ok) return fail(ACCOUNT_CHECK_FAILED, { code: 'network-unreachable' });
  const { account } = label;
  await announceAccount(account, { cwd });

  // ── 3. Is it live? ──────────────────────────────────────────────
  // The first post doubles as the token check, before any work: a dead token
  // can't claim, so everything after this would be for nothing.
  session = openSession({ token, failOnExit: true, fetchImpl });
  session.account = account;
  const checked = await session.check();
  debug.log('init-oas.token-check', { ok: checked.ok, status: checked.status });
  if (checked.expired) return deadCommand(EXPIRED_MESSAGE);
  // From here a dead token is news the moment it arrives (it was revoked, or
  // the page minted a new command in its place): the run goes on, but whoever is
  // watching the terminal shouldn't wait for the end to learn why it won't
  // finish on the page. Through `console.log`, so `--json` keeps its stdout.
  session.onDead = () => {
    debug.log('init-oas.token-died');
    for (const line of deadNotice('This command', { forAgent: readByAgent() })) console.log(line);
  };

  // A failure raised inside a step (`fatalError`) prints its own block on
  // stdout and posts itself to the page; this adds the two things an
  // unattended caller reads: the one-line reason and the JSON result.
  onReportedError(({ headline }) => {
    if (failed) return;
    failed = true;
    out.reason(headline);
    if (asJson) out.result({ ok: false, error: oneLine(headline) });
  });

  session.startHeartbeat();

  console.log('');
  console.log(`  ${bold('Restless')}: getting your OpenAPI file into your dashboard.`);
  console.log(`  ${dim('Your code stays on this machine. Only the OpenAPI file is uploaded.')}`);
  console.log('');

  const { packageDir, rootDir } = resolveProjectDirs(cwd);
  setGitRoot(findGitRoot(rootDir) || rootDir);

  // Same line the non-interactive `init` prints for a phase, once per change,
  // plus a "still working" line when a phase runs long: one AI pass can go
  // minutes without changing phase, and a silent terminal looks hung.
  let phase = '';
  let phaseStartedAt = Date.now();
  const printPhase = (info) => {
    const next = (typeof info === 'string' ? info : info?.phase || '').replace(/\s*\n+\s*/g, ' ');
    if (next && next !== phase) {
      phaseStartedAt = Date.now();
      console.log(`  ${dim('◦')} ${dim(next)}`);
    }
    phase = next;
  };
  const startedAt = Date.now();
  const keepalive = setInterval(() => {
    if (Date.now() - out.state.lastOutputAt < KEEPALIVE_MS) return;
    const what = phase ? `${phase} (${formatElapsed(Date.now() - phaseStartedAt)})` : formatElapsed(Date.now() - startedAt);
    console.log(`  ${dim('◦')} ${dim(`Still working: ${what}`)}`);
  }, 5000);
  keepalive.unref();

  // Writing the spec is most of the run, so its share of the bar follows the
  // one count the generator reports: endpoints written so far.
  const setSpinner = session.spinner(printPhase, (info) => {
    const fraction = endpointFraction(info);
    return fraction === null ? undefined : PROGRESS.writing + (PROGRESS.written - PROGRESS.writing) * fraction;
  });

  let lastStatus = '';
  /**
   * `until` is the next phase's value: progress creeps up to just short of
   * it, at a pace set by `creepMs` (how long the phase usually runs).
   */
  const status = (message, progress, until = null, creepMs = undefined) => {
    // Phases repeat (the file is checked after each fix), the page's list shouldn't.
    if (message === lastStatus) return session.raise(progress);
    lastStatus = message;
    session.status(message, progress, until ? { creepTo: until - 1, creepMs } : {});
  };

  try {
    // ── 3. A coding agent to read the code with ───────────────────
    status('Checking your coding agent', PROGRESS.agent);
    const provider = await chooseProvider(deps);
    if (!provider) {
      return fail('This needs Claude Code or Codex, installed and signed in.', {
        code: 'agent-unavailable',
        details: [
          'Install one: npm install -g @anthropic-ai/claude-code (then run claude and /login),',
          'or npm install -g @openai/codex (then codex login).',
          'Then run this command again.',
        ],
      });
    }
    setProvider(provider.id);
    console.log(`  ${dim(`Using ${provider.label} to read your code. It runs on this machine.`)}`);
    debug.log('init-oas.start', { provider: provider.id, api: apiFlag.value ? 'named' : 'default' });

    // ── 4. The spec: the one in the repo, or one written from the code ──
    status('Looking for an OpenAPI file', PROGRESS.looking, PROGRESS.writing, SCAN_CREEP_MS);
    let generated = false;
    let foundOne = false;
    const oasResult = await generateOas({
      packageDir,
      rootDir,
      update: ({ message } = {}) => { if (message?.length) console.log(message.join('\n')); },
      setSpinner,
      aiTool: provider.label,
      unattended: true,
      apiDir: apiFlag.value,
      baseUrl: statedBaseUrl,
      skipTestCurl: true,
      onPhase: (name, info = {}) => {
        if (name === 'looking') status('Looking for an OpenAPI file', PROGRESS.looking, PROGRESS.writing, SCAN_CREEP_MS);
        // The spec's repo-relative path is the one thing about the repo a post names.
        else if (name === 'found') { foundOne = true; status(`Found ${info.oasFile}`, PROGRESS.looking); }
        else if (name === 'writing') {
          generated = true;
          // Reached after a found spec only when that spec couldn't be used.
          // The endpoint count moves the bar when the generator reports one;
          // on a small API it never does, and time moves it instead.
          status(
            foundOne ? "That file can't be used, writing one from the code" : 'None found, writing one from the code',
            PROGRESS.writing, PROGRESS.written,
          );
        }
        else if (name === 'checking') status('Checking the file', PROGRESS.checking, PROGRESS.uploading);
        // Only said when a model has to go and read for it: the quick search is seconds.
        else if (name === 'base-url') status('Looking for your production URL', PROGRESS.baseUrl, PROGRESS.uploading);
      },
    });
    setSpinner('');

    const api = oasResult?.api;
    if (!api?.oasFile) {
      return fail("We couldn't end up with an OpenAPI file for this repo.", { code: 'oas-generation-failed' });
    }
    const apiRootDir = apiDirKey(api.rootDir);

    // ── 5. Register the project, the way `init` does ─────────────
    status('Uploading to Restless', PROGRESS.uploading);
    const apiDir = resolveOwningDir(packageDir, apiRootDir, oasResult.detectedLanguage || 'javascript');
    let project;
    try {
      project = await provisionProjectKey({ rootDir, apiRootDir, apiDir, agent: provider.id, fetchImpl });
    } catch (err) {
      // A refusal to write (a linked `.env`) is not a failed registration: nothing was sent.
      if (err?.code === 'EOUTSIDEROOT') throw err;
      return fail(`Couldn't register this project with ${SITE_URL}.`, {
        code: 'network-unreachable',
        details: [err?.message || String(err)],
      });
    }
    const { apiKey, projectId } = project;
    const writeKeyHash = hashWriteKey(apiKey);
    // The key is on disk now. If git would let that file into a commit, say
    // so, and only say so: the repo's `.gitignore` is its owner's to edit.
    // Said here as well as in the summary, so it is printed however the rest
    // of the run goes.
    const envRel = project.envFile ? path.relative(packageDir, project.envFile) : null;
    const envGit = envKeyCheck(project.envFile, rootDir, envRel);
    const warnAboutEnv = () => {
      if (!envGit.lines.length) return;
      console.log('');
      for (const line of envGit.lines) console.log(line);
      console.log('');
    };
    warnAboutEnv();
    debug.log('init-oas.project', { projectId, reusedKey: project.reusedKey, replacedStaleKey: project.replacedStaleKey });

    const alreadyConnected = () => fail('This repo is already connected to a Restless project.', {
      userError: true,
      details: [`To push a spec change to it, run npx ${CLI_NAME} update.`],
    });
    if (project.claimed) return alreadyConnected();

    let staged;
    try {
      staged = await stageForClaim({ rootDir, apiRootDir, projectId, setupKey: project.setupKey, writeKeyHash, fetchImpl });
    } catch (err) {
      return fail("Couldn't upload your OpenAPI file.", { code: 'oas-upload-failed', details: [err?.message || String(err)] });
    }
    const { artifacts } = staged;
    if (artifacts.oas === 'claimed') return alreadyConnected();
    const uploadFailed = (error) => fail(error || `Couldn't upload ${api.oasFile}.`, {
      code: 'oas-upload-failed',
      // The reason quotes the server's reply or the spec reader's parse error.
      page: "Your OpenAPI file couldn't be uploaded",
    });
    if (artifacts.oas !== 'uploaded') return uploadFailed(artifacts.error);
    if (artifacts.settings === 'failed') console.log(`  ${yellow('!')} ${dim(artifacts.settingsError || 'Settings upload skipped.')}`);
    // The server dropped a doubled path from the base URL: the file was
    // brought into line if it is ours, and either way it is said.
    for (const line of describeBaseUrlFix(artifacts.baseUrlFix)) console.log(line);

    // The base URL as it ended up, and when there is none, what a coding
    // agent is to do about it: look, then ask its user, then pass it in.
    // After the claim that is `update --base-url`, which saves it in the repo
    // and says whether it reached Restless. Nothing here points at the
    // dashboard: it has no field for this.
    const search = oasResult.baseUrlSearch || null;
    const baseUrl = (artifacts.baseUrlFix?.outcome === 'rewritten' && artifacts.baseUrlFix.baseUrl) || oasResult.domain || null;
    const baseUrlNext = baseUrl ? null : agentAskLines(search, {
      passWith: `${SET_BASE_URL_LATER} (it says whether Restless got the URL and, if not, what is left to do: pass that on to your user)`,
    });
    const tellAboutBaseUrl = () => {
      if (baseUrl) return;
      if (readByAgent()) for (const line of baseUrlNext) console.log(line);
      else console.log(`  ${yellow('!')} No production base URL was recorded. To set it, run ${cyan(SET_BASE_URL_LATER)}`);
      console.log('');
    };

    // ── 6. Claim it into the account the token belongs to ─────────
    status('Connecting to your account', PROGRESS.connecting);
    const claim = await claimThroughSession({
      session, rootDir, apiRootDir, projectId, setupKey: staged.setupKey, writeKeyHash, fetchImpl,
    });
    if (claim.outcome === 'already-claimed') return alreadyConnected();
    // The setup key was renewed and the spec didn't make it back up. Nothing
    // was claimed, so the token is still good for another run.
    if (claim.outcome === 'unstaged') return uploadFailed(claim.error);

    const summary = {
      account,
      projectId,
      oasFile: api.oasFile,
      endpoints: artifacts.endpoints,
      generated,
      baseUrl,
      baseUrlSource: baseUrl ? search?.source || null : null,
      ...(!baseUrl && {
        baseUrlGuesses: (search?.guesses || []).map((guess) => ({ url: guess.url, from: describeSources(guess.sources) })),
        baseUrlNext: baseUrlNext.join('\n'),
      }),
      envFile: envRel,
      ...(project.replacedStaleKey && { envKeyReplaced: true }),
      envIgnoredByGit: envGit.ignored,
      ...envGit.json,
    };
    debug.log('init-oas.done', { outcome: claim.outcome, endpoints: artifacts.endpoints, generated });

    console.log('');
    console.log(`  ${green('✓')} Uploaded ${bold(cleanText(api.oasFile, { max: 300 }))} ${dim(`(${plural(artifacts.endpoints, 'endpoint')})`)}.`);
    if (claim.outcome === 'claimed') console.log(`  ${green('✓')} Connected to the Restless account ${bold(account)}.`);
    if (envRel) {
      // A key that was already there and is now gone is a change to a file
      // that was theirs, so it is said, the way `key` says it.
      if (project.replacedStaleKey) {
        console.log(`  ${yellow('!')} Replaced the RESTLESS_KEY that was in ${bold(envRel)}: it doesn't match any project this machine set up.`);
      }
      console.log(`  ${green('✓')} ${project.reusedKey ? 'Using the RESTLESS_KEY already in' : project.replacedStaleKey ? 'The new RESTLESS_KEY is in' : 'RESTLESS_KEY is in'} ${bold(envRel)}.`);
    }
    console.log(`  ${dim('Commit the .restless/ folder with your code. Keep the key out of git.')}`);
    console.log('');
    tellAboutBaseUrl();
    // Last thing before the link or the done line, so it is not lost above them.
    if (envGit.lines.length) warnAboutEnv();

    // ── 6b. The session wouldn't take it: fall back to the claim link ──
    // The spec is staged and the setup key is live, so the work isn't thrown
    // away. This is the link `npx restless login` hands out.
    if (claim.outcome === 'fallback') {
      const link = await startClaimLink({ projectId, setupKey: claim.setupKey, fetchImpl });
      if (!link.ok) {
        return fail(`Couldn't connect the project to your account (${link.error}).`, {
          code: 'account-claim-failed',
          page: "Couldn't connect the project to your account",
          details: [`Your spec is uploaded. Run npx ${CLI_NAME} login for a link to claim it.`],
        });
      }
      const why = fallbackReason(claim);
      // The link exists, so the page can be told where to look. Until now a
      // failure was still an error, and the page would have shown that.
      session.handOff();
      debug.log('init-oas.claim-link', { status: claim.status, reason: claim.reason });
      // The link is the whole of what is left, and a coding agent has to
      // hand it over rather than run this again: the token it would run it
      // with is the one that just failed.
      const next = readByAgent() ? AGENT_GIVE_LINK : null;
      if (asJson) {
        out.result({ ok: true, claimed: false, claimUrl: link.loginUrl, reason: why, ...(next && { next: next.replace('the link below', 'the link in claimUrl') }), ...summary });
        return 0;
      }
      console.log(`  ${yellow('!')} Not in your account yet: ${why}.`);
      if (next) console.log(`  ${next}`);
      console.log(`  ${bold('Open this link to finish. It connects the project to your account:')}`);
      console.log(link.loginUrl);
      return 0;
    }

    // ── 7. Done ───────────────────────────────────────────────────
    const url = `${SITE_URL}/api/${claim.slug}`;
    if (asJson) {
      out.result({ ok: true, claimed: true, message: DONE_LINE, url, projectSlug: claim.slug, ...summary, ...mcpJsonHint(CLI_NAME, { cwd }) });
      return 0;
    }
    // These two lines, exactly, last. The dashboard's prompt tells the coding
    // agent that the first one means done.
    console.log(DONE_LINE);
    console.log(url);
    // Setup is done. What comes after it is a possible next step, on stderr.
    mcpNextStep({ cwd });
    return 0;
  } catch (err) {
    // `fatalError` has already reported it everywhere and started the exit.
    if (isFatalExit(err)) return 1;
    throw err;
  } finally {
    clearInterval(keepalive);
    session.stop();
  }
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}
