import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
import { getGitRoot, isRealInside, realPathOf } from './pathGuard.js';
import { findGitRoot } from './project.js';
import { CLI_NAME } from './config.js';
import { cleanText, hasControl } from './clean-text.js';
import { parseOas, NOT_AN_OBJECT } from './oas-parse.js';
import { GIT_SAFE } from './git-safe.js';

// A spec split across files with `$ref`s must reach the dashboard as ONE document,
// since the server never resolves a ref to a file on the developer's machine.

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'oas-bundle-worker.js');

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function walk(node, visit) {
  if (Array.isArray(node)) { node.forEach((v) => walk(v, visit)); return; }
  if (!isObject(node)) return;
  visit(node);
  for (const v of Object.values(node)) walk(v, visit);
}

export function externalRefs(spec) {
  const out = [];
  walk(spec, (node) => {
    if (typeof node.$ref === 'string' && !node.$ref.startsWith('#')) out.push(node.$ref);
  });
  return out;
}

function resolvePointer(doc, fragment) {
  let node = doc;
  for (const part of fragment.replace(/^\//, '').split('/').filter(Boolean)) {
    if (node === null || typeof node !== 'object') return undefined;
    node = node[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return node;
}

// The bundler leaves a fragment's pointer back into the ROOT file as a file ref
// (`../openapi.yaml#/components/...`), so those become internal refs.
export function repairRootRefs(spec, absPath) {
  const rootName = path.basename(absPath);
  walk(spec, (node) => {
    if (typeof node.$ref !== 'string' || node.$ref.startsWith('#')) return;
    const [file, fragment] = node.$ref.split('#');
    if (fragment === undefined || path.basename(file) !== rootName) return;
    if (resolvePointer(spec, fragment) !== undefined) node.$ref = `#${fragment}`;
  });
}

const SPEC_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);

/** True when `file`, seen from `root`, sits in a folder whose name starts with a dot. `.restless/` is ours and does not count. */
function inDotFolder(file, root) {
  const folders = path.relative(root, file).split(path.sep).slice(0, -1);
  return folders.some((name) => name.startsWith('.') && name !== '..' && name !== '.restless');
}

/** The file a `$ref` names, as a path on disk. The bundler hands over a path or a `file://` URL, percent-escaped. */
function refToPath(url) {
  const text = String(url).split('#')[0];
  if (/^file:\/\//i.test(text)) return fileURLToPath(text);
  try { return decodeURIComponent(text); } catch { return text; }
}

/**
 * Which files a spec's `$ref`s may pull in.
 *
 * A bundled spec is uploaded, so whatever a `$ref` reads leaves the machine.
 * A spec in a repo we did not write can name anything: `../../.ssh/id_rsa`,
 * `/etc/passwd`, the developer's own `.env`. So a referenced file must be
 *
 *   - inside the repo once symlinks are followed (or, for a spec that is
 *     itself outside the repo, inside that spec's own folder),
 *   - a `.yaml`, `.yml` or `.json` file, and not a dotfile or in a dot-folder
 *     (`.tool/creds.json`; our own `.restless/` is the one exception),
 *   - a YAML or JSON object: a file that only "parses" as one long string is
 *     not a piece of a spec,
 *   - not ignored by git, which is how a repo marks the files it keeps private
 *     (and git has to say so: see `firstIgnored`).
 *
 * A `$ref` to a web address is fetched only over `https`, by the bundler's own
 * reader, which refuses private and local hosts. Plain `http` is refused here.
 *
 * The first refusal is kept in `refused`, as a sentence that names the file.
 */
function refGuard(absPath, root) {
  const spec = realPathOf(absPath) || absPath;
  const repo = root || getGitRoot() || findGitRoot(path.dirname(absPath));
  const boundary = repo && isRealInside(absPath, repo) ? realPathOf(repo) : path.dirname(spec);
  const guard = { refused: null, files: [], boundary };
  const refuse = (shown, why) => {
    guard.refused ||= `has a $ref to ${cleanText(shown, { max: 300 })}, ${why}. It was not read, and nothing was uploaded.`;
    throw new Error(guard.refused);
  };
  guard.resolvers = {
    // The bundler's own web reader keeps its checks (no private or local
    // host) and is only ever offered `https`. Everything else comes here.
    http: { timeout: 10000, canRead: (file) => /^https:\/\//i.test(file.url) },
    file: {
      order: 1,
      canRead: (file) => !/^https:\/\//i.test(file.url),
      read(file) {
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(file.url) && !/^file:\/\//i.test(file.url)) {
          refuse(String(file.url).split('#')[0], 'which is not an https address (only https is fetched)');
        }
        const asked = refToPath(file.url);
        const real = realPathOf(asked);
        if (real && real === spec) return fs.readFileSync(real);
        const shown = path.relative(path.dirname(spec), asked) || asked;
        if (hasControl(asked)) refuse(shown, 'which has a line break or a control character in its name');
        if (!real) refuse(shown, 'which is a link that loops back on itself');
        if (!isRealInside(real, boundary)) refuse(shown, 'which is outside this repo');
        if (path.basename(real).startsWith('.')) refuse(shown, 'which is a dotfile');
        if (inDotFolder(real, boundary)) refuse(shown, 'which is in a folder whose name starts with a dot');
        if (!SPEC_EXTENSIONS.has(path.extname(real).toLowerCase())) refuse(shown, 'which is not a .yaml, .yml or .json file');
        const raw = fs.readFileSync(real);
        let doc;
        try { doc = real.toLowerCase().endsWith('.json') ? JSON.parse(raw.toString('utf8')) : yaml.load(raw.toString('utf8')); } catch {}
        if (!isObject(doc)) refuse(shown, 'which does not hold a YAML or JSON object');
        guard.files.push({ real, shown });
        return raw;
      },
    },
  };
  return guard;
}

/** True when `dir` sits in a git checkout: a `.git` entry here or in a folder above. Asked of the disk, not of git. */
function inGitCheckout(dir) {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return true;
    if (path.dirname(at) === at) return false;
  }
}

/** One file, asked from its own folder, so a submodule answers for the files in it. true, false, or null for no answer. */
function gitIgnores(real) {
  const cwd = path.dirname(real);
  try {
    execFileSync('git', [...GIT_SAFE, 'check-ignore', '-q', '--', real], { cwd, stdio: 'ignore', timeout: 10000 });
    return true;
  } catch (err) {
    if (err?.status === 1) return false;
    // No checkout on disk: there is no git here, so nothing is "kept out of git".
    return inGitCheckout(cwd) ? null : false;
  }
}

/**
 * The first of `files` that may not be uploaded because of git: one it
 * ignores (`ignored`), or one it gave no answer about (`unknown`). Null when
 * git cleared them all.
 *
 * Only git's own "none of them" (exit 1) clears a file. One call covers them
 * all; when that call fails (a path inside a submodule makes it exit 128 for
 * every path), each file is asked about alone. A file git cannot answer for
 * is refused: "no answer" once meant "not ignored", and an ignored file went
 * out next to a `$ref` into a submodule. A folder that is not a git checkout
 * at all has no ignore rule; every other rule still holds there.
 */
function firstIgnored(files, cwd) {
  if (!files.length) return null;
  try {
    const out = execFileSync('git', [...GIT_SAFE, 'check-ignore', '-z', '--stdin'], {
      cwd, input: files.map((f) => f.real).join('\0'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000,
    });
    const ignored = new Set(out.split('\0').filter(Boolean));
    const hit = files.find((f) => ignored.has(f.real));
    if (hit) return { ...hit, ignored: true };
  } catch (err) {
    if (err?.status === 1) return null;
  }
  for (const file of files) {
    const answer = gitIgnores(file.real);
    if (answer === true) return { ...file, ignored: true };
    if (answer === null) return { ...file, unknown: true };
  }
  return null;
}

// In-process: `@readme/openapi-parser` is async-only. A path, not a parsed object,
// so relative refs resolve against the file (oas-normalize's bundle uses the cwd).
// `root` is the repo the spec's `$ref`s must stay inside (see `refGuard`).
export async function bundleSpec(absPath, label = absPath, { root = null } = {}) {
  const { bundle } = await import('@readme/openapi-parser');
  label = cleanText(label, { max: 300 }); // a path, printed: one clean line
  const guard = refGuard(absPath, root);
  let spec;
  try {
    spec = await bundle(absPath, { resolve: guard.resolvers });
  } catch (err) {
    if (guard.refused) return { ok: false, refused: true, error: `${label} ${guard.refused}` };
    return { ok: false, error: `Couldn't resolve the $refs in ${label}.`, detail: cleanText(err.message, { max: 400 }) };
  }
  if (guard.refused) return { ok: false, refused: true, error: `${label} ${guard.refused}` };
  const kept = firstIgnored(guard.files, guard.boundary);
  if (kept) {
    const why = kept.ignored ? 'which git ignores' : 'and git could not say whether that file is ignored';
    return { ok: false, refused: true, error: `${label} has a $ref to ${cleanText(kept.shown, { max: 300 })}, ${why}. Nothing was uploaded.` };
  }
  if (!isObject(spec)) return { ok: false, error: `${label} isn't an OpenAPI spec.` };
  repairRootRefs(spec, absPath);
  const unresolved = externalRefs(spec);
  if (unresolved.length) {
    return { ok: false, error: `${label} has a $ref we couldn't resolve: ${cleanText(unresolved[0], { max: 300 })}` };
  }
  return { ok: true, spec };
}

// The same, for the synchronous readers (hashing, endpoint counts). Only ever
// reached for a spec with external refs, so a single-file spec never pays for it.
export function bundleSpecSync(absPath, label = absPath) {
  let out;
  try {
    out = execFileSync(process.execPath, [WORKER, absPath, label, getGitRoot() || ''], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      timeout: 60000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    out = err.stdout;
  }
  try {
    return JSON.parse(out);
  } catch {
    return { ok: false, error: `Couldn't resolve the $refs in ${label}.` };
  }
}

function parseFile(absPath) {
  const raw = fs.readFileSync(absPath, 'utf8');
  return { raw, doc: absPath.endsWith('.json') ? JSON.parse(raw) : yaml.load(raw) };
}

const isVersion = (value) => (typeof value === 'string' && value.trim() !== '') || typeof value === 'number';

/**
 * Whether the file a spec is read from may be read at all. Null when it may,
 * otherwise why not, as the rest of a sentence that starts with its name.
 *
 * The path comes from `.restless/settings.json`, a flag or a scan, and none
 * of those is a reason to trust it: `oasFile: ".env"` is a path too. So the
 * file is held to what a `$ref` is held to (see `refGuard`): inside the repo
 * once links are followed, a `.yaml`, `.yml` or `.json` file, not a dotfile,
 * and not one git ignores.
 *
 * `named`: the person gave this path themselves and it is being copied into
 * the repo, so where it is now and what git thinks of it do not apply.
 *
 * A spec we wrote under `.restless/` is ours whatever git is told about that
 * folder: someone who keeps `.restless/` out of git still gets their spec
 * uploaded. It has to pass everything else.
 */
function specFileProblem(absPath, { named = false } = {}) {
  if (hasControl(absPath)) return { why: 'has a line break or a control character in its name' };
  const real = realPathOf(absPath);
  if (!real) return { why: 'is a link that loops back on itself' };
  const repo = named ? null : getGitRoot() || findGitRoot(path.dirname(path.resolve(absPath)));
  if (repo && !isRealInside(absPath, repo)) return { why: 'is outside this repo' };
  for (const file of [absPath, real]) {
    if (path.basename(file).startsWith('.')) return { why: 'is a dotfile' };
    if (!SPEC_EXTENSIONS.has(path.extname(file).toLowerCase())) return { why: 'is not a .yaml, .yml or .json file' };
  }
  if (repo) {
    const realRepo = realPathOf(repo) || repo;
    if (inDotFolder(real, realRepo) || inDotFolder(path.resolve(absPath), repo)) return { why: 'is in a folder whose name starts with a dot' };
    const ours = path.relative(realRepo, real).split(path.sep).includes('.restless');
    const kept = ours ? null : firstIgnored([{ real }], realRepo);
    if (kept?.unknown) return { why: 'could not be checked: git could not say whether it is ignored' };
    if (kept) {
      return {
        why: 'is ignored by git, and Restless does not upload a file a repo keeps out of git',
        next: ` If it is your real spec (a generated file, say), take it out of .gitignore, or copy it to a path git does not ignore and run npx ${CLI_NAME} update --oas <that file>.`,
      };
    }
  }
  return null;
}

/**
 * What the dashboard should receive for this file, and the one place every
 * upload reads a spec from: setup, `key`, `login`, `register`, `update` and
 * `update --refresh` all come through here before anything is sent.
 *
 * The file has to pass `specFileProblem`, parse, and be an OpenAPI document:
 * an object with `openapi` or `swagger` at the top. A file that fails any of
 * those is refused by name and never sent, in whole or in part. A spec with
 * no external refs is sent as it was written; one with them is sent bundled,
 * as JSON.
 */
export function readSpecForUpload(absPath, label = absPath, { named = false } = {}) {
  label = cleanText(label, { max: 300 }); // a path, printed: one clean line
  const refuse = (why, next = '') => ({ ok: false, refused: true, error: `${label} ${why}. Nothing was uploaded.${next}` });
  const problem = specFileProblem(absPath, { named });
  if (problem) return refuse(problem.why, problem.next);
  const isJson = absPath.toLowerCase().endsWith('.json');
  let raw;
  try {
    raw = fs.readFileSync(absPath, 'utf8');
  } catch (err) {
    return { ok: false, error: `Couldn't read ${label}: ${err.code || 'it could not be opened'}` };
  }
  // Parsed the way the rest of the CLI and the server parse a spec (`parseOas`,
  // with its repair for an unquoted colon in an `example`), so a spec that
  // validates here is not refused here. A parser's message quotes the text it
  // choked on, and this may not be a spec: it is not repeated.
  const parsed = parseOas(raw, isJson ? 'json' : 'yaml');
  const doc = parsed.ok ? parsed.oas : null;
  if (!parsed.ok && parsed.error !== NOT_AN_OBJECT) return refuse(`could not be read as ${isJson ? 'JSON' : 'YAML'}`);
  if (!isObject(doc) || !(isVersion(doc.openapi) || isVersion(doc.swagger))) {
    return refuse('is not an OpenAPI document (it has no `openapi` or `swagger` at the top)');
  }
  if (!externalRefs(doc).length) {
    return { ok: true, raw, format: isJson ? 'json' : 'yaml', bundled: false };
  }
  const res = bundleSpecSync(absPath, label);
  if (!res.ok) return res;
  return { ok: true, raw: JSON.stringify(res.spec), format: 'json', bundled: true };
}

// A parsed spec with every external ref bundled in. Falls back to the file as
// written when the refs don't resolve, which is how every reader behaved before.
export function loadBundledOas(absPath) {
  let doc;
  try {
    ({ doc } = parseFile(absPath));
  } catch {
    return null;
  }
  if (!isObject(doc) || !externalRefs(doc).length) return doc;
  const res = bundleSpecSync(absPath);
  return res.ok ? res.spec : doc;
}
