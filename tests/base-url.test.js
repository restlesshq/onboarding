import { describe, expect, it } from 'vitest';

import { isPlausibleBaseUrl, checkOasServers, normalize } from '../lib/base-url.js';

describe('isPlausibleBaseUrl', () => {
  it('accepts a real host', () => {
    expect(isPlausibleBaseUrl('https://api.acme-corp.com')).toBe(true);
    expect(isPlausibleBaseUrl('http://staging.foo.io/api')).toBe(true);
  });

  it('rejects the things that show up in configs but are never an API', () => {
    for (const url of [
      'http://localhost:3000',
      'http://127.0.0.1:8080',
      'https://example.com',
      'https://github.com/acme/repo',
      'https://img.shields.io/badge/build-passing',
      'https://spec.openapis.org/oas/v3.0.0',
      'http://api.local',
      'http://backend', // container name, no dot
      'ftp://files.acme.com',
      'not a url',
      '',
      null,
    ]) {
      expect(isPlausibleBaseUrl(url), url).toBe(false);
    }
  });
});

describe('normalize', () => {
  it('drops trailing slashes and trailing punctuation from prose', () => {
    expect(normalize('https://api.acme.com/')).toBe('https://api.acme.com');
    expect(normalize('https://api.acme.com/v1//')).toBe('https://api.acme.com/v1');
    expect(normalize('https://api.acme.com).')).toBe('https://api.acme.com');
  });
});

describe('checkOasServers', () => {
  it('accepts a public URL and normalizes it', () => {
    const r = checkOasServers({ servers: [{ url: 'https://api.example.dev/v1/' }] });
    expect(r).toEqual({ ok: true, url: 'https://api.example.dev/v1' });
  });

  it('accepts relative servers as the honest no-public-URL form', () => {
    expect(checkOasServers({ servers: [{ url: '/v1' }] })).toMatchObject({ ok: true, relative: true });
  });

  it('accepts missing or empty servers', () => {
    expect(checkOasServers({}).ok).toBe(true);
    expect(checkOasServers({ servers: [] }).ok).toBe(true);
    expect(checkOasServers({ servers: [{ url: '' }] }).ok).toBe(true);
  });

  it('rejects localhost, loopback, private IPs, and container hosts', () => {
    for (const url of [
      'http://localhost:3002',
      'http://127.0.0.1:8080',
      'http://0.0.0.0:3000',
      'http://192.168.1.20:3000',
      'http://10.0.0.5',
      'http://172.16.0.2:9000',
      'http://api-container:8080',
      'http://myapp.internal',
    ]) {
      expect(checkOasServers({ servers: [{ url }] }).ok).toBe(false);
    }
  });
});
