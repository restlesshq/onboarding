import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_NAME } from '../lib/config.js';

import {
  findBaseUrl, fromSpecServers, httpTwinsFromSpec, isPrivateAddress, answers, rankCandidates, decide, guessesFrom,
  describeSources, verifyHunted, knownForPrompt, removePathOverlap, dropDoubledMount, endpointPaths,
  sourceNote, agentAskLines, SET_BASE_URL_LATER,
} from '../lib/base-url-ladder.js';

let tmp;
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-ladder-'))); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const write = (rel, content) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const find = (source, url, weight, env = 'unknown') => ({ url, source, weight, env });
const yes = async () => true;
const no = async () => false;
const noPlatforms = async () => ({ candidates: [], asked: [] });
/** The ladder over this temp repo, with no platform CLI and a check that says `check`. */
// `committed`: these tests are about ranking and deciding, in a folder that is not a git repo.
// What git has to say first is its own describe, at the end.
const ladder = (opts = {}) => findBaseUrl({ dirs: [tmp], rootDir: tmp, platforms: noPlatforms, check: yes, committed: () => true, ...opts });

describe('step 1: the spec', () => {
  it("takes the spec's own public server", () => {
    expect(fromSpecServers({ servers: [{ url: 'https://api.widgetco.dev/v1/' }] })).toBe('https://api.widgetco.dev/v1');
  });

  it('skips local and relative servers, and prefers production over staging and https over http', () => {
    expect(fromSpecServers({ servers: [{ url: 'http://localhost:3000' }, { url: '/' }] })).toBeNull();
    expect(fromSpecServers({ servers: [
      { url: 'https://staging.widgetco.dev', description: 'Staging' },
      { url: 'https://sandbox-api.widgetco.dev' },
      { url: 'https://api.widgetco.dev', description: 'Production' },
    ] })).toBe('https://api.widgetco.dev');
    expect(fromSpecServers({ servers: [{ url: 'https://eu.widgetco.dev', description: 'Sandbox' }, { url: 'https://us.widgetco.dev' }] }))
      .toBe('https://us.widgetco.dev');
    expect(fromSpecServers({ servers: [{ url: 'http://api.widgetco.dev' }, { url: 'https://api.widgetco.dev' }] })).toBe('https://api.widgetco.dev');
    // Plain http is never the answer on its own word.
    expect(fromSpecServers({ servers: [{ url: 'http://api.widgetco.dev' }] })).toBeNull();
    // All there is: still the spec's own word.
    expect(fromSpecServers({ servers: [{ url: 'https://staging.widgetco.dev' }] })).toBe('https://staging.widgetco.dev');
    expect(fromSpecServers({})).toBeNull();
    expect(fromSpecServers(null)).toBeNull();
  });

  it('wins outright: nothing is searched, asked of a platform, or requested', async () => {
    write('fly.toml', 'app = "pets-api"\n');
    const platforms = vi.fn(noPlatforms);
    const check = vi.fn(yes);
    const hunt = vi.fn();
    const res = await ladder({ oas: { servers: [{ url: 'https://api.widgetco.dev' }] }, platforms, check, hunt });
    expect(res).toEqual({ url: 'https://api.widgetco.dev', source: 'your OpenAPI file', how: 'spec', guesses: [], tie: false });
    expect(platforms).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
    expect(hunt).not.toHaveBeenCalled();
  });

  it("offers a plain-http server's https twin, which has to answer like any other find", async () => {
    const oas = { servers: [{ url: 'http://api.widgetco.dev/v1/' }, { url: 'http://localhost:3000' }, { url: 'http://10.0.0.7' }] };
    expect(httpTwinsFromSpec(oas)).toEqual([{ url: 'https://api.widgetco.dev/v1', source: 'your OpenAPI file', file: null, weight: 85, env: 'unknown' }]);
    expect(httpTwinsFromSpec(oas, '/repo/openapi.json')[0].file).toBe('/repo/openapi.json');
    expect(httpTwinsFromSpec({ servers: [{ url: 'https://api.widgetco.dev' }, { url: '/' }] })).toEqual([]);
    expect(httpTwinsFromSpec(null)).toEqual([]);

    const check = vi.fn(yes);
    expect(await ladder({ oas, check })).toMatchObject({ url: 'https://api.widgetco.dev/v1', source: 'your OpenAPI file', how: 'found' });
    expect(check).toHaveBeenCalledWith('https://api.widgetco.dev/v1');
    // Nothing answers over https: not recorded, and not offered as a guess either.
    expect(await ladder({ oas, check: no })).toMatchObject({ url: null, guesses: [] });
  });

  it('is itself beaten by an address the caller was given', async () => {
    const res = await ladder({ stated: 'https://given.widgetco.dev', oas: { servers: [{ url: 'https://api.widgetco.dev' }] } });
    expect(res).toMatchObject({ url: 'https://given.widgetco.dev', source: '--base-url', how: 'stated' });
  });
});

describe('step 4: one harmless request', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '224.0.0.1',
  ])('%s is private', (ip) => { expect(isPrivateAddress(ip)).toBe(true); });

  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])('%s is public', (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });

  it('counts any HTTP response as an answer, a 404 and a redirect included', async () => {
    for (const status of [200, 301, 401, 404, 500]) {
      const fetchImpl = vi.fn(async () => new Response(null, { status }));
      expect(await answers('https://api.widgetco.dev', { fetchImpl, lookup: publicLookup })).toBe(true);
    }
  });

  it('sends a GET that follows no redirect, carries no body or credentials, and is not read', async () => {
    const cancel = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => ({ status: 200, body: { cancel } }));
    await answers('https://api.widgetco.dev/v1', { fetchImpl, lookup: publicLookup });
    const [url, init] = fetchImpl.mock.calls[0];
    // The origin only: see tests/model-read-boundary.test.js.
    expect(url).toBe('https://api.widgetco.dev/');
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(init.body).toBeUndefined();
    expect(Object.keys(init.headers).sort()).toEqual(['accept', 'user-agent']);
    expect(cancel).toHaveBeenCalled();
  });

  it('sends nothing to a name that resolves into a private network, in whole or in part', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    for (const addresses of [
      [{ address: '10.0.0.8', family: 4 }],
      [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
      [{ address: '::1', family: 6 }],
      [],
    ]) {
      expect(await answers('https://intranet.widgetco.dev', { fetchImpl, lookup: async () => addresses })).toBe(false);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is a no when the name does not resolve, the connection fails, or the URL is not one', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    expect(await answers('https://api.widgetco.dev', { fetchImpl, lookup: publicLookup })).toBe(false);
    expect(await answers('https://api.widgetco.dev', { fetchImpl, lookup: async () => { throw new Error('ENOTFOUND'); } })).toBe(false);
    expect(await answers('nope', { fetchImpl, lookup: publicLookup })).toBe(false);
  });

  // On the test's own clock: a wall-clock bound here fails on a busy machine, not on a bug.
  it('gives up on time when the server, or the DNS lookup, never comes back', async () => {
    const hang = () => new Promise(() => {});
    vi.useFakeTimers();
    try {
      for (const opts of [{ fetchImpl: hang, lookup: publicLookup }, { fetchImpl: yes, lookup: hang }]) {
        const settled = vi.fn();
        const pending = answers('https://api.widgetco.dev', { ...opts, timeoutMs: 100 }).then((value) => { settled(value); return value; });
        await vi.advanceTimersByTimeAsync(300);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        expect(await pending).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ranking and deciding', () => {
  const checked = (rows, value = true) => new Map(rows.map((r) => [r.url, value]));

  it('orders by how deliberate the source is', () => {
    const raw = [
      find('package.json', 'https://www.widgetco.dev', 25),
      find('README.md', 'https://docs-api.widgetco.dev', 55),
      find('fly.toml', 'https://pets.fly.dev', 70),
      find('render.yaml', 'https://custom.widgetco.dev', 90),
      find('Vercel', 'https://prod.widgetco.dev', 95),
    ];
    expect(rankCandidates(raw).map((r) => r.url)).toEqual([
      'https://prod.widgetco.dev', 'https://custom.widgetco.dev', 'https://pets.fly.dev', 'https://docs-api.widgetco.dev', 'https://www.widgetco.dev',
    ]);
  });

  it('merges one address found in several places, and counts each place once', () => {
    const [row] = rankCandidates([
      find('render.yaml', 'https://api.widgetco.dev', 90),
      find('README.md', 'https://api.widgetco.dev', 55),
      find('README.md', 'https://API.widgetco.dev', 38),
      find('src/cors.js', 'https://api.widgetco.dev', 15),
    ]);
    expect(row.sources).toEqual(['render.yaml', 'README.md', 'src/cors.js']);
    // 90, +8 for the README, +4 for the weak one, +3 for looking like an API.
    expect(row.score).toBe(105);
  });

  it('prefers a custom domain to the platform default, and production to a preview', () => {
    const ranked = rankCandidates([
      find('Vercel', 'https://pets.vercel.app', 80, 'production'),
      find('Vercel', 'https://app.widgetco.dev', 95, 'production'),
      find('Vercel', 'https://staging.widgetco.dev', 95),
      find('.env.staging', 'https://stage-api.widgetco.dev', 75, 'preview'),
    ]);
    expect(ranked.map((r) => [r.url, r.env])).toEqual([
      ['https://app.widgetco.dev', 'production'],
      ['https://pets.vercel.app', 'production'],
      ['https://staging.widgetco.dev', 'preview'],
      ['https://stage-api.widgetco.dev', 'preview'],
    ]);
  });

  it('picks a strong address that answered, with nothing comparable beside it', () => {
    const raw = [find('render.yaml', 'https://api.widgetco.dev', 90), find('package.json', 'https://www.widgetco.dev', 25)];
    const ranked = rankCandidates(raw, { checks: checked(raw) });
    expect(decide(ranked)).toMatchObject({ pick: { url: 'https://api.widgetco.dev' }, tie: false });
  });

  it('never picks one that did not answer, was not checked, or is a preview, however strong', () => {
    const one = [find('Vercel', 'https://app.widgetco.dev', 95, 'production')];
    expect(decide(rankCandidates(one)).pick).toBeNull();
    expect(decide(rankCandidates(one, { checks: checked(one, false) })).pick).toBeNull();
    const preview = [find('Vercel', 'https://staging.widgetco.dev', 95)];
    expect(decide(rankCandidates(preview, { checks: checked(preview) })).pick).toBeNull();
  });

  it('never picks a weak one just because it answered: a guessed default domain may be someone else\'s', () => {
    const raw = [find('render.yaml', 'https://pets-api.onrender.com', 45)];
    const ranked = rankCandidates(raw, { checks: checked(raw) });
    expect(ranked[0].score).toBeLessThan(70);
    expect(decide(ranked)).toEqual({ pick: null, tie: false });
    expect(guessesFrom(ranked).map((g) => g.url)).toEqual(['https://pets-api.onrender.com']);
  });

  it('calls it a tie when two different sites have the same claim', () => {
    const raw = [find('Vercel', 'https://app.widgetco.dev', 95, 'production'), find('Vercel', 'https://docs.customer.dev', 95, 'production')];
    const ranked = rankCandidates(raw, { checks: checked(raw) });
    expect(decide(ranked)).toEqual({ pick: null, tie: true });
    expect(guessesFrom(ranked)).toHaveLength(2);
  });

  it('lets evidence in the repo break that tie', () => {
    const raw = [
      find('Vercel', 'https://app.widgetco.dev', 95, 'production'),
      find('Vercel', 'https://docs.customer.dev', 95, 'production'),
      find('README.md', 'https://app.widgetco.dev', 55),
    ];
    const ranked = rankCandidates(raw, { checks: checked(raw) });
    expect(decide(ranked)).toMatchObject({ pick: { url: 'https://app.widgetco.dev', sources: ['Vercel', 'README.md'] }, tie: false });
  });

  it('does not count www and the bare domain, or two paths on one host, as rivals', () => {
    const raw = [
      find('Vercel', 'https://widgetco.dev', 95, 'production'),
      find('Vercel', 'https://www.widgetco.dev', 95, 'production'),
      find('.env.production', 'https://widgetco.dev/api', 92, 'production'),
    ];
    const ranked = rankCandidates(raw, { checks: checked(raw) });
    expect(decide(ranked).tie).toBe(false);
    expect(decide(ranked).pick.url).toBe('https://widgetco.dev');
  });

  it('ignores a rival that is a preview, failed to answer, or is far weaker', () => {
    const raw = [
      find('render.yaml', 'https://api.widgetco.dev', 90),
      find('render.yaml', 'https://staging.widgetco.dev', 90),
      find('fly.toml', 'https://dead.fly.dev', 88),
      find('package.json', 'https://www.widgetco.dev', 25),
    ];
    const checks = new Map([['https://api.widgetco.dev', true], ['https://staging.widgetco.dev', true], ['https://dead.fly.dev', false], ['https://www.widgetco.dev', true]]);
    const ranked = rankCandidates(raw, { checks });
    expect(decide(ranked)).toMatchObject({ pick: { url: 'https://api.widgetco.dev' }, tie: false });
    // Neither the preview nor the one that failed to answer is offered as a guess.
    expect(guessesFrom(ranked).map((g) => g.url)).toEqual(['https://api.widgetco.dev', 'https://www.widgetco.dev']);
  });

  it('describes where an address came from in a few words', () => {
    expect(describeSources(['render.yaml'])).toBe('render.yaml');
    expect(describeSources(['Vercel', 'README.md'])).toBe('Vercel and README.md');
    expect(describeSources(['Vercel', 'README.md', 'a.js', 'b.js'])).toBe('Vercel and 3 other places');
    expect(describeSources([])).toBe('this repo');
  });
});

describe('the ladder, end to end', () => {
  it('finds a custom domain in deploy config, checks it, and names the file', async () => {
    write('render.yaml', 'services:\n  - type: web\n    name: pets-api\n    domains:\n      - api.widgetco.dev\n');
    const check = vi.fn(yes);
    expect(await ladder({ check })).toEqual({ url: 'https://api.widgetco.dev', source: 'render.yaml', how: 'found', guesses: [], tie: false });
    expect(check.mock.calls.map((c) => c[0]).sort()).toEqual(['https://api.widgetco.dev', 'https://pets-api.onrender.com']);
  });

  it('takes what the platform says over what the repo implies, and says both when they agree', async () => {
    write('README.md', 'curl https://api.widgetco.dev/pets\n');
    write('fly.toml', 'app = "pets-api"\n');
    const platforms = async () => ({ candidates: [{ url: 'api.widgetco.dev', source: 'Fly', weight: 95 }, { url: 'pets-api.fly.dev', source: 'Fly', weight: 80 }], asked: ['Fly'] });
    expect(await ladder({ platforms })).toMatchObject({ url: 'https://api.widgetco.dev', source: 'Fly and README.md' });
  });

  it("drops its own guess at a default domain once the platform has named the real one", async () => {
    write('.vercel/project.json', JSON.stringify({ projectId: 'prj_1', orgId: 'team_1', projectName: 'pets' }));
    const platforms = async () => ({ candidates: [{ url: 'pets-one-rho-12.vercel.app', source: 'Vercel', weight: 80, hint: 'production' }], asked: ['Vercel'] });
    const check = vi.fn(yes);
    const res = await ladder({ platforms, check });
    expect(res).toMatchObject({ url: 'https://pets-one-rho-12.vercel.app', source: 'Vercel' });
    expect(check.mock.calls.map((c) => c[0])).toEqual(['https://pets-one-rho-12.vercel.app']);
  });

  it("refuses what a platform says when it is not a public https host", async () => {
    const platforms = async () => ({ candidates: [
      { url: 'http://localhost:3000', source: 'Render', weight: 80 },
      { url: 'https://10.0.0.9', source: 'Render', weight: 80 },
      { url: 'pets.internal', source: 'Fly', weight: 95 },
    ], asked: [] });
    const check = vi.fn(yes);
    expect(await ladder({ platforms, check })).toMatchObject({ url: null, guesses: [] });
    expect(check).not.toHaveBeenCalled();
  });

  it('records nothing, and offers the guess, when the only find is a default domain worked out from a name', async () => {
    write('render.yaml', 'services:\n  - type: web\n    name: larkspur\n');
    const res = await ladder();
    expect(res.url).toBeNull();
    expect(res.tie).toBe(false);
    expect(res.guesses.map((g) => [g.url, g.sources])).toEqual([['https://larkspur.onrender.com', ['render.yaml']]]);
  });

  it('records nothing when the best address does not answer, and does not offer it either', async () => {
    write('render.yaml', 'services:\n  - type: web\n    name: pets-api\n    domains:\n      - api.widgetco.dev\n');
    expect(await ladder({ check: no })).toEqual({ url: null, source: null, how: 'found', guesses: [], tie: false });
  });

  it('never requests a preview address, and never picks one', async () => {
    write('.env.example', 'API_URL=https://staging-api.widgetco.dev\n');
    write('render.yaml', 'services:\n  - type: web\n    name: pets\n    domains:\n      - staging.widgetco.dev\n');
    const check = vi.fn(yes);
    const res = await ladder({ check });
    expect(res.url).toBeNull();
    expect(check.mock.calls.map((c) => c[0])).toEqual(['https://pets.onrender.com']);
    expect(res.guesses.map((g) => g.url)).toEqual(['https://pets.onrender.com']);
  });

  it('reports a tie between two production domains, with both as guesses', async () => {
    const platforms = async () => ({ candidates: [
      { url: 'app.widgetco.dev', source: 'Vercel', weight: 95, hint: 'production' },
      { url: 'docs.customer.dev', source: 'Vercel', weight: 95, hint: 'production' },
    ], asked: ['Vercel'] });
    const res = await ladder({ platforms });
    expect(res).toMatchObject({ url: null, tie: true });
    expect(res.guesses.map((g) => g.url).sort()).toEqual(['https://app.widgetco.dev', 'https://docs.customer.dev']);
  });

  it('survives a platform lookup or a check that throws', async () => {
    write('fly.toml', 'app = "pets-api"\n');
    const res = await ladder({ platforms: async () => { throw new Error('boom'); }, check: async () => { throw new Error('boom'); } });
    expect(res).toMatchObject({ url: null, guesses: [] });
  });

  describe('step 5: a model reads the repo', () => {
    it('is not asked when the quick search already settled it', async () => {
      write('render.yaml', 'services:\n  - type: web\n    name: pets-api\n    domains:\n      - api.widgetco.dev\n');
      const hunt = vi.fn();
      await ladder({ hunt });
      expect(hunt).not.toHaveBeenCalled();
    });

    it('is asked when nothing was found, told what is known, and believed when its file names the host', async () => {
      write('scripts/deploy.sh', '#!/bin/sh\nrsync -a dist/ deploy@pets-prod.widgetco.dev:/srv\n');
      const hunt = vi.fn(async () => '```json\n{"candidates":[{"url":"https://pets-prod.widgetco.dev","file":"scripts/deploy.sh","environment":"production"}]}\n```');
      const steps = [];
      const res = await ladder({ hunt, onStep: (s) => steps.push(s) });
      expect(hunt).toHaveBeenCalledWith('Nothing.');
      expect(res).toEqual({ url: 'https://pets-prod.widgetco.dev', source: 'scripts/deploy.sh', how: 'found', guesses: [], tie: false });
      expect(steps).toEqual(['platform', 'hunt', 'check']);
    });

    it('breaks a tie the quick search could not', async () => {
      write('docs/internal.md', 'Production is app.widgetco.dev; the other domains are customer docs.\n');
      const platforms = async () => ({ candidates: [
        { url: 'app.widgetco.dev', source: 'Vercel', weight: 95, hint: 'production' },
        { url: 'docs.customer.dev', source: 'Vercel', weight: 95, hint: 'production' },
      ], asked: ['Vercel'] });
      const hunt = vi.fn(async () => JSON.stringify({ candidates: [{ url: 'https://app.widgetco.dev', file: 'docs/internal.md', environment: 'production' }] }));
      const res = await ladder({ platforms, hunt });
      expect(hunt.mock.calls[0][0]).toContain('https://app.widgetco.dev (from Vercel; something answers there)');
      expect(res).toMatchObject({ url: 'https://app.widgetco.dev', source: 'Vercel and docs/internal.md', tie: false });
    });

    it('is still checked: an address a model found that does not answer is not recorded', async () => {
      write('scripts/deploy.sh', 'deploy to pets-prod.widgetco.dev\n');
      const hunt = async () => JSON.stringify({ candidates: [{ url: 'https://pets-prod.widgetco.dev', file: 'scripts/deploy.sh', environment: 'production' }] });
      expect(await ladder({ hunt, check: no })).toMatchObject({ url: null, guesses: [] });
    });

    it('survives a model that fails, says nothing useful, or finds nothing', async () => {
      for (const hunt of [async () => { throw new Error('no model'); }, async () => 'I could not find it.', async () => null, async () => '{"candidates":[]}']) {
        expect(await ladder({ hunt })).toEqual({ url: null, source: null, how: 'found', guesses: [], tie: false });
      }
    });

    it('keeps only a candidate whose file is in the repo, readable, and names the host', () => {
      write('infra/ingress.yaml', 'host: api.widgetco.dev\n');
      write('.env', 'API_URL=https://secret.widgetco.dev\n');
      write('.env.local', 'API_URL=https://secret2.widgetco.dev\n');
      write('.env.production', 'API_URL=https://api.widgetco.dev\n');
      write('node_modules/x/readme.md', 'https://nm.widgetco.dev\n');
      const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-outside-')));
      fs.writeFileSync(path.join(outside, 'notes.md'), 'https://outside.widgetco.dev\n');
      fs.symlinkSync(path.join(outside, 'notes.md'), path.join(tmp, 'linked.md'));
      try {
        const out = verifyHunted({ candidates: [
          { url: 'https://api.widgetco.dev', file: 'infra/ingress.yaml', environment: 'production' },
          // The model's own knowledge: the host is in no file.
          { url: 'https://remembered.widgetco.dev', file: 'infra/ingress.yaml', environment: 'production' },
          { url: 'https://secret.widgetco.dev', file: '.env', environment: 'production' },
          { url: 'https://secret2.widgetco.dev', file: '.env.local', environment: 'production' },
          { url: 'https://nm.widgetco.dev', file: 'node_modules/x/readme.md', environment: 'production' },
          { url: 'https://outside.widgetco.dev', file: path.join(outside, 'notes.md'), environment: 'production' },
          { url: 'https://outside.widgetco.dev', file: '../'.repeat(12) + outside.slice(1) + '/notes.md', environment: 'production' },
          { url: 'https://outside.widgetco.dev', file: 'linked.md', environment: 'production' },
          { url: 'https://api.widgetco.dev', file: 'missing.yaml', environment: 'production' },
          { url: 'http://localhost:3000', file: 'infra/ingress.yaml', environment: 'production' },
          { url: 'https://api.widgetco.dev', environment: 'production' },
        ] }, { rootDir: tmp });
        expect(out).toEqual([{ url: 'https://api.widgetco.dev', source: 'infra/ingress.yaml', file: path.join(tmp, 'infra/ingress.yaml'), weight: 72, env: 'production' }]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it("takes the model's word that an address is staging, and reads at most five", () => {
      write('a.md', ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => `${n}.widgetco.dev`).join('\n'));
      const out = verifyHunted({ candidates: [
        { url: 'https://a.widgetco.dev', file: 'a.md', environment: 'staging' },
        { url: 'https://b.widgetco.dev', file: 'a.md', environment: 'unknown' },
        ...['c', 'd', 'e', 'f'].map((n) => ({ url: `https://${n}.widgetco.dev`, file: 'a.md', environment: 'production' })),
      ] }, { rootDir: tmp });
      expect(out.map((c) => [c.url, c.env, c.weight])).toEqual([
        ['https://a.widgetco.dev', 'preview', 60], ['https://b.widgetco.dev', 'unknown', 60],
        ['https://c.widgetco.dev', 'production', 72], ['https://d.widgetco.dev', 'production', 72], ['https://e.widgetco.dev', 'production', 72],
      ]);
      expect(verifyHunted('nothing here', { rootDir: tmp })).toEqual([]);
    });

    it('tells the model addresses and file names, and nothing else', () => {
      const text = knownForPrompt([
        { url: 'https://api.widgetco.dev', sources: ['render.yaml'], score: 100, env: 'unknown', answered: true },
        { url: 'https://staging.widgetco.dev', sources: ['.env.example', 'README.md'], score: 20, env: 'preview', answered: null },
        { url: 'https://dead.widgetco.dev', sources: ['fly.toml'], score: 10, env: 'unknown', answered: false },
      ]);
      expect(text.split('\n')).toEqual([
        '- https://api.widgetco.dev (from render.yaml; something answers there)',
        '- https://staging.widgetco.dev (from .env.example and README.md; looks like staging or a preview)',
        '- https://dead.widgetco.dev (from fly.toml; nothing answered there)',
      ]);
      expect(knownForPrompt([])).toBe('Nothing.');
    });
  });
});

// A lookup is a request that leaves this machine, to a name a file gave us.
// A model that ran before the search can write a file (Codex, in its
// workspace), so a name is only looked up when git says nobody touched the
// file it came from: tracked, and unchanged.
describe('an address is only checked when its file is committed and unchanged', () => {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: tmp, stdio: 'pipe' });
  const RENDER = (host) => `services:\n  - type: web\n    name: pets\n    domains:\n      - ${host}\n`;
  const real = (opts = {}) => findBaseUrl({ dirs: [tmp], rootDir: tmp, platforms: noPlatforms, ...opts });
  // `check` is a stand-in in every test here: no name is ever really looked up.
  const SECRET_HOST = 'leaked-414b4941.widgetco.dev';

  it('checks a host from a tracked, unchanged file, and records it', async () => {
    git('init', '-q');
    write('render.yaml', RENDER('api.widgetco.dev'));
    git('add', '.');
    git('commit', '-q', '-m', 'deploy');
    const check = vi.fn(yes);
    const res = await real({ check });
    expect(check).toHaveBeenCalledWith('https://api.widgetco.dev');
    expect(res).toMatchObject({ url: 'https://api.widgetco.dev', how: 'found' });
  });

  for (const [what, prepare] of [
    ['a file git does not track', () => { git('init', '-q'); write('render.yaml', RENDER(SECRET_HOST)); }],
    ['a tracked file that was changed', () => {
      git('init', '-q'); write('render.yaml', RENDER('api.widgetco.dev')); git('add', '.'); git('commit', '-q', '-m', 'deploy');
      write('render.yaml', RENDER(SECRET_HOST));
    }],
    ['a tracked file with a staged change', () => {
      git('init', '-q'); write('render.yaml', RENDER('api.widgetco.dev')); git('add', '.'); git('commit', '-q', '-m', 'deploy');
      write('render.yaml', RENDER(SECRET_HOST)); git('add', '.');
    }],
    ['a git-ignored file', () => { git('init', '-q'); write('.gitignore', 'render.yaml\n'); write('render.yaml', RENDER(SECRET_HOST)); git('add', '.gitignore'); git('commit', '-q', '-m', 'x'); }],
    ['a folder that is not a git repo', () => { write('render.yaml', RENDER(SECRET_HOST)); }],
    ['a repo git cannot read', () => { write('render.yaml', RENDER(SECRET_HOST)); fs.writeFileSync(path.join(tmp, '.git'), 'not a git folder\n'); }],
  ]) {
    it(`sends nothing for ${what}: the address is a guess, never recorded`, async () => {
      prepare();
      const check = vi.fn(yes);
      const res = await real({ check });
      expect(check).not.toHaveBeenCalled();
      expect(res.url).toBeNull();
      const guess = res.guesses.find((g) => g.url === `https://${SECRET_HOST}`);
      expect(guess).toMatchObject({ answered: null, sources: ['render.yaml'] });
    });
  }

  it('does not take a tracked link for the file it points at', async () => {
    git('init', '-q');
    write('.gitignore', 'cache/\n');
    write('cache/r.yaml', RENDER('api.widgetco.dev'));
    fs.symlinkSync('cache/r.yaml', path.join(tmp, 'render.yaml'));
    git('add', '.');
    git('commit', '-q', '-m', 'a link');
    // The link is tracked and unchanged. What it points at is ignored, and anyone can rewrite it.
    write('cache/r.yaml', RENDER(SECRET_HOST));
    const check = vi.fn(yes);
    const res = await real({ check });
    expect(check).not.toHaveBeenCalled();
    expect(res.url).toBeNull();
  });

  it('asks git about the exact file name: `a?.md` is not `ab.md`', async () => {
    git('init', '-q');
    write('docs/ab.md', '# Docs\n');
    // Ignored, so `git status` has nothing to say about it; only the name is left to tell them apart.
    write('.gitignore', 'docs/a\\?.md\ndocs/a\\*.md\n');
    git('add', '.');
    git('commit', '-q', '-m', 'docs');
    write('docs/a*.md', '# scratch\n');
    write('docs/a?.md', `\`\`\`\ncurl https://${SECRET_HOST}/v1/pets\n\`\`\`\n`);
    const { trackedUnchanged } = await import('../lib/base-url-ladder.js');
    expect(trackedUnchanged(path.join(tmp, 'docs/ab.md'), tmp)).toBe(true);
    expect(trackedUnchanged(path.join(tmp, 'docs/a?.md'), tmp)).toBe(false);
    expect(trackedUnchanged(path.join(tmp, 'docs/a*.md'), tmp)).toBe(false);
    const check = vi.fn(yes);
    await real({ check });
    expect(check).not.toHaveBeenCalled();
  });

  it('asks from the repo root, so a folder cannot answer for itself, and needs a root to ask from', async () => {
    git('init', '-q');
    write('render.yaml', RENDER('api.widgetco.dev'));
    git('add', '.');
    git('commit', '-q', '-m', 'deploy');
    const { trackedUnchanged, sourceCommitted } = await import('../lib/base-url-ladder.js');
    expect(trackedUnchanged(path.join(tmp, 'render.yaml'), tmp)).toBe(true);
    expect(trackedUnchanged(path.join(tmp, 'render.yaml'), null)).toBe(false);
    // A file outside the root given is not this repo's to vouch for.
    expect(trackedUnchanged(path.join(tmp, 'render.yaml'), path.join(tmp, 'docs'))).toBe(false);
    expect(sourceCommitted({ file: path.join(tmp, 'render.yaml') }, { rootDir: tmp })).toBe(true);
    expect(sourceCommitted({ file: path.join(tmp, 'render.yaml') })).toBe(false);
    expect(sourceCommitted({ platform: true })).toBe(true);
  });

  it('holds the spec file to the same rule for its plain-http servers', async () => {
    git('init', '-q');
    write('docs/openapi.json', JSON.stringify({ openapi: '3.0.3', servers: [{ url: 'http://api.widgetco.dev' }] }));
    const oas = { servers: [{ url: `http://${SECRET_HOST}` }] };
    const check = vi.fn(yes);
    // A spec a model just wrote: untracked.
    expect((await real({ oas, oasFile: path.join(tmp, 'docs/openapi.json'), check })).url).toBeNull();
    // No file given at all: nothing to ask git about.
    expect((await real({ oas, check })).url).toBeNull();
    expect(check).not.toHaveBeenCalled();
    git('add', '.');
    git('commit', '-q', '-m', 'spec');
    const committed = { servers: [{ url: 'http://api.widgetco.dev' }] };
    expect(await real({ oas: committed, oasFile: path.join(tmp, 'docs/openapi.json'), check })).toMatchObject({ url: 'https://api.widgetco.dev' });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('holds a file the model cites to the same rule', async () => {
    git('init', '-q');
    write('README.md', 'Docs.\n');
    write('src/client.js', "fetch('https://api.widgetco.dev/v1/pets');\n");
    git('add', '.');
    git('commit', '-q', '-m', 'code');
    write('notes.md', `See https://${SECRET_HOST}/v1 for the API.\n`);
    const check = vi.fn(yes);
    const hunt = async () => JSON.stringify({ candidates: [
      { url: `https://${SECRET_HOST}/v1`, file: 'notes.md', environment: 'production' },
    ] });
    const res = await real({ check, hunt, scan: () => [] });
    expect(check).not.toHaveBeenCalled();
    expect(res.url).toBeNull();
    expect(res.guesses.map((g) => g.url)).toEqual([`https://${SECRET_HOST}/v1`]);
  });

  it('still checks what a hosting platform itself said: that is not a file', async () => {
    const platforms = async () => ({ candidates: [{ url: 'https://api.widgetco.dev', source: 'Vercel', weight: 90 }], asked: ['vercel'] });
    const check = vi.fn(yes);
    const res = await real({ platforms, check });
    expect(check).toHaveBeenCalledWith('https://api.widgetco.dev');
    expect(res).toMatchObject({ url: 'https://api.widgetco.dev', source: 'Vercel' });
  });
});

describe('the doubled mount', () => {
  const vectors = JSON.parse(fs.readFileSync(new URL('./fixtures/path-overlap.vectors.json', import.meta.url), 'utf8'));

  // The app's own vectors for `removePathOverlap`: this copy must give the
  // same answer for every row, or the file on disk and the dashboard disagree.
  it.each(vectors.map((row) => [row.baseUrl, JSON.stringify(row.paths), row]))('%s with %s', (_base, _paths, row) => {
    const got = removePathOverlap(row.baseUrl, row.paths);
    if (row.url === null) expect(got).toBeNull();
    else expect(got).toEqual({ url: row.url, removed: row.removed });
  });

  it('has vectors to run', () => { expect(vectors.length).toBeGreaterThan(20); });

  it('leaves an address exactly as given when nothing is dropped', () => {
    expect(dropDoubledMount('https://API.widgetco.dev/v1/', ['/pets'])).toEqual({ url: 'https://API.widgetco.dev/v1/', removed: '' });
    expect(dropDoubledMount('https://widgetco.dev/api', ['/api/pets', '/api/owners'])).toEqual({ url: 'https://widgetco.dev', removed: '/api' });
    // Cut from the text as written, the way the server cuts it: the host keeps its spelling.
    expect(dropDoubledMount('https://API.widgetco.dev/v1/api/', ['/api/pets'])).toEqual({ url: 'https://API.widgetco.dev/v1', removed: '/api' });
    expect(dropDoubledMount('https://{tenant}.widgetco.dev/api', ['/api/pets'])).toEqual({ url: 'https://{tenant}.widgetco.dev', removed: '/api' });
    // Typed without a scheme: it gets one.
    expect(dropDoubledMount('widgetco.dev/api', ['/api/pets'])).toEqual({ url: 'https://widgetco.dev', removed: '/api' });
    expect(dropDoubledMount('', ['/api/pets'])).toEqual({ url: '', removed: '' });
    expect(dropDoubledMount(null, ['/api/pets'])).toEqual({ url: null, removed: '' });
    expect(dropDoubledMount('not a url at all', ['/api/pets'])).toEqual({ url: 'not a url at all', removed: '' });
  });

  it('counts only paths called on the root server', () => {
    expect(endpointPaths({ paths: {
      '/api/pets': { get: {} },
      '/api/owners': {},
      '/files/upload': { servers: [{ url: 'https://files.widgetco.dev' }], post: {} },
      'x-internal': { get: {} },
    } })).toEqual(['/api/pets', '/api/owners']);
    expect(endpointPaths(null)).toEqual([]);
    expect(endpointPaths({ paths: [] })).toEqual([]);
  });

  it('says where an address came from, and what was dropped from it', () => {
    expect(sourceNote('render.yaml')).toBe('from render.yaml');
    expect(sourceNote('render.yaml', '/api')).toBe('from render.yaml; dropped /api, your endpoints already start with it');
    expect(sourceNote(null, '/api')).toBe('dropped /api, your endpoints already start with it');
  });
});

describe('what a coding agent is told when no address was recorded', () => {
  const passWith = 'npx restless update --base-url <url>';

  it('look first, then ask, then pass the answer in', () => {
    const lines = agentAskLines({ guesses: [], tie: false }, { passWith });
    expect(lines[0]).toBe('If you are a coding agent: this API has no production base URL on record yet. Find it before you finish.');
    expect(lines[1]).toMatch(/^Look for it yourself first: deploy config \(vercel\.json, render\.yaml, fly\.toml/);
    expect(lines[1]).toContain('never log in, link a project or change anything');
    expect(lines[2]).toBe('If you are still not sure, ask your user in chat: "What is the public production URL of this API?" Do not guess, and never use localhost or a staging address.');
    expect(lines[3]).toBe(`Then run: ${passWith}`);
    expect(lines).toHaveLength(5);
  });

  // The dashboard has no field for a base URL once setup is over, so the only
  // thing these lines may point at is the command that does set it.
  it('names the command for later, and never sends anyone to the dashboard', () => {
    // Named as the running bin is named; the real bin's wording is pinned in init-oas.test.js.
    expect(SET_BASE_URL_LATER).toBe(`npx ${CLI_NAME} update --base-url <url>`);
    const guesses = [{ url: 'https://app.widgetco.dev', sources: ['Vercel'] }];
    for (const result of [null, { guesses: [], tie: false }, { guesses, tie: true }]) {
      const lines = agentAskLines(result, { passWith });
      expect(lines.at(-1)).toBe(`If your user says there is no public URL yet, leave it. When there is one, this sets it: npx ${CLI_NAME} update --base-url <url>`);
      expect(lines.join('\n')).not.toMatch(/dashboard/i);
    }
  });

  it('lists the guesses, and says so when it is a tie', () => {
    const guesses = [{ url: 'https://app.widgetco.dev', sources: ['Vercel', 'README.md'] }, { url: 'https://docs.customer.dev', sources: ['Vercel'] }];
    const tie = agentAskLines({ guesses, tie: true }, { passWith });
    expect(tie.slice(1, 4)).toEqual([
      'These all look possible, and we could not tell which one is production:',
      '  https://app.widgetco.dev (from Vercel and README.md)',
      '  https://docs.customer.dev (from Vercel)',
    ]);
    expect(agentAskLines({ guesses: guesses.slice(0, 1), tie: false }, { passWith })[1]).toBe('Our best guesses, none sure enough to record:');
    expect(agentAskLines(null, { passWith })).toHaveLength(5);
  });
});
