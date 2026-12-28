import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setGitRoot } from '../lib/pathGuard.js';
import { loadSettings, saveSettings } from '../lib/settings.js';
import {
  syncSpecBaseUrl, settleGeneratedServers, PLACEHOLDER_DOMAIN, applyStoredOverlap, describeBaseUrlFix, describeBaseUrlOverlap,
} from '../lib/spec-base-url.js';
import { OAS_SOURCE_KINDS, oasSourceFacets } from '../lib/oas-source.js';

vi.mock('../lib/cli-token.js', () => ({
  getCliToken: vi.fn(async () => ({ ok: true, token: 'tok' })),
  clearCachedToken: vi.fn(),
  loadCachedToken: vi.fn(() => null),
}));
const { default: runFlagUpdate, parseUpdateFlags } = await import('../steps/update-flags.js');

/**
 * A base URL change has to reach the spec's `servers`.
 *
 * The dashboard's docs, try-it, docs chat and MCP calls read the uploaded
 * spec's servers. The settings `baseUrl` only labels the Settings page. Larkspur
 * changed its base URL with `update`, got "synced", and everything still called
 * a host that did not exist.
 */
const OLD = 'https://larkspur.onrender.com';
const NEW = 'https://larkspur-tqme.onrender.com';
const MANAGED = '.restless/openapi.json';
let tmp;

function writeSpec(rel, doc) {
  const abs = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(doc, null, 2));
}
const readSpec = (rel) => JSON.parse(fs.readFileSync(path.join(tmp, rel), 'utf8'));
const spec = (servers) => ({ openapi: '3.0.0', info: { title: 'L', version: '1' }, servers, paths: { '/pets': { get: {} } } });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-base-url-'));
  setGitRoot(tmp);
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('syncSpecBaseUrl', () => {
  it('rewrites servers[0].url in a spec we generated', () => {
    writeSpec(MANAGED, spec([{ url: OLD }, { url: 'https://staging.example.net' }]));
    const res = syncSpecBaseUrl({
      rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind: 'agent' } }, baseUrl: NEW,
    });
    expect(res).toEqual({ outcome: 'rewritten', oasFile: MANAGED, from: OLD, push: true });
    // Only the first server is the API's base URL; the rest are left alone.
    expect(readSpec(MANAGED).servers).toEqual([{ url: NEW }, { url: 'https://staging.example.net' }]);
  });

  it('adds servers to a generated spec that had none', () => {
    writeSpec(MANAGED, spec(undefined));
    const res = syncSpecBaseUrl({ rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind: 'ai' } }, baseUrl: NEW });
    expect(res.outcome).toBe('rewritten');
    expect(readSpec(MANAGED).servers).toEqual([{ url: NEW }]);
  });

  it('drops template variables that belonged to the old URL', () => {
    writeSpec(MANAGED, spec([{ url: 'https://{env}.x.io', description: 'prod', variables: { env: { default: 'api' } } }]));
    syncSpecBaseUrl({ rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind: 'ai' } }, baseUrl: NEW });
    expect(readSpec(MANAGED).servers).toEqual([{ url: NEW, description: 'prod' }]);
  });

  it('treats a trailing slash as the same URL and leaves the file untouched', () => {
    writeSpec(MANAGED, spec([{ url: `${NEW}/` }]));
    const before = fs.readFileSync(path.join(tmp, MANAGED), 'utf8');
    const res = syncSpecBaseUrl({ rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind: 'ai' } }, baseUrl: NEW });
    expect(res.outcome).toBe('unchanged');
    // Still pushed: matching locally says nothing about the dashboard.
    expect(res.push).toBe(true);
    expect(fs.readFileSync(path.join(tmp, MANAGED), 'utf8')).toBe(before);
  });

  it('treats a legacy entry with no recorded source as ours', () => {
    // Settings written before `oasSource` existed were all AI-generated.
    writeSpec(MANAGED, spec([{ url: OLD }]));
    const res = syncSpecBaseUrl({ rootDir: tmp, apiEntry: { oasFile: MANAGED }, baseUrl: NEW });
    expect(res.outcome).toBe('rewritten');
  });

  it("never edits the developer's own spec, and says what it still has", () => {
    writeSpec('docs/openapi.json', spec([{ url: OLD }]));
    const before = fs.readFileSync(path.join(tmp, 'docs/openapi.json'), 'utf8');
    const res = syncSpecBaseUrl({
      rootDir: tmp,
      apiEntry: { oasFile: 'docs/openapi.json', oasSource: { kind: 'found', path: 'docs/openapi.json' } },
      baseUrl: NEW,
    });
    expect(res).toMatchObject({ outcome: 'not-ours', specUrl: OLD, push: false });
    expect(fs.readFileSync(path.join(tmp, 'docs/openapi.json'), 'utf8')).toBe(before);
  });

  it('leaves a copy in .restless/ alone when its source would put the old URL back', () => {
    // A re-fetch or re-combine overwrites the copy, so an edit here would
    // silently revert on the next refresh.
    for (const kind of ['url', 'combined', 'describe', 'native']) {
      writeSpec(MANAGED, spec([{ url: OLD }]));
      const res = syncSpecBaseUrl({ rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind } }, baseUrl: NEW });
      expect(res.outcome).toBe('not-ours');
      expect(readSpec(MANAGED).servers[0].url).toBe(OLD);
    }
  });

  it('reports a generated spec it cannot parse instead of throwing', () => {
    fs.mkdirSync(path.join(tmp, '.restless'), { recursive: true });
    fs.writeFileSync(path.join(tmp, MANAGED), '{ not json');
    const res = syncSpecBaseUrl({ rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind: 'ai' } }, baseUrl: NEW });
    expect(res.outcome).toBe('unreadable');
  });

  it('has nothing to do without a spec', () => {
    expect(syncSpecBaseUrl({ rootDir: tmp, apiEntry: {}, baseUrl: NEW }).outcome).toBe('no-spec');
  });

  it('declares ownsServers for every source kind', () => {
    for (const kind of OAS_SOURCE_KINDS) {
      expect(typeof oasSourceFacets(kind).ownsServers).toBe('boolean');
    }
  });
});

describe('update --base-url', () => {
  /** Record each request, answer 200. */
  function mockFetch() {
    const calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, json: async () => ({ endpoints: 1 }), text: async () => '' };
    });
    return calls;
  }

  function setUp({ baseUrl, oasFile = MANAGED, kind = 'agent' }) {
    writeSpec(oasFile, spec([{ url: OLD }]));
    const entry = { id: 'a1', projectId: 'p-1', name: 'Larkspur', rootDir: '.', oasFile, oasSource: { kind }, baseUrl };
    saveSettings(tmp, { version: 1, apis: [entry] });
    return entry;
  }

  const run = async (apiEntry, ...args) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { flags } = parseUpdateFlags(['node', 'restless', 'update', ...args, '--json']);
    return runFlagUpdate({ rootDir: tmp, packageDir: tmp, apiEntry, flags });
  };

  it('rewrites the generated spec and pushes it with the settings', async () => {
    const entry = setUp({ baseUrl: OLD });
    const calls = mockFetch();

    expect(await run(entry, '--base-url', NEW)).toBe(0);

    expect(readSpec(MANAGED).servers[0].url).toBe(NEW);
    expect(loadSettings(tmp).apis[0].baseUrl).toBe(NEW);
    expect(calls.map((c) => c.url.replace(/^https?:\/\/[^/]+/, ''))).toEqual([
      '/api/projects/p-1/oas',
      '/api/projects/p-1/sync',
    ]);
    expect(calls[0].body.oas_raw).toContain(NEW);
  });

  it('pushes a spec that already matches, so a failed upload can be retried', async () => {
    // The first run rewrote the file and then the upload failed. Locally the
    // spec now matches, but the dashboard still has the old host.
    const entry = setUp({ baseUrl: NEW });
    writeSpec(MANAGED, spec([{ url: NEW }]));
    const calls = mockFetch();

    expect(await run(entry, '--base-url', NEW)).toBe(0);

    expect(calls[0].url).toContain('/api/projects/p-1/oas');
    expect(calls[0].body.oas_raw).toContain(NEW);
  });

  it('repairs a stale spec when the setting already matches', async () => {
    // Larkspur's state after the bug: settings right, spec wrong. Repeating
    // the command has to fix it, not report "already matched" and stop.
    const entry = setUp({ baseUrl: NEW });
    const calls = mockFetch();

    expect(await run(entry, '--base-url', NEW)).toBe(0);

    expect(readSpec(MANAGED).servers[0].url).toBe(NEW);
    expect(calls[0].url).toContain('/api/projects/p-1/oas');
  });

  it("leaves the developer's spec alone, warns, and still syncs settings", async () => {
    const entry = setUp({ baseUrl: OLD, oasFile: 'openapi.json', kind: 'found' });
    const calls = mockFetch();

    expect(await run(entry, '--base-url', NEW)).toBe(0);

    expect(readSpec('openapi.json').servers[0].url).toBe(OLD);
    expect(calls.map((c) => c.url)).toEqual([expect.stringContaining('/api/projects/p-1/sync')]);
    const out = JSON.parse(console.log.mock.calls.at(-1)[0]);
    expect(out.specServers).toBe('not-ours');
  });

  it('does not touch the spec when the base URL is not being set', async () => {
    const entry = setUp({ baseUrl: NEW });
    const calls = mockFetch();

    expect(await run(entry, '--name', 'Larkspur API')).toBe(0);

    expect(readSpec(MANAGED).servers[0].url).toBe(OLD);
    expect(calls.map((c) => c.url)).toEqual([expect.stringContaining('/sync')]);
  });
});

describe('settleGeneratedServers', () => {
  /**
   * `update`'s regenerate prompts with a placeholder host. Setup swaps it for
   * the real URL; a refresh has to as well, or it ships example.com and undoes
   * any base URL `update` wrote.
   */
  const STAGED = '.restless/.oas-refresh/openapi.json';

  it('replaces the placeholder with the base URL', () => {
    writeSpec(STAGED, spec([{ url: PLACEHOLDER_DOMAIN }]));
    settleGeneratedServers(path.join(tmp, STAGED), NEW);
    expect(readSpec(STAGED).servers).toEqual([{ url: NEW }]);
  });

  it('falls back to a relative server when there is no base URL', () => {
    writeSpec(STAGED, spec([{ url: PLACEHOLDER_DOMAIN }]));
    settleGeneratedServers(path.join(tmp, STAGED), undefined);
    expect(readSpec(STAGED).servers).toEqual([{ url: '/' }]);
  });

  it('with force, overrides whatever host the model wrote', () => {
    writeSpec(STAGED, spec([{ url: OLD }]));
    settleGeneratedServers(path.join(tmp, STAGED), NEW, { force: true });
    expect(readSpec(STAGED).servers[0].url).toBe(NEW);
  });

  it('without force, leaves a host the generator chose', () => {
    writeSpec(STAGED, spec([{ url: OLD }]));
    settleGeneratedServers(path.join(tmp, STAGED), NEW);
    expect(readSpec(STAGED).servers[0].url).toBe(OLD);
  });
});

/**
 * The server takes a doubled path off `servers[0].url` when a setup upload
 * arrives, and says so in its reply. The file on disk follows, if it is ours.
 */
describe('applyStoredOverlap', () => {
  const doubled = () => ({
    openapi: '3.0.0', info: { title: 'L', version: '1' },
    servers: [{ url: 'https://{tenant}.Larkspur.dev/api/', description: 'Production', variables: { tenant: { default: 'app' } } }, { url: 'https://staging.larkspur.dev/api' }],
    paths: { '/api/pets': { get: {} } },
  });

  it('cuts the repeat from the text as written, in a spec we wrote, and touches only the first server', () => {
    writeSpec(MANAGED, doubled());
    const res = applyStoredOverlap({ rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind: 'ai' } }, removed: '/api' });
    expect(res).toEqual({ outcome: 'rewritten', oasFile: MANAGED, removed: '/api', url: 'https://{tenant}.Larkspur.dev' });
    // The host's spelling, its `{variable}` and the rest of the entry stay.
    expect(readSpec(MANAGED).servers).toEqual([
      { url: 'https://{tenant}.Larkspur.dev', description: 'Production', variables: { tenant: { default: 'app' } } },
      { url: 'https://staging.larkspur.dev/api' },
    ]);
  });

  it("never edits a spec the developer maintains, in their own file or copied into ours", () => {
    writeSpec('docs/openapi.json', doubled());
    const before = fs.readFileSync(path.join(tmp, 'docs/openapi.json'), 'utf8');
    expect(applyStoredOverlap({ rootDir: tmp, apiEntry: { oasFile: 'docs/openapi.json', oasSource: { kind: 'found' } }, removed: '/api' }))
      .toEqual({ outcome: 'not-ours', oasFile: 'docs/openapi.json', removed: '/api' });
    expect(fs.readFileSync(path.join(tmp, 'docs/openapi.json'), 'utf8')).toBe(before);

    const notOurs = OAS_SOURCE_KINDS.filter((kind) => !oasSourceFacets(kind).ownsServers);
    expect(notOurs.length).toBeGreaterThan(0);
    for (const kind of notOurs) {
      writeSpec(MANAGED, doubled());
      const managedBefore = fs.readFileSync(path.join(tmp, MANAGED), 'utf8');
      expect(applyStoredOverlap({ rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind } }, removed: '/api' }).outcome).toBe('not-ours');
      expect(fs.readFileSync(path.join(tmp, MANAGED), 'utf8')).toBe(managedBefore);
    }
  });

  it('does nothing when there is nothing to cut', () => {
    writeSpec(MANAGED, spec([{ url: 'https://larkspur.dev' }]));
    const entry = { oasFile: MANAGED, oasSource: { kind: 'ai' } };
    const before = fs.readFileSync(path.join(tmp, MANAGED), 'utf8');
    for (const removed of ['', null, undefined, 42, '/api']) {
      expect(applyStoredOverlap({ rootDir: tmp, apiEntry: entry, removed })).toEqual({ outcome: 'none' });
    }
    expect(applyStoredOverlap({ rootDir: tmp, apiEntry: {}, removed: '/api' })).toEqual({ outcome: 'none' });
    writeSpec(MANAGED, { openapi: '3.0.0', paths: {} });
    expect(applyStoredOverlap({ rootDir: tmp, apiEntry: entry, removed: '/api' })).toEqual({ outcome: 'none' });
    writeSpec(MANAGED, spec([{ url: 'https://larkspur.dev' }]));
    expect(fs.readFileSync(path.join(tmp, MANAGED), 'utf8')).toBe(before);
  });

  it('reports a spec of ours it cannot read, and leaves it', () => {
    fs.mkdirSync(path.join(tmp, '.restless'), { recursive: true });
    fs.writeFileSync(path.join(tmp, MANAGED), 'openapi: 3.0.0\n');
    expect(applyStoredOverlap({ rootDir: tmp, apiEntry: { oasFile: MANAGED, oasSource: { kind: 'ai' } }, removed: '/api' }))
      .toEqual({ outcome: 'unreadable', oasFile: MANAGED, removed: '/api' });
    expect(fs.readFileSync(path.join(tmp, MANAGED), 'utf8')).toBe('openapi: 3.0.0\n');
  });

  it('says what happened: a fix in our file, or a warning about theirs that changes nothing', () => {
    const strip = (lines) => lines.map((l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
    expect(strip(describeBaseUrlFix({ outcome: 'rewritten', oasFile: MANAGED, removed: '/api', url: 'https://larkspur.dev' }))).toEqual([
      '  ✓ Base URL is https://larkspur.dev: dropped /api from servers[0].url in .restless/openapi.json, your endpoints already start with it.',
    ]);
    expect(strip(describeBaseUrlFix({ outcome: 'not-ours', oasFile: 'docs/openapi.json', removed: '/api', baseUrl: 'https://larkspur.dev' }))).toEqual([
      '  ! servers[0].url in docs/openapi.json ends in /api, and every endpoint already starts with /api.',
      "  Your dashboard dropped the repeat and uses https://larkspur.dev. We didn't edit your file: take /api off servers[0].url there.",
    ]);
    expect(describeBaseUrlFix(undefined)).toEqual([]);
    expect(describeBaseUrlFix({ outcome: 'none' })).toEqual([]);
  });

  it('warns about a doubled path an ordinary push left in place, and only when the server names one', () => {
    const strip = (lines) => lines.map((l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
    expect(strip(describeBaseUrlOverlap('/api', 'docs/openapi.json'))).toEqual([
      '  ! servers[0].url in docs/openapi.json ends in /api, and every endpoint already starts with /api.',
      "  Requests would go to /api/api/... Nothing was changed: take /api off servers[0].url if that's not what you mean.",
    ]);
    for (const none of ['', undefined, null, 7]) expect(describeBaseUrlOverlap(none, 'x')).toEqual([]);
  });
});
