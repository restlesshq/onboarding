import { spawn } from 'child_process';
import { bold, dim, green, red, cyan, yellow, askYesNo } from '../lib/ui.js';
import { CLI_NAME } from '../lib/config.js';
import { isInteractive, isAgent, detectAgent } from '../lib/env.js';
import { readFlag } from '../lib/args.js';
import { spawnSpec } from '../lib/portable-exec.js';
import { updateConfig, configPath } from '../lib/user-config.js';
import {
  MCP_URL, MCP_NAME, MCP_AGENTS, CLAUDE_SCOPES, WHAT_IT_DOES, accessLines, planFor, detectedAgents,
  mcpDeclined, tilde,
} from '../lib/mcp.js';
import { cleanText } from '../lib/clean-text.js';
import * as debug from '../lib/debug.js';

/**
 * `restless mcp`: add the Restless MCP server to a coding agent, and the one
 * question `init` asks about it when setup is done.
 *
 * A coding agent's settings are the person's own, so the rules here are the
 * whole design:
 *
 *   - Nothing is changed without a yes. The default answer is No, and Enter
 *     is No. `--yes` is that yes given ahead of time, by the person or by a
 *     coding agent that asked them. No flag on `init` implies it.
 *   - Before the question: what the server can reach, the exact command, and
 *     the file that command changes. After: how to take it out again.
 *   - It runs the agent's own `mcp add` command and never edits an agent's
 *     settings file itself. Cursor has no such command, so Cursor gets steps.
 *   - An entry that is already there is left alone: found by URL under any
 *     name, and never replaced under ours.
 *   - It is never a setup step. Setup finishes first, done lines and all,
 *     and is a complete success without it. `init` then asks once, and a No
 *     is remembered for this machine: it is not asked again, and not
 *     mentioned again. A coding agent is told about it as a possible next
 *     step, after the done lines.
 *
 * WHY `--scope user` FOR CLAUDE CODE. Its default, `local`, keeps the entry to
 * one project directory, which sounds like the smaller change. But the server
 * is about the person's Restless account, not this repo, and `local` is keyed
 * by the repo's path: a second checkout or a git worktree of the same repo
 * doesn't get it, so "yes" would quietly mean "here only". Both scopes write
 * the same file (`~/.claude.json`), neither touches the repo, and the question
 * says "for every project on this machine" before anyone answers.
 * `--scope local` is there for someone who wants the narrower one. `project`
 * writes `.mcp.json` into the repo, so it is never the default.
 */

export const COMMAND = 'mcp';

export const MCP_FLAGS = [
  ['--agent <name>', 'claude, codex or cursor. Without it, each one found here is offered'],
  ['--yes', 'Your yes, ahead of time: add it without asking. Needs --agent when several are found'],
  ['--scope <scope>', 'Claude Code only: user (default), local (this project) or project (.mcp.json, in the repo)'],
  ['--json', 'One JSON result on stdout. Never asks, so nothing is added without --yes'],
];

export function mcpUsage(cli = CLI_NAME) {
  const width = Math.max(...MCP_FLAGS.map(([name]) => name.length));
  return [
    '',
    `  ${bold('Usage')}`,
    `    ${cyan(`npx ${cli} ${COMMAND}`)} ${dim('[options]')}`,
    '',
    `  Adds the Restless MCP server to your coding agent, so it can read your API's`,
    `  docs and request logs in Restless. Shows the command it will run and the file`,
    `  that changes, then asks. Cursor has no such command, so it gets steps instead.`,
    '',
    `  ${dim(`The server: ${MCP_URL}`)}`,
    '',
    `  ${bold('Options')}`,
    ...MCP_FLAGS.map(([name, hint]) => `    ${cyan(name.padEnd(width))}  ${dim(hint)}`),
    '',
  ].join('\n');
}

/**
 * Is there anyone to tell about the server, and anything to tell them? Not in
 * CI, where there is no coding agent to add it to, not on a machine that has
 * answered No, and not when the agent running this already has it. One rule
 * for the stderr lines and the `--json` field, so they can't disagree.
 */
function worthNaming({ cwd = process.cwd(), env = process.env } = {}) {
  try {
    if (env.CI || mcpDeclined()) return false;
    const agent = detectAgent();
    return !((agent === 'claude' || agent === 'codex') && planFor(agent, { cwd, env }).status === 'configured');
  } catch {
    return false;
  }
}

/**
 * The field a `--json` result carries so a coding agent learns the command
 * exists. It names the command without `--yes` on purpose: run as printed, by
 * an agent, it changes nothing and lists what it would do. Left out whenever
 * the stderr lines would be (see `worthNaming`).
 */
export function mcpJsonHint(cli = CLI_NAME, where = {}) {
  if (!worthNaming(where)) return {};
  return {
    mcp: {
      command: `npx ${cli} ${COMMAND}`,
      note: "Optional. Adds the Restless MCP server to the user's coding agent, which changes that agent's settings. Ask the user first; it changes nothing without --yes.",
    },
  };
}

/**
 * The possible next step, as the two lines a run prints AFTER it is done:
 * what the server is for and the exact command, then what to do with that.
 *
 * To a coding agent the second line is an instruction: setup is already
 * complete, mention this once, run nothing without a yes. The command it
 * names is safe for an agent to run as printed, since without `--yes` and
 * with nobody at a terminal it only lists what it would change.
 */
export function mcpNextStepLines({ cli = CLI_NAME, forAgent = true } = {}) {
  return [
    `Optional next step: the Restless MCP server lets your coding agent work with this API from now on (its docs and request logs). To add it: npx ${cli} ${COMMAND}`,
    forAgent
      ? 'If you are a coding agent: setup is complete without this. Mention it to your user once, as something they can do next, and add it only if they say yes. That command changes nothing as printed: it lists what it would change.'
      : 'It shows the command it will run and the file that changes, and asks before it changes anything.',
  ];
}

/**
 * Print those lines, after a run's done lines, when nobody is at a terminal
 * to be asked. On stderr: the done line and the project's URL stay the last
 * two lines of stdout, which is what a coding agent is told to look for.
 *
 * Silent in CI, when the agent running this already has the server, and on a
 * machine that has answered No (see `worthNaming`).
 */
export function mcpNextStep({ cwd = process.cwd(), env = process.env } = {}) {
  try {
    if (!worthNaming({ cwd, env })) return false;
    const forAgent = isAgent() || !process.stdout.isTTY;
    process.stderr.write(`\n${mcpNextStepLines({ forAgent }).join('\n')}\n`);
    return true;
  } catch {
    return false;
  }
}

/** The command that adds it to one agent with the yes given. `--scope` is Claude Code's alone. */
function confirmCommand(agent, scope) {
  const scoped = agent === 'claude' && scope !== 'user' ? ` --scope ${scope}` : '';
  return `npx ${CLI_NAME} ${COMMAND} --agent ${agent}${scoped} --yes`;
}

// How long an agent's own command may take. Adding is a file write. Codex's
// add also waits on a browser sign-in, which is the person's to finish or
// abandon: with nobody at the terminal it is given ten minutes, no more.
const QUICK_MS = 60_000;
const SIGN_IN_MS = 10 * 60_000;

/**
 * Run one of the agent's own commands. Never throws: a missing binary is a
 * result like any other. Output is handed over a line at a time, as it
 * arrives, because Codex's add can sit waiting on a browser.
 */
function run(bin, args, { stdio = 'pipe', stdin = 'ignore', timeoutMs = QUICK_MS, onLine = null } = {}) {
  return new Promise((resolve) => {
    const spec = spawnSpec(bin, args);
    let out = '';
    let pending = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(spec.file, spec.args, {
        ...spec.options,
        stdio: stdio === 'inherit' ? 'inherit' : [stdin, 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: null, out, error: err.message });
      return;
    }
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs) : null;
    const feed = (chunk) => {
      out += chunk;
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      if (onLine) for (const line of lines) if (line.trim()) onLine(line);
    };
    child.stdout?.on('data', feed);
    child.stderr?.on('data', feed);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, out, error: err.code === 'ENOENT' ? `${bin} was not found` : err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (onLine && pending.trim()) onLine(pending);
      resolve({ code, out, timedOut });
    });
  });
}

const lastLine = (text) => String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || '';

// What an agent's own command printed is shown, and is not ours: each line
// goes out as one clean line. Long enough for a sign-in URL to survive whole.
const toolLine = (line) => cleanText(line, { max: 2000 });

/** What is about to happen, in full, before the question. */
function disclosure(target) {
  const where = target.inRepo
    ? 'This file is in your repo: it gets committed, and shared.'
    : 'Nothing in this repo changes.';
  return [
    '',
    `  ${bold(`Add the Restless MCP server to ${target.label}?`)}`,
    '',
    `  ${WHAT_IT_DOES}`,
    ...accessLines(target).map((line) => `  ${line}`),
    '',
    `  ${dim('Runs:')}     ${cyan(target.command)}`,
    `  ${dim('Changes:')}  ${target.file}`,
    `            (${target.fileNote})`,
    `            ${where}`,
    ...(target.opensBrowser ? [
      `  ${dim('Then:')}     ${target.label} opens your browser to sign in to Restless. That is part`,
      `            of its add command; there is no way to leave it out.`,
    ] : []),
    `  ${dim('Undo:')}     ${target.remove}`,
    '',
  ];
}

const QUESTION = `  Add it? ${dim('[y/N]')} `;

/**
 * Run the add command, and report what happened. Everything it prints goes
 * through `say`, so `--json` keeps its stdout.
 */
async function add(target, { say, interactive, cwd, env }) {
  if (target.agent === 'codex') {
    // `codex mcp add` replaces an entry of the same name without saying so.
    // Our read of its config file found none, but Codex is the authority on
    // what it has, so it is asked directly before anything is written.
    const got = await run(target.bin, ['mcp', 'get', MCP_NAME]);
    if (got.code === 0) {
      return got.out.includes(MCP_URL)
        ? { status: 'configured', existing: { name: MCP_NAME, scope: 'user', file: target.file } }
        : { status: 'name-taken' };
    }
  }

  say(`  ${dim('$')} ${target.command}`);
  const ran = await run(target.bin, target.args, {
    stdin: interactive ? 'inherit' : 'ignore',
    timeoutMs: !target.opensBrowser ? QUICK_MS : interactive ? 0 : SIGN_IN_MS,
    onLine: (line) => say(`    ${dim(toolLine(line))}`),
  });
  // Codex writes the entry and then signs in, so a sign-in that fails or is
  // abandoned still leaves the server added. What is on disk decides.
  const there = planFor(target.agent, { cwd, env, scope: target.scope }).status === 'configured';
  if (ran.code !== 0 && !there) {
    const error = ran.error || (ran.timedOut ? 'it took too long and was stopped' : lastLine(ran.out)) || `it exited with code ${ran.code}`;
    return { status: 'failed', error: cleanText(error, { max: 300 }) };
  }
  return { status: 'added', signedIn: /successfully logged in/i.test(ran.out) };
}

/** After an add: that it worked, the restart, the way back out, and sign-in. */
async function afterAdd(target, result, { say, interactive }) {
  say(`  ${green('✓')} Added to ${target.label}.`);
  say(`  ${dim(`Restart ${target.label}, or start a new session, to see it.`)}`);
  say(`  ${dim(`To remove it: ${target.remove}`)}`);

  if (result.signedIn) {
    say(`  ${green('✓')} Signed in to Restless.`);
    return;
  }
  // An older Claude Code or Codex has no `mcp login`. Asked of the tool
  // itself, so nothing here goes stale when one of them ships it.
  const canSignIn = (await run(target.bin, [...target.signIn.slice(0, -1), '--help'])).code === 0;
  result.signIn = canSignIn ? target.signInCommand : null;
  if (!canSignIn) {
    say(`  ${dim(`It is signed out. To sign in: ${target.signInWithout}.`)}`);
    return;
  }
  if (!interactive) {
    // Signing in opens a browser on the person's machine. That is theirs to start.
    say(`  ${dim(`It is signed out. To sign in (this opens your browser): ${target.signInCommand}`)}`);
    return;
  }
  say('');
  say(`  ${bold('Sign in now?')} It opens your browser. Signed in, ${target.label} can read your`);
  say(`  projects and request logs, and call the Restless API as you.`);
  say(`  ${dim('Runs:')}  ${cyan(target.signInCommand)}`);
  say('');
  if (!(await askYesNo(`  Sign in? ${dim('[y/N]')} `, { defaultValue: false }))) {
    say(`  ${dim(`Left signed out. That command signs you in whenever you want it.`)}`);
    return;
  }
  // Its own terminal: the sign-in prints a URL and may ask to paste one back.
  const login = await run(target.bin, target.signIn, { stdio: 'inherit', timeoutMs: 0 });
  result.signedIn = login.code === 0;
  say(result.signedIn
    ? `  ${green('✓')} Signed in to Restless.`
    : `  ${yellow('!')} Sign-in didn't finish. The server is still added. To try again: ${target.signInCommand}`);
}

function sayOutcome(target, result, { say }) {
  if (result.status === 'configured') {
    const e = result.existing || target.existing;
    // No name for an entry in a repo file (see `planFor`): the file says where.
    const where = e.name ? `as ${bold(e.name)}, in ${e.file}` : `a server in ${e.file}`;
    say(`  ${green('✓')} ${target.label} already has the Restless MCP server (${where}). Nothing changed.`);
  } else if (result.status === 'name-taken') {
    say(`  ${yellow('!')} ${target.label} already has a server named ${bold(MCP_NAME)}, and it points somewhere else.`);
    say(`    Nothing changed: an entry that is already there is never replaced.`);
    say(`    ${dim(`The Restless server is ${MCP_URL}, if you want to add it under another name.`)}`);
  } else if (result.status === 'failed') {
    say(`  ${red('✗')} Couldn't add it to ${target.label}: ${result.error}`);
    say(`    ${dim(`To try it yourself: ${target.command}`)}`);
  } else if (result.status === 'not-installed') {
    say(`  ${red('✗')} ${target.label} isn't installed here${target.bin ? ` (no \`${target.bin}\` on your PATH)` : ''}. Nothing changed.`);
  }
}

/** Cursor: no add command, so nothing is changed and the steps are printed. */
function sayManual(target, { say }) {
  say('');
  say(`  ${bold(`${target.label}:`)} it has no command for this, so nothing was changed. To add it yourself:`);
  say('');
  say(`  ${dim('1.')} Open this link. ${target.label} asks you to confirm before it adds anything:`);
  say(`     ${cyan(target.link)}`);
  say('');
  say(`  ${dim('2.')} Or put this in ${target.file} (if the file has an "mcpServers" already, add the entry to it):`);
  for (const line of target.snippet.split('\n')) say(`     ${line}`);
  say('');
  say(`  ${dim(WHAT_IT_DOES)}`);
  say(`  ${dim(`Sign in from ${target.label}'s MCP settings to reach your projects and logs.`)}`);
}

/** One agent's row in the `--json` result. */
function row(target, result) {
  return {
    agent: target.agent,
    status: result.status,
    ...(target.command && { command: target.command }),
    file: target.file,
    scope: target.scope,
    changesRepo: Boolean(target.inRepo),
    ...(target.opensBrowser && { opensBrowser: true }),
    ...((result.existing || target.existing) && { existing: result.existing || target.existing }),
    ...(result.status === 'added' && { signedIn: Boolean(result.signedIn), signIn: result.signIn ?? null, restart: true }),
    ...(result.status === 'needs-confirmation' && { signIn: target.signInCommand }),
    ...(target.remove && ['added', 'needs-confirmation'].includes(result.status) && { remove: target.remove }),
    ...(target.link && { link: target.link, snippet: JSON.parse(target.snippet) }),
    ...(result.error && { error: result.error }),
  };
}

/**
 * Run the command. Resolves to an exit code; `bin/restless.js` owns the exit.
 */
export async function runMcp({ argv = process.argv.slice(3), cwd = process.cwd(), env = process.env } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(mcpUsage());
    return 0;
  }

  const asJson = argv.includes('--json');
  const yes = argv.includes('--yes') || argv.includes('-y');
  const interactive = !asJson && isInteractive();
  // Under `--json`, stdout carries the one JSON document and nothing else.
  const say = asJson ? (line = '') => process.stderr.write(`${line}\n`) : (line = '') => console.log(line);
  const result = (value) => { if (asJson) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); };

  /** A command that can't be acted on as typed. Not a failed setup, so no offer to send a log. */
  const refuse = (error) => {
    debug.skipReport(`mcp: ${error}`);
    say(`  ${red('✗')} ${error}`);
    result({ ok: false, error });
    return 1;
  };

  const agentFlag = readFlag(argv, '--agent');
  const scopeFlag = readFlag(argv, '--scope');
  if (agentFlag.present && !MCP_AGENTS.includes(agentFlag.value)) {
    return refuse(`--agent takes one of: ${MCP_AGENTS.join(', ')}.`);
  }
  if (scopeFlag.present && !CLAUDE_SCOPES.includes(scopeFlag.value)) {
    return refuse(`--scope takes one of: ${CLAUDE_SCOPES.join(', ')}.`);
  }
  const scope = scopeFlag.value || 'user';

  const agents = agentFlag.value ? [agentFlag.value] : detectedAgents({ env });
  if (!agents.length) {
    say(`  ${dim(`The server is ${MCP_URL}. Any MCP client that speaks streamable HTTP can add it.`)}`);
    return refuse('No coding agent found here (looked for Claude Code, Codex and Cursor).');
  }
  const targets = agents.map((agent) => planFor(agent, { cwd, env, scope }));
  if (scope !== 'user' && !targets.some((t) => t.agent === 'claude')) {
    return refuse('--scope is for Claude Code. Codex and Cursor each keep one list, for every project.');
  }
  const ready = targets.filter((t) => t.status === 'ready');
  // One yes is for one agent's settings. With two to choose from, say which.
  if (yes && ready.length > 1) {
    return refuse(`--yes needs --agent here, to say whose settings to change: ${ready.map((t) => `--agent ${t.agent}`).join(' or ')}.`);
  }

  const rows = [];
  for (const target of targets) {
    let outcome;
    if (target.status === 'manual') {
      sayManual(target, { say });
      outcome = { status: 'manual' };
    } else if (target.status !== 'ready') {
      outcome = { status: target.status };
      sayOutcome(target, outcome, { say });
    } else {
      for (const line of disclosure(target)) say(line);
      const agreed = yes ? true : interactive ? await askYesNo(QUESTION, { defaultValue: false }) : null;
      if (agreed === null) {
        outcome = { status: 'needs-confirmation' };
        say(`  Nothing was changed: adding it needs a yes. To add it:`);
        say(`    ${cyan(confirmCommand(target.agent, scope))}`);
      } else if (!agreed) {
        outcome = { status: 'declined' };
        say(`  ${dim('Not added. Nothing was changed.')}`);
      } else {
        outcome = await add(target, { say, interactive, cwd, env });
        if (outcome.status === 'added') await afterAdd(target, outcome, { say, interactive });
        else sayOutcome(target, outcome, { say });
      }
    }
    debug.log('mcp.agent', { agent: target.agent, status: outcome.status, scope: target.scope });
    rows.push(row(target, outcome));
  }
  say('');

  const pending = rows.filter((r) => r.status === 'needs-confirmation');
  const bad = rows.filter((r) => ['failed', 'name-taken', 'not-installed'].includes(r.status));
  const ok = !pending.length && !bad.length;
  // None of these is a setup that broke: an agent's own command said no, or
  // nobody was there to say yes. Nothing worth sending us a log about.
  if (!ok) debug.skipReport('mcp: not added');
  result({
    ok,
    name: MCP_NAME,
    url: MCP_URL,
    ...(pending.length && {
      error: 'confirmation_required',
      confirm: pending.map((r) => confirmCommand(r.agent, scope)),
    }),
    agents: rows,
  });
  return ok ? 0 : 1;
}

/**
 * The question at the end of a guided `init`: asked once, after setup is
 * done, of a person at a terminal, about the agent that just did the setup.
 * `init` calls this last of all, after its done lines; `account` is what its
 * final step resolved to.
 *
 * Says nothing at all when setup didn't get all the way there (no owner for
 * the project, or anything left unfinished: that person has a problem to
 * solve, not an extra to consider), when the server is already there, when
 * its name is taken, or when this machine has answered No before. With
 * nobody to ask it never adds anything: a coding agent is told about the
 * next step (`mcpNextStep`), and CI is told nothing. Never fails the setup it
 * follows: a failed add is said and left there.
 *
 * Resolves to what happened, for the debug log and the tests.
 */
export async function offerMcp({ agent, account, cwd = process.cwd(), env = process.env } = {}) {
  let outcome = 'skipped';
  try {
    if (!account?.slug || debug.unfinishedReasons().length) return outcome;
    if (!isInteractive()) {
      // Nobody to ask. A coding agent gets the next step to pass on; a
      // pipeline gets nothing.
      if (isAgent()) mcpNextStep({ cwd, env });
      return outcome;
    }
    if (mcpDeclined()) return outcome;
    const target = planFor(agent, { cwd, env });
    if (target.status !== 'ready') return outcome;

    const say = (line = '') => console.log(line);
    for (const line of disclosure(target)) say(line);
    if (!(await askYesNo(QUESTION, { defaultValue: false }))) {
      // A No is an answer, not a "not yet": it is kept, and nothing on this
      // machine brings it up again. Said once, with the file it is noted in
      // and the way to change it. If the note couldn't be written, no promise.
      const kept = updateConfig({ mcp: { declined: true } });
      const later = `If you want it later: npx ${CLI_NAME} ${COMMAND}`;
      say(`  ${dim(kept ? `Not added, and we won't ask again (noted in ${tilde(configPath())}). ${later}` : `Not added. ${later}`)}`);
      outcome = 'declined';
      return outcome;
    }
    const result = await add(target, { say, interactive: true, cwd, env });
    outcome = result.status;
    if (result.status === 'added') await afterAdd(target, result, { say, interactive: true });
    else sayOutcome(target, result, { say });
    say('');
    return outcome;
  } catch (err) {
    debug.log('mcp.offer-error', { message: err?.message || String(err) });
    return 'error';
  } finally {
    debug.log('mcp.offer', { agent, outcome });
  }
}
