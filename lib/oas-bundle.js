import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
import { getGitRoot, isRealInside, realPathOf } from './pathGuard.js';
import { findGitRoot } from './project.js';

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
 *   - a `.yaml`, `.yml` or `.json` file, and not a dotfile,
 *   - a YAML or JSON object: a file that only "parses" as one long string is
 *     not a piece of a spec,
 *   - not ignored by git, which is how a repo marks the files it keeps private.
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
    guard.refused ||= `has a $ref to ${shown}, ${why}. It was not read, and nothing was uploaded.`;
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
        if (!real) refuse(shown, 'which is a link that loops back on itself');
        if (!isRealInside(real, boundary)) refuse(shown, 'which is outside this repo');
        if (path.basename(real).startsWith('.')) refuse(shown, 'which is a dotfile');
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

/** The first of `files` that git ignores, or null. One git call for all of them; no answer (no git, no repo) is null. */
function firstIgnored(files, cwd) {
  if (!files.length) return null;
  let out = '';
  try {
    out = execFileSync('git', ['check-ignore', '-z', '--stdin'], {
      cwd, input: files.map((f) => f.real).join('\0'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000,
    });
  } catch {
    // Exit 1 is "none of them", and anything else (no git, not a repo) has no answer.
    return null;
  }
  const ignored = new Set(out.split('\0').filter(Boolean));
  return files.find((f) => ignored.has(f.real)) || null;
}

// In-process: `@readme/openapi-parser` is async-only. A path, not a parsed object,
// so relative refs resolve against the file (oas-normalize's bundle uses the cwd).
// `root` is the repo the spec's `$ref`s must stay inside (see `refGuard`).
export async function bundleSpec(absPath, label = absPath, { root = null } = {}) {
  const { bundle } = await import('@readme/openapi-parser');
  const guard = refGuard(absPath, root);
  let spec;
  try {
    spec = await bundle(absPath, { resolve: guard.resolvers });
  } catch (err) {
    if (guard.refused) return { ok: false, refused: true, error: `${label} ${guard.refused}` };
    return { ok: false, error: `Couldn't resolve the $refs in ${label}.`, detail: err.message };
  }
  if (guard.refused) return { ok: false, refused: true, error: `${label} ${guard.refused}` };
  const ignored = firstIgnored(guard.files, guard.boundary);
  if (ignored) {
    return { ok: false, refused: true, error: `${label} has a $ref to ${ignored.shown}, which git ignores. Nothing was uploaded.` };
  }
  if (!isObject(spec)) return { ok: false, error: `${label} isn't an OpenAPI spec.` };
  repairRootRefs(spec, absPath);
  const unresolved = externalRefs(spec);
  if (unresolved.length) {
    return { ok: false, error: `${label} has a $ref we couldn't resolve: ${unresolved[0]}` };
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

// What the dashboard should receive for this file. A spec without external refs
// is sent byte for byte as before; one with them is sent bundled, as JSON.
export function readSpecForUpload(absPath, label = absPath) {
  let raw, doc;
  try {
    ({ raw, doc } = parseFile(absPath));
  } catch (err) {
    if (raw === undefined) return { ok: false, error: `Couldn't read ${label}: ${err.message}` };
    // Unparseable here is the server's to report, exactly as it was before.
    return { ok: true, raw, format: absPath.endsWith('.json') ? 'json' : 'yaml', bundled: false };
  }
  if (!externalRefs(doc).length) {
    return { ok: true, raw, format: absPath.endsWith('.json') ? 'json' : 'yaml', bundled: false };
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
