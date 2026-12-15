import fs from 'fs';
import path from 'path';
import * as defaultUi from '../lib/ui.js';
import { CLI_NAME } from '../lib/config.js';
import { flagValue, initSubcommand } from '../lib/args.js';
import { isAgent, isInteractive } from '../lib/env.js';
import { resolveProjectDirs, findGitRoot } from '../lib/project.js';
import { loadSettings } from '../lib/settings.js';
import { setGitRoot, safeWriteFileSync, safeMkdirSync } from '../lib/pathGuard.js';
import { resolveOwningDir } from '../lib/install-target.js';
import { findExistingEnvFile } from './prepare-account.js';
import {
  API_KEY_ENV, API_KEYS_URL, ApiRequestError, looksLikeApiKey,
  listProjects, getEventsConfig, putEventsConfig,
} from '../lib/restless-api.js';
import {
  PROJECT_ENV, RUNTIME_KEY_ENV, oneLine, validateType, parseTypeFlag, flagValues, normalizeConfig, mergeTypes,
  diffConfig, readEnvValue, pickProject, detectHelperTarget, renderHelper, buildEventsPrompt,
} from '../lib/events.js';
import * as debug from '../lib/debug.js';
import * as telemetry from '../lib/telemetry.js';

/**
 * `restless init:events`: set up MCP Events. Declares the project's event
 * types and turns the feature on, drops a dependency-free `restlessEmit()`
 * helper into the user's code, and prints the prompt that gets it wired in.
 *
 * `init:<thing>` is the namespace for setup commands that are not the main
 * `init` flow. New ones go there. The spaced form (`init events`) works too.
 */

export const COMMAND = 'init:events';

/** True when argv selects this command: `init:events`, `init events`, or either under an init alias. */
export function isInitEvents(argv) {
  return initSubcommand(argv, ['events']) !== null;
}

const { bold, dim, green, red, cyan, yellow } = defaultUi;

/** A failure with a headline and optional dim detail lines. Ends the command with exit 1. */
class CommandError extends Error {
  constructor(message, details = []) {
    super(message);
    this.details = details;
  }
}

function kindLabel(type) {
  return type.broadcast ? 'broadcast' : 'per-user';
}

/** Only the fields the config endpoint documents - never echo back server-side extras. */
function toWire(type) {
  return {
    name: type.name,
    ...(type.description ? { description: type.description } : {}),
    broadcast: type.broadcast === true,
    ...(type.payloadSchema ? { payloadSchema: type.payloadSchema } : {}),
  };
}

/** Flag reference, shared by `--help` here and the main help screen. */
export const EVENTS_FLAGS = [
  ['--type <name[=description]>', 'A per-user event type. Repeatable'],
  ['--broadcast <name[=description]>', 'A broadcast event type. Repeatable'],
  ['--project <slug>', `Which project (defaults to ${PROJECT_ENV}, else your only one)`],
  ['--yes', 'Apply the change without asking'],
  ['--dir <path>', 'The directory that owns your server code'],
  ['--no-scaffold', "Don't write the emit helper"],
  ['--force', 'Overwrite an emit helper that already exists'],
  ['--prompt-file <file>', 'Also write the agent prompt to a file'],
  ['--json', 'Machine-readable output. Never prompts'],
];

export function eventsUsage(cli = CLI_NAME) {
  const width = Math.max(...EVENTS_FLAGS.map(([name]) => name.length));
  return [
    '',
    `  ${bold('Usage')}`,
    `    ${cyan(`npx ${cli} ${COMMAND}`)} ${dim('[options]')}`,
    '',
    `  Declares your MCP event types on your Restless project, turns the feature on,`,
    `  drops a dependency-free ${cyan('restlessEmit()')} helper into your code, and prints a`,
    `  prompt for your coding agent to wire it in.`,
    '',
    `  ${bold('Options')}`,
    ...EVENTS_FLAGS.map(([name, hint]) => `    ${cyan(name.padEnd(width))}  ${dim(hint)}`),
    '',
    `  Needs a Restless API key in ${cyan(API_KEY_ENV)} ${dim(`(create one at ${API_KEYS_URL})`)}.`,
    `  That key is for this command only. Your server sends events with ${cyan(RUNTIME_KEY_ENV)}.`,
    '',
  ].join('\n');
}

/** Ask for event types one at a time until a blank name. */
async function promptForTypes(ui, existing) {
  const types = [];
  console.log('');
  console.log(`  ${bold('Which events will your backend push?')}`);
  console.log(dim('  One at a time, e.g. order.shipped. Leave the name blank when you are done.'));
  while (true) {
    console.log('');
    const name = (await ui.ask(`  Event name: `)).trim();
    if (!name) break;
    const invalid = validateType({ name });
    if (invalid) {
      console.log(`  ${red('✗')} ${invalid}`);
      continue;
    }
    const known = existing.find((t) => t.name === name) || types.find((t) => t.name === name);
    const kind = await ui.singleSelect(
      [
        { label: 'Per-user', hint: 'Goes to one signed-in docs user. You pass their email as the recipient.' },
        { label: 'Broadcast', hint: 'Goes to every connected agent.' },
      ],
      { message: `Who receives ${name}?`, defaultIndex: known?.broadcast ? 1 : 0 },
    );
    const description = (await ui.ask(`  Description ${dim('(optional)')}: `, { defaultValue: known?.description || '' })).trim();
    const type = { name, broadcast: kind === 1, ...(description ? { description } : {}) };
    const invalidFull = validateType(type);
    if (invalidFull) {
      console.log(`  ${red('✗')} ${invalidFull}`);
      continue;
    }
    const dupe = types.findIndex((t) => t.name === name);
    if (dupe === -1) types.push(type);
    else types[dupe] = type;
  }
  return types;
}

function printDiff(diff, slug) {
  console.log('');
  console.log(`  ${bold('MCP Events on')} ${cyan(slug)}`);
  console.log('');
  if (diff.enabling) console.log(`    ${green('+')} Turn MCP Events on`);
  for (const change of diff.changes) {
    const { type } = change;
    // Types already on the project were stored by someone else: flatten
    // them before they reach the terminal.
    const name = oneLine(type.name);
    const tail = `${dim(`(${kindLabel(type)})`)}${type.description ? dim(`  ${oneLine(type.description)}`) : ''}`;
    if (change.status === 'added') console.log(`    ${green('+')} ${bold(name)} ${tail}`);
    else if (change.status === 'changed') console.log(`    ${yellow('~')} ${bold(name)} ${tail} ${dim(`[${change.fields.join(', ')} changed]`)}`);
    else console.log(`    ${dim('=')} ${name} ${tail}`);
  }
  console.log('');
}

async function init({ argv, cwd, env, fetchImpl, ui }) {
  const asJson = argv.includes('--json');
  const interactive = !asJson && isInteractive();
  const say = (...lines) => { if (!asJson) for (const line of lines) console.log(line); };

  // ── Where we are ────────────────────────────────────────────────
  const { rootDir, packageDir } = resolveProjectDirs(cwd);
  setGitRoot(findGitRoot(rootDir) || rootDir);
  let settings = { apis: [] };
  try { settings = loadSettings(rootDir); } catch {}
  const apiRootDir = flagValue(argv, '--dir') || settings.apis?.[0]?.rootDir || '.';
  const apiDir = resolveOwningDir(packageDir, apiRootDir, settings.apis?.[0]?.language || 'javascript');
  const envFile = findExistingEnvFile(apiDir, rootDir);

  // ── Event types from flags (validated before any network call) ──
  const flagTypes = [
    ...flagValues(argv, '--type').map((v) => parseTypeFlag(v, { broadcast: false })),
    ...flagValues(argv, '--broadcast').map((v) => parseTypeFlag(v, { broadcast: true })),
  ];
  for (const type of flagTypes) {
    const invalid = validateType(type);
    if (invalid) throw new CommandError(invalid);
  }
  const names = flagTypes.map((t) => t.name);
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  if (repeated) throw new CommandError(`Event type ${repeated} was given more than once.`);

  // ── API key ─────────────────────────────────────────────────────
  // The environment wins; the project's env file is the fallback, read the
  // same way `key` reads RESTLESS_KEY. The key is never printed.
  const apiKey = env[API_KEY_ENV] || (envFile ? readEnvValue(envFile, API_KEY_ENV) : null);
  if (!apiKey) {
    throw new CommandError(`No Restless API key found.`, [
      `Create one at ${API_KEYS_URL}, then set ${API_KEY_ENV} in your shell for this command.`,
      `This is a personal API key (rk_...), not the RESTLESS_KEY write key the SDK uses. Don't deploy it.`,
    ]);
  }
  if (!looksLikeApiKey(apiKey)) {
    throw new CommandError(`${API_KEY_ENV} doesn't look like a Restless API key (they start with rk_).`, [
      `The RESTLESS_KEY write key the SDK uses won't work here. Create an API key at ${API_KEYS_URL}.`,
    ]);
  }
  const call = { apiKey, fetchImpl };

  // ── Project slug ────────────────────────────────────────────────
  let slug = flagValue(argv, '--project') || env[PROJECT_ENV] || (envFile ? readEnvValue(envFile, PROJECT_ENV) : null);
  if (!slug) {
    const listed = await listProjects(call);
    const picked = pickProject(listed?.projects || [], { preferName: settings.apis?.[0]?.name });
    if (picked.slug) {
      slug = picked.slug;
    } else if (!picked.candidates.length) {
      throw new CommandError(`This API key has no projects yet.`, [
        `Run npx ${CLI_NAME} init to set one up, or pass --project <slug>.`,
      ]);
    } else if (interactive) {
      const idx = await ui.singleSelect(
        picked.candidates.map((p) => ({ label: p.name || p.slug, hint: dim(p.slug) })),
        { message: 'Which project are these events for?', defaultIndex: picked.defaultIndex },
      );
      slug = picked.candidates[idx].slug;
    } else {
      throw new CommandError(`This API key can reach ${picked.candidates.length} projects. Pass --project <slug>.`, [
        `Projects: ${picked.candidates.map((p) => p.slug).join(', ')}`,
      ]);
    }
  }

  // ── Current config, then what the user wants ────────────────────
  const current = normalizeConfig(await getEventsConfig({ ...call, slug }));
  if (!asJson && current.types.length) {
    console.log('');
    console.log(`  ${bold(slug)} already declares:`);
    for (const t of current.types) console.log(`    ${dim('•')} ${oneLine(t.name)} ${dim(`(${kindLabel(t)})`)}`);
  }

  let incoming = flagTypes;
  if (!incoming.length && interactive) incoming = await promptForTypes(ui, current.types);
  const next = { enabled: true, types: mergeTypes(current.types, incoming) };
  if (!next.types.length) {
    throw new CommandError(`No event types to declare.`, [
      `Pass at least one, e.g. npx ${CLI_NAME} ${COMMAND} --type "order.shipped=An order shipped" --broadcast api.maintenance`,
    ]);
  }

  // ── Diff, confirm, apply ────────────────────────────────────────
  const diff = diffConfig(current, next);
  let applied = false;
  if (diff.changed) {
    if (!asJson) printDiff(diff, slug);
    let go = argv.includes('--yes');
    if (!go && interactive) go = await ui.askYesNo(`  Apply this to ${bold(slug)}? ${dim('(Y/n)')} `, { defaultValue: true });
    if (!go) {
      if (interactive) {
        say('', dim('  Nothing changed.'), '');
        return { code: 0 };
      }
      // Nobody is here to confirm a change to a live project, so don't
      // assume a yes. The diff above is the dry run.
      debug.skipReport('init-events.needs-confirmation');
      const pending = diff.changes.filter((c) => c.status !== 'unchanged').map((c) => ({ status: c.status, name: c.type.name }));
      if (asJson) console.log(JSON.stringify({ ok: false, error: 'confirmation_required', slug, enabling: diff.enabling, pending }, null, 2));
      else console.log(`  ${yellow('!')} Not applied. Re-run with ${cyan('--yes')} to make this change.\n`);
      return { code: 1 };
    }
    await putEventsConfig({ ...call, slug, config: { enabled: true, types: next.types.map(toWire) } });
    applied = true;
    say(`  ${green('✓')} MCP Events is on for ${bold(slug)} with ${next.types.length} event type${next.types.length === 1 ? '' : 's'}.`);
  } else {
    say('', `  ${green('✓')} ${bold(slug)} is already up to date. Nothing to change.`);
  }

  // ── Emit helper ─────────────────────────────────────────────────
  let helper = null;       // what the prompt needs: { variant, helperRel }
  let helperStatus = 'skipped';
  if (argv.includes('--no-scaffold')) {
    // Nothing is written, but a helper from an earlier run is still the
    // one the prompt should point at.
    const target = detectHelperTarget(apiDir);
    if (target && fs.existsSync(target.file)) {
      helper = { variant: target.variant, helperRel: path.relative(rootDir, target.file) };
      helperStatus = 'exists';
    }
  } else {
    const target = detectHelperTarget(apiDir);
    if (!target) {
      helperStatus = 'unsupported';
      say(`  ${yellow('!')} No package.json in ${bold(path.relative(rootDir, apiDir) || '.')}, so no helper was written.`,
        dim('    The prompt below has your agent write one in your language instead.'));
    } else {
      const helperRel = path.relative(rootDir, target.file);
      helper = { variant: target.variant, helperRel };
      if (fs.existsSync(target.file) && !argv.includes('--force')) {
        helperStatus = 'exists';
        say(`  ${green('✓')} Kept the helper already at ${bold(helperRel)}. ${dim('(--force rewrites it)')}`);
      } else {
        helperStatus = fs.existsSync(target.file) ? 'overwritten' : 'created';
        safeMkdirSync(path.dirname(target.file), { recursive: true });
        safeWriteFileSync(target.file, renderHelper({ variant: target.variant, types: next.types }));
        say(`  ${green('✓')} Wrote ${bold(helperRel)} ${dim('- restlessEmit({ name, recipient, data })')}`);
      }
    }
  }

  // ── Agent prompt ────────────────────────────────────────────────
  const prompt = buildEventsPrompt({ types: next.types, helper, slug });
  const promptFlag = flagValue(argv, '--prompt-file');
  let promptRel = null;
  if (promptFlag) {
    const promptAbs = path.resolve(cwd, promptFlag);
    safeMkdirSync(path.dirname(promptAbs), { recursive: true });
    safeWriteFileSync(promptAbs, prompt);
    promptRel = path.relative(rootDir, promptAbs);
  }

  debug.log('init-events.done', { slug, applied, types: next.types.length, helperStatus });

  if (asJson) {
    console.log(JSON.stringify({
      ok: true,
      slug,
      enabled: true,
      applied,
      types: next.types.map(toWire),
      helper: { status: helperStatus, file: helper?.helperRel || null },
      env: [RUNTIME_KEY_ENV, PROJECT_ENV],
      promptFile: promptRel,
      prompt,
    }, null, 2));
    return { code: 0 };
  }

  console.log('');
  console.log(`  ${bold('Set these wherever your server runs')} ${dim('(never commit the key)')}`);
  console.log(`    ${cyan(RUNTIME_KEY_ENV)}=${dim('<your project write key, the one the SDK uses>')}`);
  console.log(`    ${cyan(PROJECT_ENV)}=${slug}`);
  console.log(dim(`    ${API_KEY_ENV} was only for this command. Don't deploy it.`));
  console.log('');
  console.log(`  ${bold('Last step: wire it in.')} Nothing calls ${cyan('restlessEmit()')} yet.`);
  const saved = promptRel ? dim(`(also saved to ${promptRel})`) : dim('(--prompt-file <file> saves it)');
  // Run from inside a coding agent, the reader of this output IS the agent.
  console.log(isAgent()
    ? `  The instructions below are for you, the coding agent running this ${saved}:`
    : `  Paste the prompt below into your coding agent ${saved}:`);
  console.log('');
  console.log(dim('  ' + '-'.repeat(60)));
  console.log(prompt);
  console.log(dim('  ' + '-'.repeat(60)));
  console.log('');
  return { code: 0 };
}

/**
 * Run the command. Resolves to an exit code rather than exiting, so
 * `bin/restless.js` owns the exit and the tests can call this directly with a
 * stubbed `fetchImpl` and `ui`.
 */
export async function runInitEvents({
  argv = initSubcommand(process.argv, ['events'])?.rest || [],
  cwd = process.cwd(),
  env = process.env,
  fetchImpl = fetch,
  ui = defaultUi,
} = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(eventsUsage());
    return 0;
  }

  const asJson = argv.includes('--json');
  try {
    return (await init({ argv, cwd, env, fetchImpl, ui })).code;
  } catch (err) {
    // The server's own message is the useful part of an API failure, so it
    // goes out as is. Anything else that isn't ours is a bug - rethrow it.
    const ours = err instanceof CommandError || err instanceof ApiRequestError || err?.code === 'EOUTSIDEROOT';
    if (!ours) throw err;
    const details = err.details || [];
    if (err instanceof ApiRequestError) {
      if (err.status === 401) details.push(`Check ${API_KEY_ENV}. Keys are managed at ${API_KEYS_URL}.`);
      if (err.status === 404) details.push(`Check the project slug, and that this key's account can access it.`);
    }
    // A missing key, a bad flag or a 4xx is the user's to fix, not a failed
    // setup worth sending us a log for. A 5xx or an outage still offers.
    if (!(err instanceof ApiRequestError) || (err.status >= 400 && err.status < 500)) {
      debug.skipReport('init-events.user-error');
    }
    debug.log('init-events.error', { message: err.message, code: err.code, status: err.status });
    if (asJson) {
      console.log(JSON.stringify({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) }, null, 2));
    } else {
      console.log(`\n  ${red('✗')} ${err.message}`);
      for (const line of details) console.log(`    ${dim(line)}`);
      console.log('');
    }
    telemetry.recordError(err.status === 0 ? 'network-unreachable' : 'unknown');
    return 1;
  }
}
