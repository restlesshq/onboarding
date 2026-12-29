import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { moreTestUrls } from '../steps/init-token.js';
import { buildCurl, candidateUrl, findTestCandidates } from '../lib/test-endpoint.js';

const get = (extra = {}) => ({ get: { responses: { 200: { description: 'ok' } }, ...extra } });
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'integer' } };

// Which requests a passing `verify` adds for a setup that began on the
// dashboard. The command-level behavior is in init-token.test.js.
describe('the extra requests of a passing verify', () => {
  let dir;
  const repo = (paths, { projectId = 'p1', oasFile = 'openapi.json' } = {}) => {
    fs.mkdirSync(path.join(dir, '.restless'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'openapi.json'), JSON.stringify({ openapi: '3.0.3', info: { title: 'T', version: '1' }, paths }));
    fs.writeFileSync(path.join(dir, '.restless', 'settings.json'), JSON.stringify({
      apis: [{ name: 'T', rootDir: '.', ...(oasFile && { oasFile }), ...(projectId && { projectId }) }],
    }));
  };
  beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-verify-'))); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const LOCAL = 'http://localhost:4000';

  it('are two safe GETs from the spec, other than the one verify just sent', () => {
    repo({
      '/pets': get(),
      '/owners': { ...get(), post: { responses: { 201: { description: 'made' } } } },
      '/health': get(),
      '/admin/stats': get(),
      '/internal/jobs': get(),
      '/old': get({ deprecated: true }),
      '/pets/{id}': { ...get({ parameters: [idParam] }), delete: { responses: { 204: { description: 'gone' } } } },
    });
    expect(moreTestUrls(dir, LOCAL, `${LOCAL}/pets`)).toEqual([`${LOCAL}/health`, `${LOCAL}/owners`]);
    // The verified path is the only thing skipped, with or without a query string.
    expect(moreTestUrls(dir, LOCAL, `${LOCAL}/health?deep=1`)).toEqual([`${LOCAL}/pets`, `${LOCAL}/owners`]);
  });

  it('fill a declared path parameter in, and leave out a path whose parameter was never declared', () => {
    repo({ '/pets': get(), '/pets/{id}': get({ parameters: [idParam] }), '/owners/{ownerId}': get() });
    expect(moreTestUrls(dir, LOCAL, `${LOCAL}/pets`)).toEqual([`${LOCAL}/pets/1`]);
  });

  it('keep the base URL\'s mount prefix', () => {
    repo({ '/pets': get(), '/owners': get() });
    expect(moreTestUrls(dir, `${LOCAL}/v1`, `${LOCAL}/v1/pets`)).toEqual([`${LOCAL}/v1/owners`]);
  });

  it('go to this machine only: verify --url may name any server', () => {
    repo({ '/pets': get(), '/owners': get(), '/health': get() });
    for (const base of ['https://staging.example.com', 'http://10.0.0.5:3000', 'http://example.com']) {
      expect(moreTestUrls(dir, base, `${base}/pets`)).toEqual([]);
    }
    for (const base of ['http://127.0.0.1:3000', 'http://[::1]:3000', 'http://api.localhost:3000']) {
      expect(moreTestUrls(dir, base, `${base}/pets`)).toHaveLength(2);
    }
  });

  // The spec is a file in the repo: cloned, contributed, or written by a
  // model. Its path keys are glued onto the base URL, so one that doesn't
  // start with a slash can rewrite the host.
  it('never follow a path in the spec to another host', () => {
    repo({
      '@attacker.example/x': get(),
      '.attacker.example/x': get(),
      ':9999/x': get(),
      '//attacker.example/x': get(),
      '/pets': get(),
      '/owners': get(),
    });
    for (const base of ['http://localhost:3000', 'http://localhost', 'http://127.0.0.1:3000']) {
      const urls = moreTestUrls(dir, base, `${base}/pets`);
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) {
        expect(new URL(url).origin).toBe(new URL(base).origin);
        expect(url).not.toContain('attacker');
      }
    }
    // With nothing but hostile keys there is nothing to send.
    repo({ '@attacker.example/x': get(), '.attacker.example/x': get(), ':9999/x': get() });
    expect(moreTestUrls(dir, 'http://localhost', 'http://localhost/pets')).toEqual([]);
    expect(moreTestUrls(dir, 'http://localhost:3000', 'http://localhost:3000/pets')).toEqual([]);
  });

  it('are none when there is no registered spec to pick them from, or it cannot be read', () => {
    expect(moreTestUrls(dir, LOCAL, `${LOCAL}/pets`)).toEqual([]);
    repo({ '/pets': get(), '/owners': get() }, { projectId: null });
    expect(moreTestUrls(dir, LOCAL, `${LOCAL}/pets`)).toEqual([]);
    repo({ '/pets': get(), '/owners': get() }, { oasFile: null });
    expect(moreTestUrls(dir, LOCAL, `${LOCAL}/pets`)).toEqual([]);
    repo({ '/pets': get(), '/owners': get() });
    fs.writeFileSync(path.join(dir, 'openapi.json'), '{ not json');
    expect(moreTestUrls(dir, LOCAL, `${LOCAL}/pets`)).toEqual([]);
    expect(moreTestUrls(dir, 'not a url', 'not a url')).toEqual([]);
  });
});

// `candidateUrl` was lifted out of `buildCurl`, which the guided flow's test
// step uses: its output must be what it always was.
describe('the curl the guided test step sends', () => {
  const oas = {
    paths: {
      '/pets/{id}': get({ parameters: [idParam, { name: 'expand', in: 'query', required: true, schema: { type: 'string', enum: ['owner'] } }] }),
      '/pets': { head: { responses: { 200: { description: 'ok' } } } },
    },
  };
  const [head, withParams] = findTestCandidates(oas);

  it('is built from the same URL, parameters filled in', () => {
    expect(candidateUrl(withParams, 'http://localhost:4000/')).toBe('http://localhost:4000/pets/1?expand=owner');
    expect(buildCurl(oas, withParams, 'http://localhost:4000/')).toBe('curl -sS http://localhost:4000/pets/1?expand=owner');
    expect(buildCurl(oas, head, 'http://localhost:4000')).toBe('curl -sS -X HEAD http://localhost:4000/pets');
    expect(buildCurl(oas, head)).toBe('curl -sS -X HEAD http://localhost:3000/pets');
  });
});
