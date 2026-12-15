import fs from 'fs';
import path from 'path';
import { DEFAULT_SITE_URL } from './config.js';
import { loadPrompt } from './ai.js';

/**
 * MCP Events: the deterministic half of `init:events`. Everything here is
 * pure (or a plain local file read) - no prompts, no network, no output -
 * so the command in `steps/init-events.js` stays a thin layer of I/O around it.
 *
 * An event type is `{ name, description?, broadcast, payloadSchema? }`.
 * Per-user types (`broadcast: false`) are delivered to one signed-in docs
 * user, named by `recipient` when the event is pushed. Broadcast types go
 * to every connected agent.
 */

export const PROJECT_ENV = 'RESTLESS_PROJECT';
// What the helper authenticates with at runtime: the project's write key,
// the one the SDK already reads on the same server. It reaches one project.
// The personal API key that configures event types never leaves the CLI.
export const RUNTIME_KEY_ENV = 'RESTLESS_KEY';
export const HELPER_BASENAME = 'restless-emit';
export const TODO_MARKER = 'TODO: call restlessEmit(...)';

const NAME_MAX = 200;
const DESCRIPTION_MAX = 500;
// Control characters and the two Unicode line separators. Names end up in
// scaffolded source and in a prompt, so nothing that can break out of a
// line is allowed in.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const UNSAFE_CHARS_ALL = new RegExp(UNSAFE_CHARS.source, 'g');

/**
 * Text flattened to one printable line. Types already on the project were
 * written by someone else and never went through `validateType`, so this is
 * what stands between a stored name or description and the terminal.
 */
export function oneLine(text) {
  return String(text ?? '').replace(UNSAFE_CHARS_ALL, ' ').replace(/\s+/g, ' ').trim();
}

/** Returns an error string for an invalid type, or null when it is fine. */
export function validateType(type) {
  const name = type?.name;
  if (typeof name !== 'string' || !name.trim()) return 'Event type name is required.';
  if (name.length > NAME_MAX) return `Event type name is over ${NAME_MAX} characters: ${name.slice(0, 40)}...`;
  if (UNSAFE_CHARS.test(name)) return `Event type name contains a control character: ${JSON.stringify(name)}`;
  const description = type.description;
  if (description !== undefined && description !== null) {
    if (typeof description !== 'string') return `Description for ${name} must be text.`;
    if (description.length > DESCRIPTION_MAX) return `Description for ${name} is over ${DESCRIPTION_MAX} characters.`;
    if (UNSAFE_CHARS.test(description)) return `Description for ${name} contains a control character.`;
  }
  return null;
}

/**
 * Parse one `--type` / `--broadcast` flag value: `name` or `name=description`.
 * The name is everything before the first `=`.
 */
export function parseTypeFlag(value, { broadcast = false } = {}) {
  const raw = String(value ?? '');
  const eq = raw.indexOf('=');
  const name = (eq === -1 ? raw : raw.slice(0, eq)).trim();
  const description = eq === -1 ? '' : raw.slice(eq + 1).trim();
  return { name, broadcast, ...(description ? { description } : {}) };
}

/** Every value given for a repeatable `--flag value` on argv. */
export function flagValues(argv, flag) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== flag) continue;
    const val = argv[i + 1];
    if (val !== undefined && !val.startsWith('--')) out.push(val);
  }
  return out;
}

/** Normalize whatever the server returned into `{ enabled, types }`. */
export function normalizeConfig(config) {
  const types = Array.isArray(config?.types) ? config.types : [];
  return {
    enabled: config?.enabled === true,
    types: types
      .filter((t) => t && typeof t.name === 'string')
      .map((t) => ({ ...t, broadcast: t.broadcast === true })),
  };
}

/**
 * Merge the types the user just gave into what the project already has.
 * Matching is by name. An existing type the user did not mention is kept
 * as is, so a re-run never drops one. A mentioned type takes the new
 * `broadcast`, and the new description only when one was given - fields
 * this command does not manage (`payloadSchema`) carry over untouched.
 */
export function mergeTypes(current = [], incoming = []) {
  const merged = current.map((t) => ({ ...t }));
  for (const next of incoming) {
    const i = merged.findIndex((t) => t.name === next.name);
    if (i === -1) {
      merged.push({ ...next });
      continue;
    }
    merged[i] = {
      ...merged[i],
      broadcast: next.broadcast === true,
      ...(next.description ? { description: next.description } : {}),
    };
  }
  return merged;
}

/**
 * What would change if `next` replaced `current`. `changes` is one entry
 * per type (`added` / `changed` / `unchanged`); `changed` is false when a
 * PUT would be a no-op, which is what makes a re-run idempotent.
 */
export function diffConfig(current, next) {
  const before = new Map(current.types.map((t) => [t.name, t]));
  const changes = next.types.map((type) => {
    const old = before.get(type.name);
    if (!old) return { status: 'added', type };
    const fields = [];
    if ((old.broadcast === true) !== (type.broadcast === true)) fields.push('broadcast');
    if ((old.description || '') !== (type.description || '')) fields.push('description');
    return fields.length ? { status: 'changed', type, fields } : { status: 'unchanged', type };
  });
  const enabling = !current.enabled && next.enabled;
  return {
    changes,
    enabling,
    changed: enabling || changes.some((c) => c.status !== 'unchanged'),
  };
}

/**
 * Read one `NAME=value` out of an env file, the same minimal way the
 * `RESTLESS_KEY` lookup does. Quotes are stripped. Null when absent/empty.
 */
export function readEnvValue(envPath, name) {
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    const match = content.match(new RegExp(`^(?:export\\s+)?${name}\\s*=\\s*(.*)$`, 'm'));
    if (!match) return null;
    return match[1].trim().replace(/^['"]|['"]$/g, '') || null;
  } catch {
    return null;
  }
}

/**
 * Pick the project slug when the user did not name one. `projects` is the
 * list from `GET /api/v1/projects`. Returns `{ slug }` when there is exactly
 * one sensible answer, otherwise `{ candidates }` for the caller to ask
 * about (or to refuse with, when nobody is there to ask).
 */
export function pickProject(projects = [], { preferName } = {}) {
  const usable = projects.filter((p) => p && p.slug);
  if (usable.length === 1) return { slug: usable[0].slug };
  const wanted = (preferName || '').trim().toLowerCase();
  const defaultIndex = wanted ? Math.max(0, usable.findIndex((p) => (p.name || '').toLowerCase() === wanted)) : 0;
  return { candidates: usable, defaultIndex };
}

// ── Emit helper scaffolding ───────────────────────────────────────────────

/**
 * Where the emit helper should go, and in which flavor. JavaScript and
 * TypeScript only - the stack the rest of this CLI supports. Returns null
 * for anything else (no `package.json`), and the caller falls back to the
 * setup prompt, which carries the HTTP contract for any language.
 *
 *   variant: 'ts'  - a tsconfig.json or a typescript dependency
 *            'esm' - package.json has "type": "module"
 *            'cjs' - everything else
 */
export function detectHelperTarget(apiDir) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(apiDir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const isTs = fs.existsSync(path.join(apiDir, 'tsconfig.json')) || !!deps.typescript;
  const variant = isTs ? 'ts' : pkg.type === 'module' ? 'esm' : 'cjs';

  // Next to the code that will import it: an existing lib folder if there
  // is one, else the source root, else the package root.
  const dirs = ['src/lib', 'src', 'lib'];
  const dir = dirs.find((d) => {
    try { return fs.statSync(path.join(apiDir, d)).isDirectory(); } catch { return false; }
  }) || '.';
  const file = path.join(apiDir, dir, `${HELPER_BASENAME}.${isTs ? 'ts' : 'js'}`);
  return { variant, file };
}

/** A string literal that is safe on one line of source, whatever is in it. */
function literal(value) {
  return JSON.stringify(String(value))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** One example call per declared type, for the helper's TODO block and the prompt. */
export function exampleCall(type) {
  const recipient = type.broadcast ? '' : ' recipient: user.email,';
  return `await restlessEmit({ name: ${literal(type.name)},${recipient} data: {} });`;
}

/**
 * The helper's source. No dependencies: it uses the `fetch` built into
 * Node 18+. It reads the key and project from the environment, and it
 * never throws - a failed push comes back as `{ ok: false, error }` so an
 * outage on our side can't take down the request that emitted the event.
 */
export function renderHelper({ variant, types = [] }) {
  const ts = variant === 'ts';
  const signature = ts
    ? `export async function restlessEmit(event: RestlessEvent): Promise<RestlessEmitResult> {`
    : variant === 'esm'
      ? `export async function restlessEmit(event) {`
      : `async function restlessEmit(event) {`;
  const typeDecls = ts
    ? `
export interface RestlessEvent {
  /** A declared event type, e.g. "order.shipped". */
  name: string;
  /** Required for per-user types: the email the end user signs into your docs with. */
  recipient?: string;
  /** The payload delivered to agents. */
  data?: unknown;
  /** Optional stable id, used to de-duplicate retries. */
  eventId?: string;
}

export interface RestlessEmitResult {
  ok: boolean;
  status: number;
  error?: string;
}
`
    : `
/**
 * @typedef {object} RestlessEvent
 * @property {string} name A declared event type, e.g. "order.shipped".
 * @property {string} [recipient] Required for per-user types: the email the end user signs into your docs with.
 * @property {unknown} [data] The payload delivered to agents.
 * @property {string} [eventId] Optional stable id, used to de-duplicate retries.
 */
`;
  const examples = types.length
    ? types.map((t) => `//   ${exampleCall(t)}`).join('\n')
    : `//   await restlessEmit({ name: "your.event", recipient: user.email, data: {} });`;
  const jsdocParam = ts ? '' : `\n * @param {RestlessEvent} event\n * @returns {Promise<{ ok: boolean, status: number, error?: string }>}`;
  const catchClause = ts ? 'catch (err: unknown)' : 'catch (err)';
  const footer = variant === 'cjs' ? `\nmodule.exports = { restlessEmit };\n` : '';

  return `// Restless MCP Events helper. Created by \`npx restless init:events\`; yours to edit.
// No dependencies: it uses the fetch built into Node 18+.
//
// Reads from the environment (never hardcode these):
//   ${RUNTIME_KEY_ENV}      your project's write key, the same one the Restless SDK
//                     uses. Keep it out of git.
//   ${PROJECT_ENV}  your project's slug.
//   RESTLESS_API_URL  optional. Overrides the Restless host.
//
// ${TODO_MARKER} where each event happens in your code.
// Nothing calls this helper yet. One example per declared event type:
//
${examples}

const DEFAULT_API_URL = ${literal(DEFAULT_SITE_URL)};
${typeDecls}
/**
 * Push one event to Restless, which delivers it to connected agents.
 *
 * Never throws. A failed push resolves to \`{ ok: false, error }\`, so it
 * cannot break the request that emitted it. Check \`ok\` if you want to log.${jsdocParam}
 */
${signature}
  const key = process.env.${RUNTIME_KEY_ENV};
  const project = process.env.${PROJECT_ENV};
  if (!key || !project) {
    return { ok: false, status: 0, error: '${RUNTIME_KEY_ENV} and ${PROJECT_ENV} must both be set.' };
  }
  const base = (process.env.RESTLESS_API_URL || DEFAULT_API_URL).replace(/\\/+$/, '');
  try {
    const res = await fetch(base + '/api/v1/projects/' + encodeURIComponent(project) + '/events', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: event.name,
        recipient: event.recipient,
        data: event.data,
        eventId: event.eventId,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return { ok: true, status: res.status };
    let message = 'HTTP ' + res.status;
    try {
      const body = await res.json();
      if (body && body.error && body.error.message) message = body.error.message;
    } catch {}
    return { ok: false, status: res.status, error: message };
  } ${catchClause} {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
${footer}`;
}

// ── Setup prompt ──────────────────────────────────────────────────────────

/** How another file in the project would import the helper. */
export function importLine({ variant }) {
  const from = `<relative path to ${HELPER_BASENAME}>`;
  if (variant === 'cjs') return `const { restlessEmit } = require('${from}');`;
  return `import { restlessEmit } from '${from}${variant === 'esm' ? '.js' : ''}';`;
}

/**
 * One event type as a single line of JSON for the prompt. The name and
 * description may have been stored on the project by anyone who can edit
 * it, so they go in as escaped data: JSON escapes every line break and
 * control character, and the backtick is escaped too so nothing can close
 * the code fence the list sits in.
 */
function promptTypeLine(type) {
  const entry = {
    name: String(type.name),
    delivery: type.broadcast ? 'broadcast, no recipient' : 'per-user, needs recipient',
    ...(type.description ? { description: String(type.description) } : {}),
  };
  return JSON.stringify(entry)
    .replace(/`/g, '\\u0060')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * The prompt a user pastes into their coding agent to get `restlessEmit`
 * wired into the right places. `helper` is `{ variant, helperRel }` when
 * the project has a helper (just written, or already there), or null -
 * then the prompt asks the agent to write one from the HTTP contract,
 * which works in any language.
 */
export function buildEventsPrompt({ types = [], helper = null, slug = '' }) {
  const typeLines = types.length ? types.map(promptTypeLine).join('\n') : '(none declared yet)';

  const helperSection = helper
    ? `The helper already exists at \`${helper.helperRel}\` (relative to the project
root). Import it from the file that emits the event:

\`\`\`
${importLine(helper)}
\`\`\`

It takes \`{ name, recipient, data, eventId }\`, never throws, and resolves to
\`{ ok, status, error }\`. Do not rewrite it, and do not add dependencies.`
    : `This project has no \`restlessEmit\` helper yet, so write one first: a
small function named \`restlessEmit\` (use the language's own naming style)
with no new dependencies, that sends:

\`\`\`
POST ${DEFAULT_SITE_URL}/api/v1/projects/<RESTLESS_PROJECT>/events
Authorization: Bearer <${RUNTIME_KEY_ENV}>
Content-Type: application/json

{ "name": "...", "recipient": "...", "data": { ... }, "eventId": "..." }
\`\`\`

Read \`${RUNTIME_KEY_ENV}\` (the project's write key, the one the Restless SDK
uses) and \`${PROJECT_ENV}\` from the environment. It must
never throw or block the caller for long: use a short timeout, catch every
failure, and return a result the caller can ignore.`;

  const findStep = helper
    ? `Open \`${helper.helperRel}\`. If it still has the comment \`${TODO_MARKER}\`,
   that block lists one example call per event type.`
    : `Write the helper described above, next to the code that will call it.`;

  // The type list goes in last, so no placeholder inside a stored name or
  // description is ever substituted.
  return loadPrompt('setup-events', {
    helperSection,
    findStep,
    slug: oneLine(slug).replace(/`/g, "'") || '<your project slug>',
    typeLines,
  });
}
