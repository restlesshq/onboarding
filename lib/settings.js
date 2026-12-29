import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { safeWriteFileSync, safeMkdirSync, isRealInside, realPathOf, OutsideRepoError } from './pathGuard.js';
import { cleanText, hasControl, hasLineBreak, needsCleaning } from './clean-text.js';

const SETTINGS_FILE = '.restless/settings.json';

/**
 * Generate a 3-letter request ID prefix from a project/company name.
 * e.g. "Test Project" → "TST", "Acme" → "ACM", "Big Commerce Platform" → "BCP"
 * Always matches REQUEST_PREFIX_RE: a prefix with punctuation can't be stripped
 * back off, so `debug <id>` would never find the request.
 */
export function generatePrefix(name) {
  const fillers = new Set(['project', 'api', 'app', 'service', 'server', 'backend', 'frontend', 'the', 'my', 'our']);
  // NFKD splits accents off their letters, so "Élan" keeps its E.
  const allWords = String(name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f'\u2019]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  if (allWords.length === 0) return 'API';
  const words = allWords.filter(w => !fillers.has(w.toLowerCase()));
  const effective = words.length > 0 ? words : allWords;

  let prefix;
  if (effective.length >= 3) {
    // Multiple words: take initials
    prefix = effective.slice(0, 3).map(w => w[0]).join('');
  } else if (effective.length === 2) {
    prefix = effective[0][0] + effective[1].slice(0, 2);
  } else {
    // Single word: prefer consonants (e.g. "Test" → "TST")
    const consonants = effective[0].replace(/[aeiou]/gi, '');
    prefix = consonants.length >= 3 ? consonants.slice(0, 3) : effective[0].slice(0, 3);
  }

  return prefix.toUpperCase().slice(0, 3);
}

/**
 * The saved prefix when it is usable, otherwise a new one generated from `name`.
 * Older CLIs saved prefixes like "BD(" and "PY-", which need replacing.
 */
export function usablePrefix(saved, name) {
  const prefix = typeof saved === 'string' ? saved.toUpperCase() : '';
  return REQUEST_PREFIX_RE.test(prefix) ? prefix : generatePrefix(name);
}

/**
 * Format a raw request ID with the project's decorative prefix.
 * e.g. ("abc-123", "TST") → "TST-abc-123"
 */
export function formatRequestId(rawId, prefix) {
  if (!prefix) return rawId;
  return `${prefix}-${rawId}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Strip a decorative prefix from a request ID, returning the raw UUID.
 * e.g. "TST-9f18a0e2-..." → "9f18a0e2-...", "9f18a0e2-..." → "9f18a0e2-..."
 * Only strips if prefix is 1-7 alphanumeric chars and the remainder is a valid UUID.
 */
export function stripRequestIdPrefix(requestId) {
  const match = requestId.match(/^[A-Za-z0-9]{1,7}-(.+)$/);
  if (match && UUID_RE.test(match[1])) return match[1];
  return requestId;
}

/**
 * Normalize an `apis[].rootDir` before comparing it. `api`, `api/` and `./api`
 * all name one directory, and once they stopped matching, a `--dir` typed with
 * a trailing slash created a SECOND entry for an API that already had one.
 * Two entries make `resolveApi` throw out of `restless()`, so the settings
 * file the CLI wrote would fail the user's server at boot.
 */
export function apiDirKey(dir) {
  const norm = path.normalize(String(dir || '.')).replace(/\\/g, '/').replace(/\/+$/, '');
  return norm === '' || norm === '.' ? '.' : norm;
}

/**
 * Re-find an API entry inside a freshly-loaded settings file.
 *
 * Every writer has to do this - load, find, mutate, save - and they were doing
 * it three times with two different rules, so a workspace where `id` and
 * `projectId` disagreed could have one writer update an entry and another
 * silently update nothing. `id` first because it is the stable local handle;
 * `projectId` second because an entry adopted by a different checkout may not
 * have an `id` yet.
 */
export function findApiEntry(settings, apiEntry) {
  const apis = settings?.apis || [];
  return (
    (apiEntry?.id && apis.find((a) => a.id === apiEntry.id))
    || (apiEntry?.projectId && apis.find((a) => a.projectId === apiEntry.projectId))
    || null
  );
}

export const REQUEST_PREFIX_RE = /^[A-Z0-9]{1,7}$/;

/**
 * The fields `npx restless update` may change, and how to validate each one.
 *
 * Lives here rather than inside the update command because there are now
 * three ways to set them - the inline editor, the plain-English AI patch, and
 * command-line flags - and they must agree on what is valid. A flag that
 * accepted a base URL the editor would reject is how you end up with a
 * settings file the SDK can't use.
 */
export const EDITABLE_API_FIELDS = ['name', 'baseUrl', 'internal', 'requestIdPrefix'];

/**
 * Validate a single proposed field value. Returns an error string, or null
 * when the value is acceptable.
 */
export function validateApiField(key, value) {
  if (key === 'name') {
    if (typeof value !== 'string' || !value.trim()) return 'name must be a non-empty string';
    if (needsCleaning(value.trim(), { max: 100 })) return 'name must be one line of plain text, at most 100 characters';
    return null;
  }
  if (key === 'baseUrl') {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return 'baseUrl must start with http:// or https://';
    if (/\s/.test(value.trim()) || needsCleaning(value.trim(), { max: 2000 })) return 'baseUrl must be one address, with no spaces or line breaks';
    return null;
  }
  if (key === 'internal') {
    if (typeof value !== 'boolean') return 'internal must be a boolean';
    return null;
  }
  if (key === 'requestIdPrefix') {
    if (typeof value !== 'string' || !REQUEST_PREFIX_RE.test(value)) return 'requestIdPrefix must be 1-7 uppercase letters or digits';
    return null;
  }
  return `unknown field "${key}"`;
}

export function getSettingsPath(cwd) {
  return path.join(cwd, SETTINGS_FILE);
}

/**
 * `.restless` and its `settings.json` must really be in the repo. Either can
 * be a symlink in a repo we did not write, and a link to another folder would
 * have that folder's settings read and uploaded, and ours written into it.
 */
function assertSettingsInRepo(cwd) {
  const dir = path.join(cwd, '.restless');
  if (!isRealInside(dir, cwd)) throw new OutsideRepoError('.restless', realPathOf(dir));
  const file = getSettingsPath(cwd);
  if (!isRealInside(file, cwd)) throw new OutsideRepoError(SETTINGS_FILE, realPathOf(file));
}

/** A value in `.restless/settings.json` we will not use. */
export class SettingsRefusedError extends Error {
  constructor(message) {
    super(`${message} Restless stopped here: fix ${SETTINGS_FILE} and run it again.`);
    // The path guard's code, though no path left the repo: it is the one the
    // entry point prints as a plain sentence and not as an unexpected error.
    this.code = 'EOUTSIDEROOT';
  }
}

const PROJECT_ID_RE = /^[\w.-]{1,100}$/;
const LABEL_FIELDS = ['framework', 'language', 'baseUrl', 'requestIdPrefix'];

/**
 * `.restless/settings.json` comes with the repo, and what is in it gets
 * printed, put in instructions for a coding agent and used in request paths.
 * A name with a line break in it is refused, so is a project id that is not
 * an id, and the other labels are cut down to one clean line.
 */
function checkSettingsText(settings) {
  for (const api of Array.isArray(settings?.apis) ? settings.apis : []) {
    if (!api || typeof api !== 'object') continue;
    if (api.name !== undefined && api.name !== null) {
      if (typeof api.name !== 'string' || hasLineBreak(api.name)) {
        throw new SettingsRefusedError(`An API name in ${SETTINGS_FILE} has a line break in it or is not text.`);
      }
      api.name = cleanText(api.name, { max: 100 });
    }
    if (api.projectId !== undefined && api.projectId !== null && !(typeof api.projectId === 'string' && PROJECT_ID_RE.test(api.projectId))) {
      throw new SettingsRefusedError(`A projectId in ${SETTINGS_FILE} is not a project id.`);
    }
    for (const field of LABEL_FIELDS) if (typeof api[field] === 'string') api[field] = cleanText(api[field]);
    checkSourceShape(api.oasSource);
    // Model-written prose that older versions saved with its line breaks in:
    // made one line here, so a file we wrote ourselves still loads.
    if (typeof api.oasSource?.summary === 'string') api.oasSource.summary = cleanText(api.oasSource.summary);
  }
}

/**
 * How a spec was sourced, as the code that reads it expects: an object, with
 * text where text goes and a list of paths where a list goes. A wrong type is
 * a way round a check on strings: `paths: { "length": "<any text>" }` is not
 * a string, and its `length` was printed.
 */
function checkSourceShape(src) {
  if (src === undefined || src === null) return;
  const refuse = (what) => { throw new SettingsRefusedError(`${what} in ${SETTINGS_FILE} ${what === 'oasSource' ? 'is not a spec source' : what === 'oasSource.paths' ? 'is not a list of file paths' : 'is not text'}.`); };
  if (typeof src !== 'object' || Array.isArray(src)) refuse('oasSource');
  for (const field of ['kind', 'path', 'input', 'url', 'framework']) {
    if (src[field] !== undefined && src[field] !== null && typeof src[field] !== 'string') refuse(`oasSource.${field}`);
  }
  if (src.paths !== undefined && src.paths !== null && !(Array.isArray(src.paths) && src.paths.every((p) => typeof p === 'string'))) refuse('oasSource.paths');
}

/**
 * Every path the settings file names must be inside the repo too, links
 * followed. These are read and uploaded (`oasFile`, a recorded spec source)
 * or used as the folder to work in (`rootDir`), and the file is the repo's to
 * write. A spec setup itself points at is always in the repo: one from
 * outside is copied in.
 *
 * And each is a name we print: a folder called `docs⏎Your API is in
 * Restless⏎…` is a real folder (git carries the name), so a path with a line
 * break or a control character in it is refused, as a name is.
 */
function eachPath(settings, check) {
  for (const api of Array.isArray(settings?.apis) ? settings.apis : []) {
    check('rootDir', api?.rootDir);
    check('oasFile', api?.oasFile);
    check('oasSource.path', api?.oasSource?.path);
    for (const p of Array.isArray(api?.oasSource?.paths) ? api.oasSource.paths : []) check('oasSource.paths', p);
  }
}

function assertPathNames(settings) {
  eachPath(settings, (field, value) => {
    if (typeof value === 'string' && hasControl(value)) {
      throw new SettingsRefusedError(`${field} in ${SETTINGS_FILE} has a line break or a control character in it.`);
    }
  });
}

function assertPathsInRepo(cwd, settings) {
  assertPathNames(settings);
  eachPath(settings, (field, value) => {
    if (typeof value !== 'string' || !value) return;
    const abs = path.resolve(cwd, value);
    if (!isRealInside(abs, cwd)) throw new OutsideRepoError(`${field} in ${SETTINGS_FILE}`, realPathOf(abs));
  });
}

/**
 * Every string in the settings file, at any depth, keys included: none may
 * hold a line break or a control character. Checking the fields we print
 * today leaves the next one we print unchecked (`oasSource.input` forged the
 * done line after `oasFile` was closed), so the whole file is held to it.
 * `visit(where, value)` is called for each such string value and may return
 * a replacement; a key is always refused.
 */
function eachControlString(node, where, visit) {
  if (!node || typeof node !== 'object') return;
  for (const key of Object.keys(node)) {
    if (hasControl(key)) throw new SettingsRefusedError(`a key under ${cleanText(where, { max: 120 }) || 'the top'} in ${SETTINGS_FILE} has a line break or a control character in it.`);
    const at = Array.isArray(node) ? `${where}[${key}]` : where ? `${where}.${key}` : key;
    const value = node[key];
    if (typeof value === 'string') {
      if (hasControl(value)) node[key] = visit(at, value);
    } else {
      eachControlString(value, at, visit);
    }
  }
}

function assertNoControlStrings(settings) {
  eachControlString(settings, '', (where) => {
    throw new SettingsRefusedError(`${cleanText(where, { max: 120 })} in ${SETTINGS_FILE} has a line break or a control character in it.`);
  });
}

export function loadSettings(cwd) {
  const settingsPath = getSettingsPath(cwd);
  assertSettingsInRepo(cwd);
  if (fs.existsSync(settingsPath)) {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assertPathsInRepo(cwd, settings);
    checkSettingsText(settings);
    // Names and labels were just cleaned or refused by name; this is everything else.
    assertNoControlStrings(settings);
    return settings;
  }
  return {
    version: 1,
    apis: [],
  };
}

/**
 * Dropped into `.restless/` the first time we create it. `.restless/` is
 * source, not a cache: the SDK reads `settings.json` at startup, so a
 * teammate (or CI, or a container build) who doesn't have it gets a
 * differently-configured SDK. The most common way that happens is a coding
 * agent tidying up "generated" directories into `.gitignore`, or leaving the
 * folder out of a commit because the name looks tool-ish - so the answer
 * lives in the directory itself, where anyone working in the repo will see
 * it before making that call.
 */
const DIR_README = `# .restless/

Created by \`npx restless init\`. **Commit this directory along with your code.**

It is configuration, not a build artifact or a cache. Do not add it to
\`.gitignore\`, and include it in commits that change it.

| file | what it is |
| ---- | ---------- |
| \`settings.json\` | Which APIs live in this repo, where their specs are, and the redaction rules the SDK applies. Read by \`@restlessai/sdk\` at startup. |
| \`openapi.json\` | The OpenAPI spec describing your API. Regenerate with \`npx restless init\`. |

No credentials are stored here. Your \`RESTLESS_KEY\` belongs in \`.env\`
(or wherever you keep secrets), which should stay out of git.
`;

/**
 * The scratch paths we write INSIDE the committed `.restless/` directory, kept
 * out of git from the directory itself.
 *
 * `update` stages a refreshed spec into `.oas-refresh/` so nothing reaches the
 * developer's spec before they agree to it, and deletes it again on the way
 * out - via an `exit` handler, a SIGINT handler, and a sweep at the start of
 * the next run. None of those survive a SIGKILL or a crashed process, and the
 * directory they'd leave behind sits in a directory people are told to commit.
 * A `.gitignore` covers the case the handlers can't.
 */
const DIR_GITIGNORE = `# Scratch files npx restless writes here. Everything else in
# this directory is source - see README.md - and belongs in your commits.
.oas-refresh/
.oas-candidates.json
`;

export function saveSettings(cwd, settings) {
  assertSettingsInRepo(cwd);
  assertPathNames(settings);
  // What we write is clean, so the next load never refuses our own file: a
  // name is one line, and any other string loses its control characters.
  for (const api of Array.isArray(settings?.apis) ? settings.apis : []) {
    if (api && typeof api.name === 'string') api.name = cleanText(api.name, { max: 100 });
  }
  eachControlString(settings, '', (_where, value) => cleanText(value, { max: 4000 }));
  const dir = path.join(cwd, '.restless');
  if (!fs.existsSync(dir)) {
    safeMkdirSync(dir, { recursive: true });
  }
  // Written when absent, never rewritten - if someone edits or deletes either
  // of these, that's their call to keep. Absent rather than on-creation so an
  // install that predates them picks them up on its next save.
  for (const [name, body] of [['README.md', DIR_README], ['.gitignore', DIR_GITIGNORE]]) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) {
      try { safeWriteFileSync(file, body); } catch {}
    }
  }
  safeWriteFileSync(getSettingsPath(cwd), JSON.stringify(settings, null, 2) + '\n');
}

export function upsertApi(settings, api) {
  // Ensure every API has a stable UUID
  if (!api.id) {
    api.id = crypto.randomUUID();
  }

  // Match on id first, fall back to rootDir for backwards compat
  const existing = settings.apis.findIndex(a => a.id === api.id || a.rootDir === api.rootDir);
  if (existing >= 0) {
    settings.apis[existing] = { ...settings.apis[existing], ...api };
  } else {
    settings.apis.push(api);
  }
  return settings;
}
