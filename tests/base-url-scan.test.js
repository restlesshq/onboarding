import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  publicHttpsUrl, environmentOf, isPlatformDefaultHost, scanRepoForBaseUrls,
  parseVercelJson, parseVercelTs, parseVercelProject, parseRenderYaml, parseFlyToml, parseWrangler,
  parseServerless, parseCompose, parseIngress, parseCname, parseTerraform, parsePulumiStack, parseWorkflow,
  parseAppJson, parsePackageJson, parseEnvFile, parseDoc, parseSiteMap, parseSource,
} from '../lib/base-url-scan.js';

let tmp;
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-scan-'))); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const write = (rel, content) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const urls = (items) => items.map((item) => item.url);
const scan = (opts = {}) => scanRepoForBaseUrls({ dirs: [tmp], rootDir: tmp, ...opts });
const found = (opts) => scan(opts).map((c) => `${c.url} <- ${c.source}`);

describe('publicHttpsUrl: what may be a production address at all', () => {
  it('takes an https URL on a public host, and a bare hostname the way deploy config writes one', () => {
    expect(publicHttpsUrl('https://api.widgetco.dev')).toBe('https://api.widgetco.dev');
    expect(publicHttpsUrl('api.widgetco.dev')).toBe('https://api.widgetco.dev');
    expect(publicHttpsUrl('https://API.Widgetco.dev/v1/')).toBe('https://api.widgetco.dev/v1');
    expect(publicHttpsUrl('https://widgetco.dev:443/api')).toBe('https://widgetco.dev/api');
  });

  it.each([
    ['plain http', 'http://api.widgetco.dev'],
    ['localhost', 'https://localhost:3000'],
    ['a loopback address', 'https://127.0.0.1'],
    ['a private address', 'https://10.0.0.5'],
    ['any IP literal', 'https://8.8.8.8'],
    ['an IPv6 literal', 'https://[::1]/'],
    ['a container or service name', 'https://api'],
    ['a .local name', 'https://api.widgetco.local'],
    ['a .internal name', 'https://api.corp.internal'],
    ['a reserved test name', 'https://api.pets.example'],
    ['a tunnel to a laptop', 'https://abc123.ngrok-free.app'],
    ['a placeholder', 'https://your-domain.com'],
    ['a templated host', 'https://${HOST}.widgetco.dev'],
    ['example.com', 'https://api.example.com'],
    ["someone else's product", 'https://api.stripe.com/v1'],
    ['a code host', 'https://github.com/widgetco/api'],
    ['a URL with a password in it', 'https://user:hunter2@api.widgetco.dev'],
    ['a dev port', 'https://api.widgetco.dev:8443'],
    ['another scheme', 'ftp://api.widgetco.dev'],
    ['words', 'not a url'],
    ['nothing', ''],
  ])('refuses %s', (_name, value) => {
    expect(publicHttpsUrl(value)).toBeNull();
  });

  it("keeps a platform's default domain, though the platform's own site is refused", () => {
    expect(publicHttpsUrl('pets-api.onrender.com')).toBe('https://pets-api.onrender.com');
    expect(publicHttpsUrl('pets.fly.dev')).toBe('https://pets.fly.dev');
    expect(publicHttpsUrl('https://vercel.com/docs')).toBeNull();
    expect(isPlatformDefaultHost('pets.vercel.app')).toBe(true);
    expect(isPlatformDefaultHost('api.widgetco.dev')).toBe(false);
  });

  it('keeps the path as written, only a mount, or none, as the source calls for', () => {
    const url = 'https://widgetco.dev/api/v2/pets/123?x=1';
    expect(publicHttpsUrl(url, { path: 'keep' })).toBe('https://widgetco.dev/api/v2/pets/123');
    expect(publicHttpsUrl(url, { path: 'prefix' })).toBe('https://widgetco.dev/api/v2');
    expect(publicHttpsUrl('https://widgetco.dev/pets/123', { path: 'prefix' })).toBe('https://widgetco.dev');
    expect(publicHttpsUrl(url, { path: 'none' })).toBe('https://widgetco.dev');
  });

  it("lets a person state an address on a host that is on the other-products list, and nothing else", () => {
    expect(publicHttpsUrl('https://api.stripe.com', { stated: true })).toBe('https://api.stripe.com');
    expect(publicHttpsUrl('http://api.stripe.com', { stated: true })).toBeNull();
    expect(publicHttpsUrl('https://localhost:3000', { stated: true })).toBeNull();
    expect(publicHttpsUrl('https://192.168.1.4', { stated: true })).toBeNull();
  });
});

describe('environmentOf: production or not', () => {
  it.each([
    ['https://staging.widgetco.dev', '', 'preview'],
    ['https://api-staging.widgetco.dev', '', 'preview'],
    ['https://dev.api.widgetco.dev', '', 'preview'],
    ['https://pets-git-feature-x-widgetco.vercel.app', '', 'preview'],
    ['https://pr-42.widgetco.dev', '', 'preview'],
    ['https://api.widgetco.dev', '.env.staging', 'preview'],
    ['https://api.widgetco.dev', 'Preview', 'preview'],
    ['https://api.widgetco.dev', 'production', 'production'],
    ['https://api.widgetco.dev', '.env.production', 'production'],
    ['https://api.widgetco.dev', '', 'unknown'],
    // The registered name is the whole domain, not a hint.
    ['https://dev.to', '', 'unknown'],
    ['https://api.test.io', '', 'unknown'],
  ])('%s (%s) is %s', (url, hint, expected) => {
    expect(environmentOf(url, hint)).toBe(expected);
  });
});

describe('deploy config, one fixture per file', () => {
  it('vercel.json: every alias', () => {
    expect(urls(parseVercelJson('{"alias":["api.widgetco.dev","widgetco.dev"]}'))).toEqual(['api.widgetco.dev', 'widgetco.dev']);
    expect(urls(parseVercelJson('{"alias":"api.widgetco.dev"}'))).toEqual(['api.widgetco.dev']);
    expect(parseVercelJson('{"rewrites":[]}')).toEqual([]);
    expect(parseVercelJson('not json')).toEqual([]);
  });

  it('vercel.ts: the alias, read without running the file', () => {
    expect(urls(parseVercelTs("export default { alias: ['api.widgetco.dev'], regions: ['iad1'] };"))).toEqual(['api.widgetco.dev']);
    expect(parseVercelTs('export default { regions: ["iad1"] };')).toEqual([]);
  });

  it('.vercel/project.json: the default domain, worked out from a name and worth too little to be a guess alone', () => {
    // `<name>.vercel.app` is this project only if the name was free. Otherwise it is a stranger's site.
    expect(parseVercelProject('{"projectId":"prj_1","orgId":"team_1","projectName":"pets-api"}'))
      .toEqual([{ url: 'pets-api.vercel.app', weight: 15, path: 'none', derived: true }]);
    expect(parseVercelProject('{"projectId":"prj_1"}')).toEqual([]);
  });

  it("render.yaml: a web service's custom domains ahead of its default one, workers left out", () => {
    const yaml = [
      'services:',
      '  - type: web',
      '    name: pets-api',
      '    env: node',
      '    domains:',
      '      - api.widgetco.dev',
      '      - "pets.widgetco.dev"',
      '    envVars:',
      '      - key: SECRET',
      '        value: hunter2',
      '  - type: worker',
      '    name: pets-jobs',
      '  - name: pets-admin',
      '    type: web',
      '    domains: [admin.widgetco.dev]',
    ].join('\n');
    const out = parseRenderYaml(yaml);
    expect(out.map((c) => [c.url, c.weight])).toEqual([
      ['api.widgetco.dev', 90], ['pets.widgetco.dev', 90], ['pets-api.onrender.com', 45],
      ['admin.widgetco.dev', 90], ['pets-admin.onrender.com', 45],
    ]);
    expect(out.find((c) => c.url === 'pets-api.onrender.com').derived).toBe(true);
    expect(JSON.stringify(out)).not.toContain('hunter2');
  });

  it('fly.toml: the app name is the hostname', () => {
    expect(urls(parseFlyToml('app = "pets-api"\nprimary_region = "iad"'))).toEqual(['pets-api.fly.dev']);
    expect(parseFlyToml('primary_region = "iad"')).toEqual([]);
  });

  it('wrangler.toml and wrangler.json: route patterns, wildcards trimmed', () => {
    expect(urls(parseWrangler('name = "pets"\nroutes = [\n  { pattern = "api.widgetco.dev/*", zone_name = "widgetco.dev" }\n]'))).toEqual(['api.widgetco.dev']);
    expect(urls(parseWrangler('route = "api.widgetco.dev/v1/*"'))).toEqual(['api.widgetco.dev/v1']);
    expect(urls(parseWrangler('{ "routes": ["*.widgetco.dev/*"] }'))).toEqual(['widgetco.dev']);
  });

  it('serverless.yml, compose, ingress, CNAME', () => {
    expect(urls(parseServerless('custom:\n  customDomain:\n    domainName: api.widgetco.dev'))).toEqual(['api.widgetco.dev']);
    expect(urls(parseCompose('labels:\n  - "traefik.http.routers.api.rule=Host(`api.widgetco.dev`)"'))).toEqual(['api.widgetco.dev']);
    expect(urls(parseIngress('kind: Ingress\nspec:\n  rules:\n    - host: api.widgetco.dev'))).toEqual(['api.widgetco.dev']);
    expect(parseIngress('kind: Service\nspec:\n  host: db.widgetco.dev')).toEqual([]);
    expect(urls(parseCname('api.widgetco.dev\n'))).toEqual(['api.widgetco.dev']);
  });

  it('Terraform and Pulumi: values named for a domain, not zones or certificates', () => {
    const tf = 'domain_name = "api.widgetco.dev"\nzone_name = "widgetco.dev"\ncertificate_domain = "x.widgetco.dev"\napi_key = "abc.def.ghi"';
    expect(urls(parseTerraform(tf))).toEqual(['api.widgetco.dev']);
    expect(urls(parsePulumiStack('config:\n  pets:domain: api.widgetco.dev\n  pets:dbPassword: hunter2'))).toEqual(['api.widgetco.dev']);
  });

  it('GitHub Actions: the url of a deploy environment, with its name as the hint', () => {
    const yaml = [
      'jobs:',
      '  deploy:',
      '    environment:',
      '      name: production',
      '      url: https://api.widgetco.dev',
      '  preview:',
      '    environment:',
      '      name: preview',
      '      url: ${{ steps.deploy.outputs.url }}',
      '  notify:',
      '    steps:',
      '      - run: curl',
      '        with:',
      '          url: https://hooks.widgetco.dev/x',
    ].join('\n');
    expect(parseWorkflow(yaml)).toEqual([{ url: 'https://api.widgetco.dev', weight: 78, path: 'keep', hint: 'production' }]);
  });

  it('app.json and package.json: a homepage, which ranks last', () => {
    expect(parseAppJson('{"website":"https://widgetco.dev"}')[0].weight).toBeLessThan(40);
    expect(parsePackageJson('{"homepage":"https://widgetco.dev"}')[0].weight).toBeLessThan(40);
    expect(parsePackageJson('{}')).toEqual([]);
  });
});

describe('env files: the address, and nothing else', () => {
  const ENV = [
    'DATABASE_URL=https://user:hunter2@db.widgetco.dev/pets',
    'STRIPE_SECRET_KEY=sk_live_abc123',
    'SENTRY_DSN=https://abc@o1.ingest.sentry.io/2',
    'OPENAI_BASE_URL=https://api.openai.com/v1',
    'NEXT_PUBLIC_API_URL=https://api.widgetco.dev/v1',
    'export BASE_URL="https://widgetco.dev"',
    'APP_URL=http://localhost:3000',
    'API_HOST=',
    'SITE_URL=https://www.widgetco.dev # the marketing site',
  ].join('\n');

  it('reads only a short list of key names, with a public-variable prefix stripped', () => {
    const out = parseEnvFile(ENV);
    expect(out.map((c) => [c.hint, c.url])).toEqual([
      ['NEXT_PUBLIC_API_URL', 'https://api.widgetco.dev/v1'],
      ['BASE_URL', 'https://widgetco.dev'],
      ['APP_URL', 'http://localhost:3000'],
      ['SITE_URL', 'https://www.widgetco.dev'],
    ]);
    // Nothing from a line whose key isn't on the list, which is where secrets are.
    expect(JSON.stringify(out)).not.toMatch(/hunter2|sk_live|sentry|openai/);
  });

  it('trusts a committed production file more than a template, and an API key name more than a site one', () => {
    const template = parseEnvFile(ENV);
    const committed = parseEnvFile(ENV, { committed: true });
    const weight = (list, hint) => list.find((c) => c.hint === hint).weight;
    expect(weight(committed, 'NEXT_PUBLIC_API_URL')).toBeGreaterThan(weight(template, 'NEXT_PUBLIC_API_URL'));
    expect(weight(template, 'NEXT_PUBLIC_API_URL')).toBeGreaterThan(weight(template, 'BASE_URL'));
    expect(weight(template, 'BASE_URL')).toBeGreaterThan(weight(template, 'SITE_URL'));
  });

  it('never opens .env or .env.local, and drops a value that is not a public https URL', () => {
    write('.env', 'API_URL=https://secret-prod.widgetco.dev');
    write('.env.local', 'API_URL=https://local-only.widgetco.dev');
    write('.env.development.local', 'API_URL=https://devlocal.widgetco.dev');
    write('.env.example', ENV);
    write('.env.production', 'API_URL=https://api.widgetco.dev');
    const out = found();
    expect(out).toEqual([
      'https://api.widgetco.dev <- .env.production',
      'https://api.widgetco.dev/v1 <- .env.example',
      'https://widgetco.dev <- .env.example',
      'https://www.widgetco.dev <- .env.example',
    ]);
  });
});

describe('docs and source', () => {
  it('a README: a URL in an example call, trimmed to its mount; an install one-liner is not one', () => {
    const md = [
      'curl https://api.widgetco.dev/v1/pets/123 -H "Authorization: Bearer $TOKEN"',
      'curl -fsSL https://get.widgetco.dev/install.sh | sh',
      'Docs live at https://docs.widgetco.dev/guide and the API at https://widgetco.dev/api/pets.',
      '![badge](https://img.widgetco.dev/badge.svg)',
    ].join('\n');
    expect(parseDoc(md).map((c) => [publicHttpsUrl(c.url, { path: c.path }), c.weight])).toEqual([
      ['https://api.widgetco.dev/v1', 55],
      ['https://widgetco.dev/api', 38],
    ]);
  });

  it('source: a base URL constant, an env default, an OAuth callback, a CORS origin', () => {
    const code = [
      "const client = axios.create({ baseURL: 'https://api.widgetco.dev/v1' });",
      'const API_URL = process.env.API_URL || "https://api2.widgetco.dev";',
      "const DOCS = 'https://docs.widgetco.dev';",
      "passport.use(new Strategy({ callbackURL: 'https://auth.widgetco.dev/oauth/callback' }));",
      "app.use(cors({ origin: ['https://app.widgetco.dev'] }));",
      'fetch("https://api.stripe.com/v1/charges");',
    ].join('\n');
    expect(parseSource(code).map((c) => [c.url, c.weight])).toEqual([
      ['https://api.widgetco.dev/v1', 55],
      ['https://api2.widgetco.dev', 55],
      ['https://auth.widgetco.dev/oauth/callback', 48],
      ['https://app.widgetco.dev', 15],
    ]);
  });

  it('robots.txt and sitemap.xml: where the site is, as a weak hint', () => {
    expect(urls(parseSiteMap('User-agent: *\nSitemap: https://widgetco.dev/sitemap.xml'))).toEqual(['https://widgetco.dev/sitemap.xml']);
    expect(parseSiteMap('<urlset><url><loc>https://widgetco.dev/a</loc></url></urlset>')[0].weight).toBeLessThan(30);
  });
});

describe('scanRepoForBaseUrls', () => {
  it('reads every kind of file in one pass, each find with the file it came from', () => {
    write('render.yaml', 'services:\n  - type: web\n    name: pets-api\n    domains:\n      - api.widgetco.dev\n');
    write('fly.toml', 'app = "pets-api"\n');
    write('.github/workflows/deploy.yml', 'jobs:\n  deploy:\n    environment:\n      name: production\n      url: https://api.widgetco.dev\n');
    write('k8s/ingress.yaml', 'kind: Ingress\nspec:\n  rules:\n    - host: k8s.widgetco.dev\n');
    write('infra/main.tf', 'domain_name = "tf.widgetco.dev"\n');
    write('README.md', 'curl https://api.widgetco.dev/pets\n');
    write('docs/usage.md', 'curl https://api.widgetco.dev/pets\n');
    write('src/client.js', "export const baseUrl = 'https://api.widgetco.dev';\n");
    write('node_modules/x/index.js', "export const baseUrl = 'https://evil.widgetco.dev';\n");
    expect(found().sort()).toEqual([
      'https://api.widgetco.dev <- .github/workflows/deploy.yml',
      'https://api.widgetco.dev <- README.md',
      'https://api.widgetco.dev <- docs/usage.md',
      'https://api.widgetco.dev <- render.yaml',
      'https://api.widgetco.dev <- src/client.js',
      'https://k8s.widgetco.dev <- k8s/ingress.yaml',
      'https://pets-api.fly.dev <- fly.toml',
      'https://pets-api.onrender.com <- render.yaml',
      'https://tf.widgetco.dev <- infra/main.tf',
    ]);
  });

  it('marks a staging address as a preview, by its host or by the file it is in', () => {
    write('.env.production', 'API_URL=https://api.widgetco.dev');
    write('.env.staging.example', 'API_URL=https://api.widgetco.dev');
    write('.env.example', 'API_URL=https://staging-api.widgetco.dev');
    const byUrl = Object.fromEntries(scanRepoForBaseUrls({
      dirs: [tmp], rootDir: tmp,
    }).map((c) => [`${c.url} ${c.source}`, c.env]));
    expect(byUrl['https://api.widgetco.dev .env.production']).toBe('production');
    expect(byUrl['https://staging-api.widgetco.dev .env.example']).toBe('preview');
  });

  it("does not call a test file's address a preview because of the file's name", () => {
    write('src/api/route.test.ts', "const baseUrl = 'https://api.widgetco.dev';\n");
    expect(scan()).toMatchObject([{ url: 'https://api.widgetco.dev', env: 'unknown' }]);
  });

  it("gives the API's own directory an edge over the repo root in a monorepo", () => {
    write('fly.toml', 'app = "umbrella"\n');
    write('services/api/fly.toml', 'app = "pets-api"\n');
    const out = scanRepoForBaseUrls({ dirs: [path.join(tmp, 'services/api'), tmp], rootDir: tmp });
    const weight = (url) => out.find((c) => c.url === url).weight;
    expect(weight('https://pets-api.fly.dev')).toBeGreaterThan(weight('https://umbrella.fly.dev'));
    expect(out.find((c) => c.url === 'https://pets-api.fly.dev').source).toBe('services/api/fly.toml');
  });

  it('finds nothing in an empty repo, and survives a file it cannot parse', () => {
    expect(scan()).toEqual([]);
    write('vercel.json', '{ not json');
    write('render.yaml', '\u0000\u0001');
    expect(scan()).toEqual([]);
    expect(scanRepoForBaseUrls()).toEqual([]);
  });

  it('skips a file too large to be config, and never follows a symlink out of the repo', () => {
    write('README.md', `curl https://api.widgetco.dev/pets\n${'x'.repeat(600 * 1024)}`);
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-outside-')));
    fs.writeFileSync(path.join(outside, 'client.js'), "const baseUrl = 'https://outside.widgetco.dev';\n");
    fs.symlinkSync(outside, path.join(tmp, 'linked'));
    try {
      expect(scan()).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
