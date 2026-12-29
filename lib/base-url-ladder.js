import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import dns from 'dns/promises';
import { normalize } from './base-url.js';
import { scanRepoForBaseUrls, publicHttpsUrl, environmentOf } from './base-url-scan.js';
import { lookupPlatforms } from './base-url-platform.js';
import { extractJson } from './extract-json.js';
import { CLI_NAME } from './config.js';
import { cleanText } from './clean-text.js';
import { holdsSecrets } from './tool-guard.js';
import { GIT_SAFE } from './git-safe.js';

/**
 * The API's production base URL, found during setup, strongest evidence
 * first:
 *
 *   1. the OpenAPI file's own `servers`, when one is a public https address
 *   2. the repo: deploy config, env templates, docs, code (`base-url-scan`)
 *   3. the hosting platform, through a CLI already signed in (`base-url-platform`)
 *   4. one request to each of the best few, to see that something answers
 *   5. a model reading the repo, when 2 to 4 leave it unsettled and nobody
 *      is at the keyboard
 *
 * It ends in one of three ways: an address it is sure enough of to record,
 * a short list of guesses for someone to choose from, or nothing. A wrong
 * address is worse than none, so "sure enough" is strict: it answered, it
 * is not a preview, and no other address has a comparable claim.
 *
 * Read-only throughout. The one request per candidate is a GET that follows
 * no redirect and reads no body, sent only to a host whose address is public,
 * and only for an address from a file git tracks and nobody has changed
 * (`sourceCommitted`).
 */

/** A candidate at or above this, that answered, is recorded without asking. */
const SURE = 70;
/** A different site this close to the best one makes it a tie. */
const TIE_MARGIN = 5;
/** Below this a rival is too weak to stand in the way of a strong pick. */
const RIVAL_FLOOR = 60;
const CHECK_TOP = 4;
const CHECK_TIMEOUT_MS = 3000;

// ── Step 1: the spec ──────────────────────────────────────────────────────

/**
 * The spec's own production server. A list of servers usually runs
 * production, staging, local: take the first public https one that isn't
 * marked as something other than production. Plain http is never taken at
 * its word, here or anywhere else: see `httpTwinsFromSpec`.
 */
export function fromSpecServers(oas) {
  const servers = (Array.isArray(oas?.servers) ? oas.servers : [])
    .map((server) => ({ url: normalize(server?.url), hint: `${server?.description || ''}` }))
    .filter((server) => server.url && /^https:\/\//i.test(server.url));
  if (!servers.length) return null;
  const best = servers.find((s) => environmentOf(s.url, s.hint) !== 'preview') || servers[0];
  return best.url;
}

/**
 * A spec whose servers are plain http (`http://api.acme.com`) names the
 * host all the same. Its https twin is a strong candidate, and like every
 * other one it has to answer before it is recorded.
 */
export function httpTwinsFromSpec(oas, file = null) {
  const out = [];
  for (const server of Array.isArray(oas?.servers) ? oas.servers : []) {
    if (typeof server?.url !== 'string' || !/^http:\/\//i.test(server.url.trim())) continue;
    const url = publicHttpsUrl(server.url.trim().replace(/^http:/i, 'https:'), { path: 'keep' });
    if (url) out.push({ url, source: 'your OpenAPI file', file, weight: 85, env: environmentOf(url, `${server.description || ''}`) });
  }
  return out;
}

// ── Step 4: does anything answer there ────────────────────────────────────

/**
 * True when git tracks `file` and it is exactly as committed. No answer from
 * git is false.
 *
 * Asked from `root`, the repo the run is in, never from the file's own
 * folder: a folder cannot vouch for itself. Asked about the real file: a
 * tracked link is unchanged whatever it points at, so a path that is a link,
 * or goes through one, is not taken. And asked by exact name
 * (`--literal-pathspecs`): to git, `docs/a?.md` would also mean `docs/ab.md`.
 */
export function trackedUnchanged(file, root) {
  if (!root) return false;
  let real;
  let realRoot;
  try { real = fs.realpathSync(file); realRoot = fs.realpathSync(root); } catch { return false; }
  const inside = path.relative(path.resolve(root), path.resolve(file));
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || real !== path.join(realRoot, inside)) return false;
  const run = (args) => execFileSync('git', [...GIT_SAFE, '--literal-pathspecs', ...args, '--', real], {
    cwd: realRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
  });
  try {
    run(['ls-files', '--error-unmatch']);
    return run(['status', '--porcelain']).trim() === '';
  } catch {
    return false;
  }
}

/**
 * Whether the address in a find may be looked up and requested.
 *
 * A lookup sends the host name out of this machine, and the name came from a
 * file. Under Codex a model runs before this search, in a sandbox with no
 * network that can still write files in the repo: a host name it writes into
 * `render.yaml` or into the spec is a message, and our lookup would deliver
 * it. So a name is only looked up when git tracks its file and the file is
 * as committed, which nothing in this run can have written. What a hosting
 * platform's own CLI answered is not a file and is checked as before.
 *
 * An address that is not checked is not confirmed: it can be offered to a
 * person, and is never recorded on its own.
 */
export function sourceCommitted(find, { rootDir = null } = {}) {
  return find?.platform === true || (typeof find?.file === 'string' && trackedUnchanged(find.file, rootDir));
}

/** True for an address that is loopback, private, link-local or otherwise not on the public internet. */
export function isPrivateAddress(ip) {
  const text = String(ip || '').toLowerCase();
  const mapped = text.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const v4 = mapped ? mapped[1] : /^\d+\.\d+\.\d+\.\d+$/.test(text) ? text : null;
  if (v4) {
    const [a, b] = v4.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return text === '::' || text === '::1' || /^f[cd]/.test(text) || /^fe[89ab]/.test(text);
}

/**
 * One harmless request: does something answer at `url`? Any HTTP response
 * counts, a 404 included, since an API's root often has nothing on it.
 *
 * The hostname came out of a file in the repo, so before anything is sent
 * it has to resolve, and to public addresses only: a name that points into
 * a private network gets no request from this machine.
 */
export async function answers(url, { fetchImpl = fetch, lookup = dns.lookup, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  let host;
  let origin;
  // The request goes to the origin and nowhere else. An address can come
  // from a model, and a path or query a model wrote is a way to carry
  // something out of this machine. "Is anything there" needs neither.
  try { ({ hostname: host, origin } = new URL(url)); } catch { return false; }
  if (!/^https:\/\//.test(origin)) return false;
  const work = (async () => {
    const addresses = await lookup(host, { all: true });
    if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) return false;
    const res = await fetchImpl(`${origin}/`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: '*/*', 'user-agent': 'restless-cli' },
    });
    try { await res.body?.cancel?.(); } catch {}
    return true;
  })().catch(() => false);
  let timer;
  const result = await Promise.race([work, new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs + 250); })]);
  clearTimeout(timer);
  return result;
}

// ── Ranking ───────────────────────────────────────────────────────────────

const siteOf = (url) => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
};

/**
 * Raw finds into one row per address, best first.
 *
 *   score   the strongest source's weight
 *           + a little for each other file or platform that names the same address
 *           + a little for an address that looks like an API's (`api.`, `/api`, `/v1`)
 *           - a lot for a preview or staging address
 *           + or - what the request said, once it has been sent (`checks`)
 */
export function rankCandidates(raw, { checks = new Map() } = {}) {
  const byUrl = new Map();
  for (const item of raw) {
    if (!item?.url) continue;
    const key = item.url.toLowerCase();
    const row = byUrl.get(key) || { url: item.url, finds: [] };
    row.finds.push(item);
    byUrl.set(key, row);
  }
  return [...byUrl.values()].map((row) => {
    const bySource = new Map();
    for (const find of row.finds) {
      if (!bySource.has(find.source) || bySource.get(find.source).weight < find.weight) bySource.set(find.source, find);
    }
    const finds = [...bySource.values()].sort((a, b) => b.weight - a.weight);
    const [best, ...others] = finds;
    const agreement = Math.min(16, others.reduce((sum, find) => sum + (find.weight >= 40 ? 8 : 4), 0));
    const envs = finds.map((find) => find.env);
    const env = environmentOf(row.url) === 'preview' || envs.every((e) => e === 'preview') ? 'preview'
      : envs.includes('production') ? 'production' : 'unknown';
    let score = best.weight + agreement;
    try {
      const { hostname, pathname } = new URL(row.url);
      if (/^api[.-]/.test(hostname) || /\/(api|v\d+)(\/|$)/.test(pathname)) score += 3;
    } catch {}
    if (env === 'preview') score -= 40;
    const answered = checks.has(row.url) ? checks.get(row.url) : null;
    if (answered === true) score += 10;
    if (answered === false) score -= 35;
    return { url: row.url, sources: finds.map((find) => find.source), score, env, answered };
  }).sort((a, b) => b.score - a.score || a.url.length - b.url.length);
}

/**
 * The pick, if there is one to be sure of: the best row scored `SURE` or
 * more, it answered, it is not a preview, and no other site (another host,
 * `www.` aside) that might be production sits within `TIE_MARGIN` of it.
 */
export function decide(ranked) {
  const [top] = ranked;
  if (!top) return { pick: null, tie: false };
  const rivals = ranked.filter((row) => row !== top && siteOf(row.url) !== siteOf(top.url)
    && row.env !== 'preview' && row.answered !== false
    && row.score >= RIVAL_FLOOR && top.score - row.score < TIE_MARGIN);
  const sure = top.score >= SURE && top.answered === true && top.env !== 'preview';
  if (sure && !rivals.length) return { pick: top, tie: false };
  return { pick: null, tie: sure && rivals.length > 0 };
}

/** The guesses worth showing someone: not previews, not ones that failed to answer, a few at most. */
export function guessesFrom(ranked, limit = 4) {
  const usable = ranked.filter((row) => row.env !== 'preview' && row.answered !== false && row.score >= 30);
  return usable.slice(0, limit);
}

/** `render.yaml`, `render.yaml and README.md`, `Vercel and 2 other places`. */
export function describeSources(list = []) {
  // A source is often a file name from the repo: one clean line each.
  const sources = list.map((source) => cleanText(source, { max: 80 }));
  if (sources.length <= 1) return sources[0] || 'this repo';
  if (sources.length === 2) return `${sources[0]} and ${sources[1]}`;
  return `${sources[0]} and ${sources.length - 1} other places`;
}

// ── Step 5: the model's finds, checked against the files it cites ─────────


/**
 * Keep a model's candidate only if the file it names is in the repo, is one
 * the model was allowed to read, and has the hostname written in it. That
 * is what makes a model's answer evidence and not recall.
 */
export function verifyHunted(reply, { rootDir }) {
  const parsed = typeof reply === 'string' ? extractJson(reply, { requireKey: 'candidates' }) : reply;
  const list = Array.isArray(parsed?.candidates) ? parsed.candidates.slice(0, 5) : [];
  const root = safeRealpath(rootDir);
  const out = [];
  for (const item of list) {
    let url = publicHttpsUrl(item?.url, { path: 'keep' });
    if (!url || typeof item.file !== 'string' || !root) continue;
    const file = safeRealpath(path.resolve(root, item.file));
    if (!file || !(file === root || file.startsWith(root + path.sep))) continue;
    if (holdsSecrets(path.relative(root, file)) || file.split(path.sep).includes('node_modules')) continue;
    let text = '';
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    const { hostname, pathname } = new URL(url);
    if (!text.toLowerCase().includes(hostname)) continue;
    // The path is kept only as the file has it, after the host. A path the
    // model added is not evidence, and is not recorded, printed or requested.
    if (pathname !== '/' && !text.toLowerCase().includes(url.slice('https://'.length).toLowerCase())) url = `https://${hostname}`;
    const env = item.environment === 'production' ? 'production'
      : item.environment === 'staging' ? 'preview' : environmentOf(url, path.basename(file));
    out.push({ url, source: path.relative(root, file), file, weight: env === 'production' ? 72 : 60, env });
  }
  return out;
}

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

/** What the scan has so far, as the model is told it. Addresses and file names only. */
export function knownForPrompt(ranked) {
  if (!ranked.length) return 'Nothing.';
  return ranked.slice(0, 8).map((row) => {
    const notes = [
      `from ${describeSources(row.sources)}`,
      row.env === 'preview' ? 'looks like staging or a preview' : null,
      row.answered === true ? 'something answers there' : row.answered === false ? 'nothing answered there' : null,
    ].filter(Boolean).join('; ');
    return `- ${row.url} (${notes})`;
  }).join('\n');
}

// ── The ladder ────────────────────────────────────────────────────────────

/**
 * Run the ladder.
 *
 *   stated     an address the caller was given outright (`--base-url`); wins
 *   oas        the parsed spec, for step 1
 *   oasFile    the file it was read from, so git can be asked about it
 *   dirs       where to look, the API's own directory first
 *   hunt       async (knownText) => the model's reply, or null. Called only
 *              when steps 2 to 4 didn't settle it
 *
 * Resolves to:
 *   { url, source, how: 'stated' | 'spec' | 'found', guesses, tie }
 * with `url` null when nothing was sure enough. `guesses` is then what to
 * offer whoever can be asked.
 */
export async function findBaseUrl({
  stated = null, oas = null, oasFile = null, dirs = [], rootDir = null, hunt = null,
  platforms = lookupPlatforms, check = answers, scan = scanRepoForBaseUrls, committed = sourceCommitted, onStep = () => {},
} = {}) {
  if (stated) return { url: stated, source: '--base-url', how: 'stated', guesses: [], tie: false };

  const fromSpec = fromSpecServers(oas);
  if (fromSpec) return { url: fromSpec, source: 'your OpenAPI file', how: 'spec', guesses: [], tie: false };

  const raw = httpTwinsFromSpec(oas, oasFile);
  try { raw.push(...scan({ dirs, rootDir })); } catch {}

  onStep('platform');
  try {
    const { candidates } = await platforms({ dirs, rootDir });
    const told = [];
    for (const item of candidates) {
      const url = publicHttpsUrl(item.url, { path: 'none' });
      if (url) told.push({ url, source: item.source, platform: true, weight: item.weight, env: environmentOf(url, item.hint || '') });
    }
    // The platform's own answer replaces our guess at its default domain
    // (`<name>.vercel.app` from a project name): that guess is only ever
    // right when the name was free.
    const platformOf = (url) => new URL(url).hostname.split('.').slice(-2).join('.');
    const answered = new Set(told.map((item) => platformOf(item.url)));
    for (let i = raw.length - 1; i >= 0; i--) {
      if (raw[i].derived && answered.has(platformOf(raw[i].url))) raw.splice(i, 1);
    }
    raw.push(...told);
  } catch {}

  const checks = new Map();
  // Asked of git once per file, and per address: any one committed source is enough.
  const repoRoot = rootDir || dirs[dirs.length - 1] || null;
  const askedOf = new Map();
  const isCommitted = (item) => {
    const key = item.platform ? 'platform' : item.file || '';
    if (!askedOf.has(key)) { let ok = false; try { ok = committed(item, { rootDir: repoRoot }) === true; } catch {} askedOf.set(key, ok); }
    return askedOf.get(key);
  };
  const mayCheck = (url) => raw.some((item) => item.url.toLowerCase() === url.toLowerCase() && isCommitted(item));
  const settle = async () => {
    let ranked = rankCandidates(raw, { checks });
    const unchecked = ranked.filter((row) => row.env !== 'preview' && !checks.has(row.url) && mayCheck(row.url)).slice(0, CHECK_TOP);
    if (unchecked.length) {
      onStep('check');
      await Promise.all(unchecked.map(async (row) => {
        let ok = false;
        try { ok = await check(row.url); } catch {}
        checks.set(row.url, ok === true);
      }));
      ranked = rankCandidates(raw, { checks });
    }
    return ranked;
  };

  let ranked = await settle();
  let verdict = decide(ranked);

  if (!verdict.pick && hunt) {
    onStep('hunt');
    let found = [];
    try { found = verifyHunted(await hunt(knownForPrompt(ranked)), { rootDir: rootDir || dirs[dirs.length - 1] }); } catch {}
    if (found.length) {
      raw.push(...found);
      ranked = await settle();
      verdict = decide(ranked);
    }
  }

  if (verdict.pick) {
    return { url: verdict.pick.url, source: describeSources(verdict.pick.sources), how: 'found', guesses: [], tie: false };
  }
  return { url: null, source: null, how: 'found', guesses: guessesFrom(ranked), tie: verdict.tie };
}

// ── The doubled mount ─────────────────────────────────────────────────────
//
// A base URL that ends in the mount every endpoint already starts with
// (`https://test.com/api` with paths `/api/users`, `/api/orders`) would send
// requests to `/api/api/users`. The server takes that overlap off a spec
// uploaded during setup. This is the same rule, applied first, so the file
// on disk and the dashboard say the same thing. It is a copy of the app's
// `removePathOverlap`, pinned to the app's own test vectors in
// `tests/fixtures/path-overlap.vectors.json`: change both or neither.

const decoded = (segment) => {
  try { return decodeURIComponent(segment); } catch { return segment; }
};
const segmentsOf = (p) => String(p).split('/').filter(Boolean).map(decoded);
const asPath = (parts) => (parts.length ? `/${parts.join('/')}` : '');

/** The spec's endpoint paths that are called on the root server. A path with its own `servers` is not. */
export function endpointPaths(oas) {
  const paths = oas && typeof oas === 'object' ? oas.paths : null;
  if (!paths || typeof paths !== 'object') return [];
  return Object.entries(paths)
    .filter(([key, item]) => key.startsWith('/') && !(item && typeof item === 'object' && 'servers' in item))
    .map(([key]) => key);
}

/**
 * Take off the end of the base URL's path the longest run of whole segments
 * that EVERY one of `paths` starts with. Segments compare decoded and
 * exactly (case matters); if only some paths share the run, nothing changes.
 *
 * Returns `{ url, removed }`: the address with a lowercase host, no default
 * port and no trailing slash, and what came off (`'/api'`, or `''`). Null
 * when `baseUrl` is not a web address.
 */
export function removePathOverlap(baseUrl, paths = []) {
  const text = String(baseUrl ?? '').trim();
  if (!text) return null;
  let url;
  try {
    // Only "scheme://" counts as a scheme: "api.example.com:8443" is a host and a port.
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;

  let shared = null;
  for (const p of paths) {
    const parts = segmentsOf(p);
    if (!shared) { shared = parts; continue; }
    let same = 0;
    while (same < shared.length && same < parts.length && shared[same] === parts[same]) same++;
    shared = shared.slice(0, same);
  }
  shared = shared || [];

  const raw = url.pathname.split('/').filter(Boolean);
  const base = raw.map(decoded);
  let overlap = Math.min(base.length, shared.length);
  while (overlap > 0 && !shared.slice(0, overlap).every((part, i) => part === base[base.length - overlap + i])) overlap--;

  const cut = raw.length - overlap;
  return { url: `${url.origin}${asPath(raw.slice(0, cut))}`, removed: asPath(raw.slice(cut)) };
}

/**
 * `removePathOverlap` for an address about to be recorded. `url` comes back
 * exactly as given unless something was dropped, and then it is the text as
 * written with the mount cut off the end, which is how the server cuts it:
 * the host keeps its spelling. An address typed without a scheme gets one.
 */
export function dropDoubledMount(baseUrl, paths = []) {
  const res = baseUrl ? removePathOverlap(baseUrl, paths) : null;
  if (!res?.removed) return { url: baseUrl, removed: '' };
  const written = String(baseUrl).trim().replace(/\/+$/, '');
  const asWritten = /^https?:\/\//i.test(written) && written.endsWith(res.removed);
  return { url: asWritten ? written.slice(0, -res.removed.length).replace(/\/+$/, '') : res.url, removed: res.removed };
}

/** `(from render.yaml)`, or with the dropped mount: `(from render.yaml; dropped /api, your endpoints already start with it)`. */
export function sourceNote(source, removed = '') {
  const from = source ? `from ${source}` : '';
  const dropped = removed ? `dropped ${removed}, your endpoints already start with it` : '';
  return [from, dropped].filter(Boolean).join('; ');
}

// ── Saying it ─────────────────────────────────────────────────────────────

/** Where to look, as an agent is told. The same list in the playbook and after a run that found nothing. */
export const WHERE_TO_LOOK = 'deploy config (vercel.json, render.yaml, fly.toml, netlify.toml, railway.json, wrangler.toml, serverless.yml, Terraform, Kubernetes ingress, GitHub Actions deploy steps), the README and docs, client code and tests that call the API, CORS and OAuth callback settings, env templates such as .env.example (never .env itself), and the hosting platform through a CLI that is already signed in (read-only: never log in, link a project or change anything)';

/**
 * How a base URL is set once setup is over. The command, and nothing else:
 * there is no field for it in the dashboard, so no line may send people there.
 */
export const SET_BASE_URL_LATER = `npx ${CLI_NAME} update --base-url <url>`;

/**
 * What a coding agent is told when a run recorded no base URL: look, then
 * ask, then pass the answer in with `passWith`.
 */
export function agentAskLines(result, { passWith }) {
  const lines = ['If you are a coding agent: this API has no production base URL on record yet. Find it before you finish.'];
  if (result?.guesses?.length) {
    lines.push(result.tie ? 'These all look possible, and we could not tell which one is production:' : 'Our best guesses, none sure enough to record:');
    for (const guess of result.guesses) lines.push(`  ${guess.url} (from ${describeSources(guess.sources)})`);
  }
  lines.push(
    `Look for it yourself first: ${WHERE_TO_LOOK}.`,
    'If you are still not sure, ask your user in chat: "What is the public production URL of this API?" Do not guess, and never use localhost or a staging address.',
    `Then run: ${passWith}`,
    `If your user says there is no public URL yet, leave it. When there is one, this sets it: ${SET_BASE_URL_LATER}`,
  );
  return lines;
}
