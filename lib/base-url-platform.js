import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { spawnSpec } from './portable-exec.js';
import { GIT_SAFE } from './git-safe.js';

/**
 * Where the hosting platform says this project lives.
 *
 * Asked through the platform's own CLI, and only when that CLI is already
 * installed, already signed in, and already knows which project this
 * directory is. Every command here only reads. None signs in, links a
 * project, installs anything or answers a prompt on the person's behalf: a
 * command that would need any of that fails, and a failed lookup is skipped
 * without a word.
 *
 * Each command gets no stdin, a few seconds, and an environment that tells
 * the CLI nobody is there. What a CLI prints is parsed for hostnames and
 * dropped; none of it is logged or sent anywhere.
 */

const COMMAND_TIMEOUT_MS = 4000;
const BUDGET_MS = 9000;

/** Run one CLI command. Resolves, never rejects: `{ ok, stdout }`. */
function defaultRun(command, args, { cwd, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let spec;
    try { spec = spawnSpec(command, args); } catch { return resolve({ ok: false, stdout: '' }); }
    try {
      const child = execFile(spec.file, spec.args, {
        ...spec.options,
        cwd,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          // Nobody is here to answer: each of these is a CLI's own switch for that.
          CI: '1',
          NO_COLOR: '1',
          GH_PROMPT_DISABLED: '1',
          GH_NO_UPDATE_NOTIFIER: '1',
          RAILWAY_NO_AUTO_UPDATE: '1',
          FLY_NO_UPDATE_CHECK: '1',
          HEROKU_SKIP_NEW_VERSION_CHECK: '1',
          NETLIFY_CLI_DISABLE_VERSION_CHECK: '1',
          NO_UPDATE_NOTIFIER: '1',
        },
      }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout || '') }));
      // Closed, so a CLI that reads for an answer gets end-of-file, not a wait.
      child.stdin?.end();
    } catch {
      resolve({ ok: false, stdout: '' });
    }
  });
}

/** True when `command` is an executable file on PATH. A shell function or alias is not. */
export function isInstalled(command, env = process.env) {
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  for (const dir of (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(dir, command + ext)).isFile()) return true;
      } catch {}
    }
  }
  return false;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** The first JSON value in a CLI's output: some print a notice before it. */
export function parseJsonOutput(stdout) {
  const text = String(stdout || '');
  try { return JSON.parse(text); } catch {}
  const start = text.search(/[[{]/);
  if (start === -1) return null;
  try { return JSON.parse(text.slice(start)); } catch { return null; }
}

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * The main checkout, when `rootDir` is a linked git worktree (there `.git`
 * is a file that points into the main checkout's `.git/worktrees/`). A
 * platform CLI keeps its link (`.vercel/`, `.netlify/`) out of git, so a
 * worktree, which is where a coding agent often works, never has one. The
 * main checkout does, and it is the same project. Null anywhere else.
 */
export function mainCheckoutOf(rootDir) {
  try {
    const text = fs.readFileSync(path.join(rootDir, '.git'), 'utf8');
    const m = text.match(/^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/m);
    return m && path.isAbsolute(m[1]) && fs.statSync(m[1]).isDirectory() ? m[1] : null;
  } catch {
    return null;
  }
}

/** `owner/repo` on GitHub and the Heroku apps this checkout pushes to, from `git remote -v`. */
export function parseGitRemotes(text) {
  const out = { github: null, repoUrls: [], heroku: [] };
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)/);
    if (!m) continue;
    const [, name, url] = m;
    out.repoUrls.push(normalizeRepoUrl(url));
    const gh = url.match(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    if (gh && (!out.github || name === 'origin')) out.github = `${gh[1]}/${gh[2]}`;
    const heroku = url.match(/(?:git\.heroku\.com\/|heroku\.com:)([a-z0-9-]+)\.git$/);
    if (heroku && !out.heroku.some((h) => h.app === heroku[1])) out.heroku.push({ app: heroku[1], remote: name });
  }
  return out;
}

/** A repo address in one shape, so an ssh remote matches the https one a platform reports. */
export function normalizeRepoUrl(url) {
  return String(url || '')
    .trim().toLowerCase()
    .replace(/^git@([^:]+):/, '$1/')
    .replace(/^[a-z+]+:\/\/([^@/]+@)?/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
}

// ── One function per platform: (ctx) => [{ url, weight, hint? }] ──────────

/**
 * Vercel: the domains of the project `.vercel/project.json` links this
 * directory (or, from a worktree, the main checkout) to. Read with `vercel api`, a GET. That command arrived in
 * 50.5; on an older CLI the same words would be read as "deploy the folder
 * named api", so the version is checked first and an older one is left alone.
 */
async function vercel({ linkDirs, run }) {
  const linked = linkDirs.map((dir) => ({ dir, project: readJson(path.join(dir, '.vercel', 'project.json')) }))
    .find(({ project }) => SAFE_ID_RE.test(project?.projectId || ''));
  if (!linked) return [];
  const version = await run('vercel', ['--version'], { cwd: linked.dir });
  const major = Number((version.stdout.match(/(\d+)\.\d+\.\d+/) || [])[1]);
  if (!version.ok || !(major >= 51)) return [];
  const { projectId, orgId } = linked.project;
  const team = SAFE_ID_RE.test(orgId || '') && orgId.startsWith('team_') ? `?teamId=${orgId}` : '';
  const res = await run('vercel', ['api', `/v9/projects/${projectId}/domains${team}`, '-X', 'GET', '--raw'], { cwd: linked.dir });
  const domains = res.ok ? parseJsonOutput(res.stdout)?.domains : null;
  if (!Array.isArray(domains)) return [];
  return domains
    // A wildcard isn't an address, an unverified domain doesn't serve, a
    // redirect points somewhere else, and a branch or custom environment
    // domain is a preview.
    .filter((d) => d && typeof d.name === 'string' && !d.name.includes('*') && d.verified !== false
      && !d.redirect && !d.gitBranch && !d.customEnvironmentId)
    .map((d) => ({ url: d.name, weight: /\.vercel\.app$/.test(d.name) ? 80 : 95, hint: 'production' }));
}

/** Fly: the app `fly.toml` names. Its certificates are its custom domains. */
async function fly({ dirs, run, installed }) {
  const bin = installed('fly') ? 'fly' : installed('flyctl') ? 'flyctl' : null;
  if (!bin) return [];
  let app = null;
  let cwd = null;
  for (const dir of dirs) {
    let text = '';
    try { text = fs.readFileSync(path.join(dir, 'fly.toml'), 'utf8'); } catch { continue; }
    const m = text.match(/^\s*app\s*=\s*["']([\w-]+)["']/m);
    if (m) { app = m[1]; cwd = dir; break; }
  }
  if (!app) return [];
  const [status, certs] = await Promise.all([
    run(bin, ['status', '-a', app, '--json'], { cwd }),
    run(bin, ['certs', 'list', '-a', app, '--json'], { cwd }),
  ]);
  const out = [];
  if (status.ok) {
    const host = parseJsonOutput(status.stdout)?.Hostname;
    if (typeof host === 'string') out.push({ url: host, weight: 80 });
  }
  if (certs.ok) {
    const list = parseJsonOutput(certs.stdout);
    for (const cert of Array.isArray(list) ? list : []) {
      const host = cert?.Hostname || cert?.hostname;
      if (typeof host === 'string' && !host.includes('*') && !/\.fly\.dev$/.test(host)) out.push({ url: host, weight: 95 });
    }
  }
  return out;
}

/**
 * Render: the web services built from this repo. The CLI has no command
 * for a service's custom domains, so this is the `onrender.com` address.
 */
async function render({ run, installed, remotes, rootDir }) {
  if (!installed('render') || !remotes.repoUrls.length) return [];
  const res = await run('render', ['services', '-o', 'json'], { cwd: rootDir });
  const list = res.ok ? parseJsonOutput(res.stdout) : null;
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => item?.service)
    .filter((s) => s && s.type === 'web_service' && remotes.repoUrls.includes(normalizeRepoUrl(s.repo)))
    .map((s) => ({ url: s.serviceDetails?.url, weight: 80, hint: s.branch && !/^(main|master|prod|production)$/.test(s.branch) ? s.branch : '' }))
    .filter((c) => typeof c.url === 'string');
}

/** Netlify: the site `.netlify/state.json` links this directory to. */
async function netlify({ linkDirs, run, installed }) {
  if (!installed('netlify')) return [];
  const linked = linkDirs.map((dir) => ({ dir, state: readJson(path.join(dir, '.netlify', 'state.json')) }))
    .find(({ state }) => SAFE_ID_RE.test(state?.siteId || ''));
  if (!linked) return [];
  const res = await run('netlify', ['api', 'getSite', '--data', JSON.stringify({ site_id: linked.state.siteId })], { cwd: linked.dir });
  const site = res.ok ? parseJsonOutput(res.stdout) : null;
  if (!site || typeof site !== 'object') return [];
  const out = [];
  if (typeof site.custom_domain === 'string' && site.custom_domain) out.push({ url: site.custom_domain, weight: 92, hint: 'production' });
  for (const alias of Array.isArray(site.domain_aliases) ? site.domain_aliases : []) {
    if (typeof alias === 'string') out.push({ url: alias, weight: 86 });
  }
  if (typeof site.ssl_url === 'string') out.push({ url: site.ssl_url, weight: 75 });
  return out;
}

/** Railway: the domains of the project this directory is linked to. `status` only; `railway domain` creates one. */
async function railway({ run, installed, rootDir }) {
  if (!installed('railway')) return [];
  const res = await run('railway', ['status', '--json'], { cwd: rootDir });
  const status = res.ok ? parseJsonOutput(res.stdout) : null;
  const out = [];
  for (const env of status?.environments?.edges || []) {
    const envName = env?.node?.name || '';
    for (const instance of env?.node?.serviceInstances?.edges || []) {
      const domains = instance?.node?.domains || {};
      for (const d of domains.customDomains || []) if (typeof d?.domain === 'string') out.push({ url: d.domain, weight: 95, hint: envName });
      for (const d of domains.serviceDomains || []) if (typeof d?.domain === 'string') out.push({ url: d.domain, weight: 80, hint: envName });
    }
  }
  return out;
}

/** Heroku: the apps this checkout has a git remote for. `auth:whoami` first, which never prompts. */
async function heroku({ run, installed, remotes, rootDir }) {
  if (!installed('heroku') || !remotes.heroku.length) return [];
  const who = await run('heroku', ['auth:whoami'], { cwd: rootDir });
  if (!who.ok) return [];
  const out = [];
  await Promise.all(remotes.heroku.slice(0, 2).map(async ({ app, remote }) => {
    const res = await run('heroku', ['domains', '-a', app, '--json'], { cwd: rootDir });
    const list = res.ok ? parseJsonOutput(res.stdout) : null;
    for (const d of Array.isArray(list) ? list : []) {
      if (typeof d?.hostname !== 'string' || d.hostname.includes('*')) continue;
      out.push({ url: d.hostname, weight: d.kind === 'custom' ? 95 : 80, hint: remote });
    }
  }));
  return out;
}

/** A Vercel deployment's own address (`app-9x8y7z6w5-team.vercel.app`): one build, not the project. */
const ONE_DEPLOY_RE = /-[a-z0-9]{9}-[a-z0-9-]+\.vercel\.app\/?$|--[a-z0-9-]+\.netlify\.app\/?$/;

/** GitHub: the repo's homepage, and where its latest production deployment says it went. */
async function github({ run, installed, remotes, rootDir }) {
  if (!installed('gh') || !remotes.github) return [];
  const repo = remotes.github;
  const out = [];
  const [view, deployments] = await Promise.all([
    run('gh', ['repo', 'view', repo, '--json', 'homepageUrl'], { cwd: rootDir }),
    run('gh', ['api', `repos/${repo}/deployments?per_page=30`], { cwd: rootDir }),
  ]);
  const homepage = view.ok ? parseJsonOutput(view.stdout)?.homepageUrl : null;
  if (typeof homepage === 'string' && homepage) out.push({ url: homepage, weight: 30, source: 'the GitHub repo homepage' });
  const list = deployments.ok ? parseJsonOutput(deployments.stdout) : null;
  const production = (Array.isArray(list) ? list : []).find((d) => /^prod/i.test(d?.environment || '') && Number.isInteger(d?.id));
  if (production) {
    const statuses = await run('gh', ['api', `repos/${repo}/deployments/${production.id}/statuses?per_page=5`], { cwd: rootDir });
    const rows = statuses.ok ? parseJsonOutput(statuses.stdout) : null;
    const done = (Array.isArray(rows) ? rows : []).find((s) => s?.state === 'success' && typeof s.environment_url === 'string' && s.environment_url);
    if (done && !ONE_DEPLOY_RE.test(done.environment_url)) {
      out.push({ url: done.environment_url, weight: 72, source: 'a GitHub production deployment', hint: 'production' });
    }
  }
  return out;
}

const PLATFORMS = [
  ['Vercel', 'vercel', vercel],
  ['Fly', null, fly],
  ['Render', 'render', render],
  ['Netlify', 'netlify', netlify],
  ['Railway', 'railway', railway],
  ['Heroku', 'heroku', heroku],
  ['GitHub', 'gh', github],
];

/**
 * Ask every platform CLI that is installed, at the same time, and return
 * what came back within the budget: `[{ url, source, weight, hint }]`, raw
 * (the ladder decides what is a usable address).
 *
 * `RESTLESS_SKIP_PLATFORM_LOOKUP=1` turns the whole thing off.
 */
export async function lookupPlatforms({
  dirs = [], rootDir = null, run = defaultRun, installed = isInstalled, budgetMs = BUDGET_MS, env = process.env,
} = {}) {
  if (env.RESTLESS_SKIP_PLATFORM_LOOKUP) return { candidates: [], asked: [] };
  const seen = new Set();
  const roots = dirs.filter((dir) => dir && !seen.has(dir) && seen.add(dir));
  const base = rootDir || roots[roots.length - 1];
  if (!base) return { candidates: [], asked: [] };

  const active = PLATFORMS.filter(([, bin]) => !bin || installed(bin));
  if (!active.length) return { candidates: [], asked: [] };

  // Where a platform's link file may be: here, then the same folder of the main checkout.
  const main = mainCheckoutOf(base);
  const linkDirs = [...roots];
  for (const dir of main ? roots : []) {
    const rel = path.relative(base, dir);
    const twin = path.join(main, rel);
    if (!rel.startsWith('..') && !path.isAbsolute(rel) && !linkDirs.includes(twin)) linkDirs.push(twin);
  }

  const candidates = [];
  const asked = [];
  const work = (async () => {
    const needsRemotes = installed('render') || installed('heroku') || installed('gh');
    const remotesOut = needsRemotes && installed('git') ? await run('git', [...GIT_SAFE, 'remote', '-v'], { cwd: base, timeoutMs: 2000 }) : { ok: false, stdout: '' };
    const remotes = parseGitRemotes(remotesOut.ok ? remotesOut.stdout : '');
    await Promise.all(active.map(async ([label, , lookup]) => {
      try {
        const found = await lookup({ dirs: roots, linkDirs, rootDir: base, run, installed, remotes });
        if (found.length) asked.push(label);
        for (const item of found) candidates.push({ ...item, source: item.source || label });
      } catch {
        // A CLI that misbehaves is a CLI that wasn't there.
      }
    }));
  })();

  let timer;
  await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, budgetMs); timer.unref?.(); })]);
  clearTimeout(timer);
  // A copy: a lookup that finishes after the budget must not change the answer.
  return { candidates: [...candidates], asked: [...asked] };
}
