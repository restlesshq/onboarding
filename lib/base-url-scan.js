import fs from 'fs';
import path from 'path';
import { hasControl, needsCleaning } from './clean-text.js';

/**
 * Where a repo says its API lives in production, read off its own files.
 *
 * This returns every candidate it finds, each with where it came from and
 * how much that source is worth, and `lib/base-url-ladder.js` weighs them
 * against each other and against what the hosting platform says.
 *
 * It only reads, and only what is committed or meant to be: deploy config,
 * env TEMPLATES and `.env.production` (never `.env` or `.env.local`), docs,
 * and source. From an env file it takes URL-shaped values of a short list of
 * key names and nothing else. Nothing here is sent anywhere.
 */

// ── What counts as a public address ───────────────────────────────────────

/** Hosts that turn up in repos and are never the repo's own API. */
const NOT_THEIRS = [
  'example.com', 'example.org', 'example.net', 'acme.com', 'domain.com', 'yourdomain.com', 'your-domain.com',
  'mydomain.com', 'mysite.com', 'yoursite.com', 'your-app.com', 'myapp.com', 'test.com', 'foo.com', 'bar.com',
  'github.com', 'githubusercontent.com', 'github.io', 'gitlab.com', 'bitbucket.org',
  'npmjs.com', 'npmjs.org', 'unpkg.com', 'jsdelivr.net', 'cdnjs.cloudflare.com', 'pypi.org', 'rubygems.org',
  'shields.io', 'codecov.io', 'travis-ci.org', 'travis-ci.com', 'circleci.com', 'badge.fury.io',
  'openapis.org', 'json-schema.org', 'swagger.io', 'w3.org', 'schema.org', 'mozilla.org', 'apache.org',
  'opensource.org', 'choosealicense.com', 'nodejs.org', 'npmtrends.com', 'readthedocs.io', 'wikipedia.org',
  'google.com', 'googleapis.com', 'gstatic.com', 'googleusercontent.com', 'youtube.com', 'facebook.com',
  'twitter.com', 'x.com', 'linkedin.com', 'discord.com', 'discord.gg', 'slack.com', 'medium.com',
  'openai.com', 'anthropic.com', 'stripe.com', 'twilio.com', 'sendgrid.com', 'sendgrid.net', 'mailgun.net',
  'sentry.io', 'auth0.com', 'okta.com', 'clerk.com', 'clerk.dev', 'supabase.co', 'supabase.com',
  'firebaseio.com', 'cloudflare.com', 'datadoghq.com', 'segment.com', 'segment.io', 'posthog.com', 'intercom.io',
  'vercel.com', 'render.com', 'fly.io', 'netlify.com', 'heroku.com', 'railway.app', 'railway.com',
  'docker.com', 'docker.io', 'amazon.com', 'microsoft.com', 'apple.com', 'calendly.com',
];
/** A platform's own hosts are fine when they are the project's default domain, so these are exceptions to the list above. */
const PLATFORM_DEFAULT_RE = /\.(vercel\.app|onrender\.com|fly\.dev|netlify\.app|up\.railway\.app|herokuapp\.com|workers\.dev|pages\.dev|web\.app|firebaseapp\.com|azurewebsites\.net|run\.app|amplifyapp\.com|execute-api\.[a-z0-9-]+\.amazonaws\.com|elasticbeanstalk\.com|ondigitalocean\.app|deno\.dev|koyeb\.app)$/;
/** Tunnels to someone's laptop: public, and never production. */
const TUNNEL_RE = /\.(ngrok\.io|ngrok-free\.app|ngrok\.app|loca\.lt|trycloudflare\.com|localhost\.run|serveo\.net)$/;
const RESERVED_TLD_RE = /\.(local|internal|localhost|test|example|invalid|lan|home|corp|intranet)$/;
const PLACEHOLDER_RE = /(^|[.-])(your|my|some|placeholder|changeme|change-me|xxx+|todo|sample|dummy|fake)([.-]|$)|<|>|\{|\}|\$|\*/;

/** True for a host that is the platform's default name for a project, not a domain someone bought. */
export function isPlatformDefaultHost(hostname) {
  return PLATFORM_DEFAULT_RE.test(String(hostname || '').toLowerCase());
}

/**
 * A URL (or bare hostname) as a public https base URL, or null.
 *
 * Refused: anything that isn't https, localhost and private or reserved
 * names, IP literals, tunnels, placeholders, hosts that belong to someone
 * else's product, and URLs with a username or password in them.
 *
 *   path: 'keep'    the path as written (an env value such as https://x.com/api)
 *         'prefix'  only a leading /api or /vN mount (a URL lifted from an example call)
 *         'none'    the origin alone
 *
 * `stated`: the person gave this address themselves, so the list of other
 * products' hosts doesn't apply. Someone at Stripe has an API on stripe.com.
 */
export function publicHttpsUrl(raw, { path: keep = 'keep', stated = false } = {}) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim().replace(/^["'`(<]+/, '').replace(/[)>,.;'"`\]]+$/, '');
  if (!text || /\s/.test(text)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    // A bare hostname, the way a deploy config names a domain.
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(\/\S*)?$/i.test(text)) return null;
    text = `https://${text}`;
  }
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return null;
  if (RESERVED_TLD_RE.test(host) || TUNNEL_RE.test(host) || PLACEHOLDER_RE.test(host)) return null;
  if (!/\.[a-z]{2,}$/.test(host)) return null;
  if (!stated && !isPlatformDefaultHost(host) && NOT_THEIRS.some((d) => host === d || host.endsWith(`.${d}`))) return null;

  let pathname = '';
  if (keep === 'keep') pathname = decodeSafe(url.pathname).replace(/\/+$/, '');
  else if (keep === 'prefix') pathname = (url.pathname.match(/^\/(api|v\d+)(\/(api|v\d+))?(?=\/|$)/) || [''])[0];
  if (PLACEHOLDER_RE.test(pathname) || pathname.includes(':')) pathname = '';
  return `https://${host}${pathname}`;
}

// `%0A` and `%1B` decode to a newline and an escape: a path that would hold
// one stays encoded.
function decodeSafe(value) {
  try {
    const decoded = decodeURI(value);
    return /\s/.test(decoded) || needsCleaning(decoded, { max: Infinity }) ? value : decoded;
  } catch { return value; }
}

const PREVIEW_WORDS = '(staging|stage|stg|preview|previews|dev|develop|development|test|testing|qa|sandbox|uat|demo|canary|beta|nightly|pr-?\\d+|review)';
const PREVIEW_HOST_RE = new RegExp(`(^|[.-])${PREVIEW_WORDS}([.-]|$)|-git-`, 'i');
const PREVIEW_HINT_RE = new RegExp(`(^|[^a-z])${PREVIEW_WORDS}([^a-z]|$)`, 'i');
const PROD_HINT_RE = /(^|[^a-z])(prod|production|live|main)([^a-z]|$)/i;

/**
 * 'production', 'preview' or 'unknown' for an address. The host decides
 * first (`staging.acme.com`, a Vercel branch URL); `hint` is whatever named
 * the place it was found (a file name, an environment name).
 */
export function environmentOf(url, hint = '') {
  let host = '';
  try { host = new URL(url).hostname; } catch {}
  // The registered name is not a hint: `dev.to` and `test.io` are whole domains.
  const labels = host.split('.').slice(0, -2).join('.');
  if (PREVIEW_HOST_RE.test(labels)) return 'preview';
  if (PREVIEW_HINT_RE.test(hint)) return 'preview';
  if (PROD_HINT_RE.test(hint)) return 'production';
  return 'unknown';
}

// ── Reading files ─────────────────────────────────────────────────────────

const MAX_BYTES = 512 * 1024;

/**
 * A file's text, or null. `once` is the set of files already read in this
 * scan: the same file reached twice (`README.md` and `readme.md` on a disk
 * that ignores case, a directory listed twice) is one piece of evidence.
 */
function read(file, once = null) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    if (once) {
      const id = `${stat.dev}:${stat.ino}`;
      if (once.has(id)) return null;
      once.add(id);
    }
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isSymbolicLink() && !hasControl(e.name)); } catch { return []; }
}

/** Files under `dir`, a few levels down, that `want(name)` accepts. Bounded: this is a look, not a crawl. */
function filesUnder(dir, want, { depth = 3, limit = 60, skip = SKIP_DIRS } = {}) {
  const out = [];
  const walk = (current, level) => {
    if (out.length >= limit || level > depth) return;
    for (const entry of listDir(current)) {
      if (out.length >= limit) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(full, level + 1);
      } else if (entry.isFile() && want(entry.name)) out.push(full);
    }
  };
  walk(dir, 0);
  return out;
}

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.restless', 'dist', 'build', 'out', 'vendor', '.next', '.nuxt', '.svelte-kit', '.turbo',
  'coverage', '__snapshots__', '__pycache__', '.venv', 'venv', 'env', 'target', 'tmp', '.cache', '.idea', '.vscode',
  'bower_components', 'Pods', '.terraform', '.vercel', '.netlify',
]);

// ── Deploy config: each parser returns [{ url, weight, env?, hint? }] ─────

/** vercel.json: an `alias` is the domain the production deployment answers on. */
export function parseVercelJson(text) {
  try {
    const cfg = JSON.parse(text);
    const aliases = Array.isArray(cfg.alias) ? cfg.alias : cfg.alias ? [cfg.alias] : [];
    return aliases.map((alias) => ({ url: alias, weight: 90, path: 'none' }));
  } catch {
    return [];
  }
}

/** vercel.ts / vercel.js: the same `alias`, read without running the file. */
export function parseVercelTs(text) {
  const block = String(text).match(/\balias\s*:\s*(\[[^\]]*\]|["'`][^"'`]+["'`])/);
  if (!block) return [];
  return [...block[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => ({ url: m[1], weight: 85, path: 'none' }));
}

/**
 * `.vercel/project.json` names the project, whose default domain is
 * `<name>.vercel.app` only when that name was free: a project called `app`
 * lives at `app-one-rho-12.vercel.app`, and `app.vercel.app` is a stranger's
 * site that answers. So on its own this is worth too little to be offered
 * even as a guess; it only adds to a file that writes the same address out.
 */
export function parseVercelProject(text) {
  try {
    const name = JSON.parse(text).projectName;
    return typeof name === 'string' && /^[a-z0-9-]+$/i.test(name) ? [{ url: `${name}.vercel.app`, weight: 15, path: 'none', derived: true }] : [];
  } catch {
    return [];
  }
}

/**
 * render.yaml: every web service's custom `domains`, and its default
 * `<name>.onrender.com`. The default is a guess: Render adds a suffix when
 * the name is taken, so it ranks low and has to answer before it is believed.
 */
export function parseRenderYaml(text) {
  const out = [];
  const lines = String(text).split('\n');
  let service = null;
  let itemIndent = -1;
  let inDomains = -1;
  const flush = () => {
    if (!service || (service.type && service.type !== 'web')) return;
    for (const domain of service.domains) out.push({ url: domain, weight: 90, path: 'none' });
    if (service.name && /^[a-z0-9-]+$/i.test(service.name)) out.push({ url: `${service.name}.onrender.com`, weight: 45, path: 'none', derived: true });
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    const item = line.match(/^(\s*)-\s+(\w+):\s*(.*)$/);
    if (item && (itemIndent === -1 || item[1].length === itemIndent) && inDomains === -1) {
      flush();
      itemIndent = item[1].length;
      service = { name: null, type: null, domains: [] };
    }
    if (!service) continue;
    if (inDomains !== -1) {
      const entry = line.match(/^\s*-\s*["']?([^"'\s]+)["']?\s*$/);
      if (entry && indent >= inDomains) { service.domains.push(entry[1]); continue; }
      inDomains = -1;
      if (item && item[1].length === itemIndent) { flush(); service = { name: null, type: null, domains: [] }; }
    }
    const pair = line.match(/^\s*(?:-\s+)?(\w+):\s*["']?([^"']*?)["']?\s*$/);
    if (!pair) continue;
    if (pair[1] === 'name' && indent <= itemIndent + 2) service.name = pair[2];
    else if (pair[1] === 'type' && indent <= itemIndent + 2) service.type = pair[2];
    else if (pair[1] === 'domains' && !pair[2]) inDomains = indent;
    else if (pair[1] === 'domains' && pair[2].startsWith('[')) {
      for (const m of pair[2].matchAll(/["']?([a-z0-9.-]+\.[a-z]{2,})["']?/gi)) service.domains.push(m[1]);
    }
  }
  flush();
  return out;
}

/** fly.toml: app names are unique across Fly, so `<app>.fly.dev` is this app and no other. */
export function parseFlyToml(text) {
  const m = String(text).match(/^\s*app\s*=\s*["']([\w-]+)["']/m);
  return m ? [{ url: `${m[1]}.fly.dev`, weight: 70, path: 'none' }] : [];
}

/** wrangler.toml / wrangler.json(c): a route pattern names the host a Worker answers on. */
export function parseWrangler(text) {
  const out = [];
  const patterns = [
    ...String(text).matchAll(/\b(?:route|pattern)\b["']?\s*[:=]\s*["']([^"']+)["']/g),
    // A plain list of patterns. A list of `{ pattern, zone_name }` tables is the line above.
    ...[...String(text).matchAll(/\broutes\b["']?\s*[:=]\s*\[([^\]]*)\]/g)]
      .filter((m) => !/\bpattern\b/.test(m[1]))
      .flatMap((m) => [...m[1].matchAll(/["']([^"'{}]+)["']/g)]),
  ];
  for (const m of patterns) {
    const pattern = m[1].replace(/^\*\.?/, '').replace(/\/?\*.*$/, '');
    if (pattern) out.push({ url: pattern, weight: 88, path: 'keep' });
  }
  return out;
}

/** serverless.yml with a custom domain: `domainName: api.acme.com`. */
export function parseServerless(text) {
  return [...String(text).matchAll(/\bdomainName:\s*["']?([\w.-]+\.[a-z]{2,})["']?/gi)]
    .map((m) => ({ url: m[1], weight: 90, path: 'none' }));
}

/** Traefik labels in a compose file: ``Host(`api.acme.com`)``. */
export function parseCompose(text) {
  return [...String(text).matchAll(/Host\(\s*[`"']([\w.-]+\.[a-z]{2,})[`"']\s*\)/gi)]
    .map((m) => ({ url: m[1], weight: 85, path: 'none' }));
}

/** A Kubernetes Ingress, or a Helm values file's ingress block: `host: api.acme.com`. */
export function parseIngress(text) {
  if (!/\bingress\b/i.test(text)) return [];
  return [...String(text).matchAll(/^\s*-?\s*host:\s*["']?([\w.-]+\.[a-z]{2,})["']?\s*$/gim)]
    .map((m) => ({ url: m[1], weight: 82, path: 'none' }));
}

/** A `CNAME` file is GitHub Pages: a real domain, though more often a site than an API. */
export function parseCname(text) {
  const line = String(text).trim().split('\n')[0]?.trim();
  return line ? [{ url: line, weight: 45, path: 'none' }] : [];
}

/** Terraform and tfvars: attributes that are named for a domain and hold one. */
export function parseTerraform(text) {
  return [...String(text).matchAll(/^\s*(\w*(?:domain|hostname|fqdn)\w*)\s*=\s*"([a-z0-9][a-z0-9.-]*\.[a-z]{2,})"/gim)]
    .filter((m) => !/zone|cert|email|registr/i.test(m[1]))
    .map((m) => ({ url: m[2], weight: 62, path: 'none', hint: m[1] }));
}

/** A Pulumi stack file's config: values named for a domain or URL. */
export function parsePulumiStack(text) {
  return [...String(text).matchAll(/^\s*[\w.-]+:(\w*(?:domain|host|url)\w*):\s*["']?(\S+?)["']?\s*$/gim)]
    .map((m) => ({ url: m[2], weight: 62, path: 'keep' }));
}

/**
 * GitHub Actions: an `environment` with a `url`, which is what a deploy job
 * declares as the address it deploys to.
 */
export function parseWorkflow(text) {
  const out = [];
  const lines = String(text).split('\n');
  lines.forEach((line, i) => {
    const m = line.match(/^\s*url:\s*["']?(https:\/\/[^\s"'#]+)["']?\s*$/);
    if (!m || m[1].includes('${{')) return;
    const context = lines.slice(Math.max(0, i - 4), i + 1).join('\n');
    if (!/environment/i.test(context)) return;
    const name = (context.match(/name:\s*["']?([\w -]+)["']?/) || [])[1] || '';
    out.push({ url: m[1], weight: 78, path: 'keep', hint: name });
  });
  return out;
}

/** Heroku's app.json: `website`, which is whatever the author called the project's site. */
export function parseAppJson(text) {
  try {
    const { website } = JSON.parse(text);
    return website ? [{ url: website, weight: 30, path: 'none' }] : [];
  } catch {
    return [];
  }
}

/** package.json `homepage`: often docs or marketing, so it ranks last. */
export function parsePackageJson(text) {
  try {
    const { homepage } = JSON.parse(text);
    return homepage ? [{ url: homepage, weight: 25, path: 'none' }] : [];
  } catch {
    return [];
  }
}

// ── Env files ─────────────────────────────────────────────────────────────

/** Public-variable prefixes, which say nothing about what the variable holds. */
const ENV_PREFIX_RE = /^(NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|GATSBY_|PUBLIC_)/;
/** Names that hold the project's own API address, and nothing a vendor would name. */
const ENV_API_KEYS = new Set(['API_URL', 'API_BASE_URL', 'API_BASE', 'API_HOST', 'API_ENDPOINT', 'API_ORIGIN', 'API_DOMAIN', 'BASE_API_URL', 'API_ROOT', 'API_SERVER', 'API_URI']);
const ENV_SERVER_KEYS = new Set(['BASE_URL', 'SERVER_URL', 'BACKEND_URL', 'SERVICE_URL', 'HOST_URL', 'SERVER_HOST', 'BACKEND_HOST']);
const ENV_SITE_KEYS = new Set(['APP_URL', 'PUBLIC_URL', 'SITE_URL', 'APP_BASE_URL', 'APP_DOMAIN', 'APP_HOST', 'WEB_URL', 'FRONTEND_URL', 'CLIENT_URL', 'DOMAIN', 'URL', 'HOST', 'ORIGIN']);

/**
 * An env file, for the address only. A line is looked at when its key is one
 * of a short list of names for "where this app lives", and its value is kept
 * only if it is a public https URL. Every other line, which is where the
 * secrets are, is never read past its key.
 *
 * `committed` is true for `.env.production`, which holds the real value;
 * a template (`.env.example`) more often holds an illustration.
 */
export function parseEnvFile(text, { committed = false } = {}) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1].replace(ENV_PREFIX_RE, '');
    const tier = ENV_API_KEYS.has(key) ? 'api' : ENV_SERVER_KEYS.has(key) ? 'server' : ENV_SITE_KEYS.has(key) ? 'site' : null;
    if (!tier) continue;
    const value = m[2].trim().replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '');
    if (!value) continue;
    const weight = { api: committed ? 75 : 62, server: committed ? 55 : 48, site: committed ? 28 : 22 }[tier];
    out.push({ url: value, weight, path: 'keep', hint: m[1] });
  }
  return out;
}

// ── Docs ──────────────────────────────────────────────────────────────────

const URL_IN_TEXT_RE = /https:\/\/[^\s"'`)<>\]\\]+/g;
const isApiish = (url) => {
  try {
    const { hostname, pathname } = new URL(url);
    return /^api[.-]/.test(hostname) || /\/(api|v\d+)(\/|$)/.test(pathname);
  } catch { return false; }
};

/**
 * A README or doc page. A URL inside a `curl` example is someone showing how
 * to call the API; an API-looking URL in prose is a weaker version of the
 * same. An install one-liner (`curl ... | sh`) is neither.
 */
export function parseDoc(text, { curlWeight = 55, proseWeight = 38 } = {}) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const urls = line.match(URL_IN_TEXT_RE);
    if (!urls) continue;
    const isCurl = /\b(curl|http(ie)?|wget)\b/i.test(line) && !/\|\s*(ba|z)?sh\b|install|\.sh\b|\.(tar|zip|tgz|gz|deb|rpm|pkg|dmg)\b|-[a-zA-Z]*O\b/.test(line);
    for (const url of urls) {
      if (/\.(png|jpe?g|gif|svg|ico|css|js|md|html?|pdf|zip|sh)(\?|$)/i.test(url)) continue;
      if (isCurl) out.push({ url, weight: curlWeight, path: 'prefix' });
      else if (isApiish(url)) out.push({ url, weight: proseWeight, path: 'prefix' });
    }
  }
  return out;
}

/** robots.txt / sitemap.xml: where the site is, which is a hint about the domain and not about the API. */
export function parseSiteMap(text) {
  const out = [];
  for (const m of String(text).matchAll(/(?:^\s*Sitemap:\s*|<loc>\s*)(https:\/\/[^\s<]+)/gim)) {
    out.push({ url: m[1], weight: 18, path: 'none' });
    if (out.length >= 3) break;
  }
  return out;
}

// ── Source ────────────────────────────────────────────────────────────────

const SOURCE_EXT_RE = /\.(js|jsx|ts|tsx|mjs|cjs|py|rb|go|java|kt|php|cs|rs|swift|ex|exs)$/;
const BASE_URL_NAME = '(?:api_?base_?url|api_?url|api_?base|api_?host|api_?root|api_?endpoint|base_?url|base_?uri|server_?url|backend_?url|default_?(?:base_?)?url|production_?url|prod_?url)';
/** `baseURL: 'https://api.acme.com'`, `BASE_URL = "..."`, `process.env.API_URL || '...'`: a client or a test saying where the API is. */
const BASE_URL_IN_CODE_RE = new RegExp(`\\b${BASE_URL_NAME}\\b["']?\\s*(?::[^=\\n]{0,30})?[:=]\\s*(?:[\\w.()\\[\\]"']{0,60}\\s*(?:\\|\\||\\?\\?|or)\\s*)?["'\`](https://[^"'\`\\s$]+)["'\`]`, 'gi');
/** An OAuth callback is served by the API's own host. */
const CALLBACK_IN_CODE_RE = /\b(?:callback|redirect)_?ur[il]\b["']?\s*[:=]\s*["'`](https:\/\/[^"'`\s$]+)["'`]/gi;
/** A CORS allow-list names the sites allowed to call the API: usually the web app, so it says which domain is theirs and little more. */
const CORS_IN_CODE_RE = /\b(?:allowed_?origins?|cors_?origins?|origins?)\b["']?\s*[:=]\s*\[?\s*["'`](https:\/\/[^"'`\s$]+)["'`]/gi;

export function parseSource(text) {
  const out = [];
  for (const m of String(text).matchAll(BASE_URL_IN_CODE_RE)) out.push({ url: m[1], weight: 55, path: 'keep' });
  for (const m of String(text).matchAll(CALLBACK_IN_CODE_RE)) out.push({ url: m[1], weight: 48, path: 'none' });
  for (const m of String(text).matchAll(CORS_IN_CODE_RE)) out.push({ url: m[1], weight: 15, path: 'none' });
  return out;
}

// ── The scan ──────────────────────────────────────────────────────────────

/** Fixed file names, looked for in each of `dirs`. */
const NAMED_FILES = [
  ['vercel.json', parseVercelJson],
  ['vercel.ts', parseVercelTs],
  ['vercel.js', parseVercelTs],
  ['.vercel/project.json', parseVercelProject],
  ['render.yaml', parseRenderYaml],
  ['render.yml', parseRenderYaml],
  ['fly.toml', parseFlyToml],
  ['wrangler.toml', parseWrangler],
  ['wrangler.json', parseWrangler],
  ['wrangler.jsonc', parseWrangler],
  ['serverless.yml', parseServerless],
  ['serverless.yaml', parseServerless],
  ['docker-compose.yml', parseCompose],
  ['docker-compose.yaml', parseCompose],
  ['docker-compose.prod.yml', parseCompose],
  ['compose.yml', parseCompose],
  ['compose.yaml', parseCompose],
  ['CNAME', parseCname],
  ['public/CNAME', parseCname],
  ['app.json', parseAppJson],
  ['package.json', parsePackageJson],
  ['.env.production', (text) => parseEnvFile(text, { committed: true })],
  ['.env.prod', (text) => parseEnvFile(text, { committed: true })],
  ['.env.example', parseEnvFile],
  ['.env.sample', parseEnvFile],
  ['.env.template', parseEnvFile],
  ['.env.dist', parseEnvFile],
  ['.env.defaults', parseEnvFile],
  ['.env.production.example', parseEnvFile],
  ['README.md', parseDoc],
  ['readme.md', parseDoc],
  ['README.mdx', parseDoc],
  ['README.rst', parseDoc],
  ['README', parseDoc],
  ['robots.txt', parseSiteMap],
  ['public/robots.txt', parseSiteMap],
  ['sitemap.xml', parseSiteMap],
  ['public/sitemap.xml', parseSiteMap],
];

const INFRA_DIRS = ['k8s', 'kubernetes', 'deploy', 'deployment', 'deployments', 'manifests', 'helm', 'charts', 'chart', 'infra', 'infrastructure', 'terraform', 'iac', 'ops', 'pulumi'];

/**
 * Every candidate the repo's own files offer.
 *
 * `dirs` are searched in order, the API's own directory first, so in a
 * monorepo a package's own `fly.toml` is found before the umbrella repo's
 * README; a candidate from the first directory gets a small edge for it.
 * `rootDir` is the repo root, where `.github/` and the infra folders live.
 *
 * Returns `[{ url, source, file, weight, env, derived? }]`, unranked and with
 * repeats: the same address from two files is two pieces of evidence. `file`
 * is the absolute path `source` names, for the ladder to ask git about.
 */
export function scanRepoForBaseUrls({ dirs = [], rootDir = null } = {}) {
  const found = [];
  const add = (items, file, base, edge = 0) => {
    const source = path.relative(base, file) || path.basename(file);
    for (const item of items || []) {
      const url = publicHttpsUrl(item.url, { path: item.path || 'keep' });
      if (!url) continue;
      // A config file's name says which environment it is for (`.env.staging`,
      // `Pulumi.dev.yaml`). A source file's name doesn't: `route.test.ts` is a test.
      const named = SOURCE_EXT_RE.test(file) ? '' : path.basename(file);
      found.push({
        url, source, file, weight: item.weight + edge, env: environmentOf(url, `${item.hint || ''} ${named}`),
        // Worked out from a name, not read: see `parseRenderYaml`.
        ...(item.derived && { derived: true }),
      });
    }
  };

  const seen = new Set();
  const roots = dirs.filter((dir) => dir && !seen.has(dir) && seen.add(dir));
  const base = rootDir || roots[roots.length - 1] || process.cwd();
  const once = new Set();
  const readOnce = (file) => read(file, once);
  roots.forEach((dir, index) => {
    const edge = index === 0 && roots.length > 1 ? 3 : 0;
    for (const [name, parse] of NAMED_FILES) {
      const file = path.join(dir, name);
      const text = readOnce(file);
      if (text) add(safely(parse, text), file, base, edge);
    }
    for (const entry of listDir(dir)) {
      if (!entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      if (/\.tf$|\.tfvars$/.test(entry.name)) add(safely(parseTerraform, readOnce(file)), file, base, edge);
      else if (/^Pulumi\..+\.ya?ml$/.test(entry.name)) add(safely(parsePulumiStack, readOnce(file)), file, base, edge);
      else if (/^ingress.*\.ya?ml$/i.test(entry.name)) add(safely(parseIngress, readOnce(file)), file, base, edge);
    }
    for (const file of filesUnder(path.join(dir, 'docs'), (name) => /\.(md|mdx|rst)$/i.test(name), { depth: 2, limit: 30 })) {
      add(safely((text) => parseDoc(text, { curlWeight: 45, proseWeight: 0 }).filter((c) => c.weight), readOnce(file)), file, base, edge);
    }
    for (const file of filesUnder(dir, (name) => SOURCE_EXT_RE.test(name), { depth: 6, limit: 500 })) {
      const text = readOnce(file);
      if (text && text.includes('https://')) add(safely(parseSource, text), file, base, edge);
    }
  });

  if (base) {
    for (const file of filesUnder(path.join(base, '.github', 'workflows'), (name) => /\.ya?ml$/.test(name), { depth: 0, limit: 40, skip: new Set() })) {
      add(safely(parseWorkflow, readOnce(file)), file, base);
    }
    for (const name of INFRA_DIRS) {
      const dir = path.join(base, name);
      for (const file of filesUnder(dir, (n) => /\.(ya?ml|tf|tfvars)$/.test(n), { depth: 3, limit: 60 })) {
        const text = readOnce(file);
        if (!text) continue;
        if (/\.tf(vars)?$/.test(file)) add(safely(parseTerraform, text), file, base);
        else if (/^Pulumi\./.test(path.basename(file))) add(safely(parsePulumiStack, text), file, base);
        else add(safely(parseIngress, text), file, base);
      }
    }
  }
  return found;
}

function safely(parse, text) {
  if (!text) return [];
  try { return parse(text) || []; } catch { return []; }
}
