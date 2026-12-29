import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { checkSiteUrl, guardSiteUrl, isLoopback } from '../lib/site-url.js';
import { CLI, createWorld, TOKEN } from './helpers/onboarding-stub.js';

// RESTLESS_SITE_URL sends the token, the setup key and the OpenAPI file to
// whatever host it names. It stays, for tests and local development, but it
// is never silent, and never plain http across a network.
describe('checkSiteUrl', () => {
  it('says nothing about the default site', () => {
    expect(checkSiteUrl('https://app.restless.ai')).toEqual({ custom: false, ok: true });
    expect(checkSiteUrl('https://app.restless.ai/')).toEqual({ custom: false, ok: true });
  });

  it('names the host of any other site, in one line', () => {
    for (const [url, host] of [
      ['http://localhost:4099', 'localhost:4099'],
      ['http://127.0.0.1:53124', '127.0.0.1:53124'],
      ['http://[::1]:4099', '[::1]:4099'],
      ['https://staging.restless.example', 'staging.restless.example'],
    ]) {
      const check = checkSiteUrl(url);
      expect(check).toMatchObject({ custom: true, ok: true, host });
      expect(check.notice).toBe(
        `Note: RESTLESS_SITE_URL is set, so this talks to ${host} instead of app.restless.ai. Your token, keys and OpenAPI file go there.`,
      );
      expect(check.notice).not.toContain('\n');
    }
  });

  it('refuses plain http to anything but this machine', () => {
    for (const url of [
      'http://staging.restless.example',
      'http://192.168.1.20:4099',
      'http://10.0.0.5',
      'http://0.0.0.0:4099',
      // Names that only look local.
      'http://localhost.evil.example',
      'http://127.0.0.1.evil.example',
      'http://app.restless.ai',
    ]) {
      const check = checkSiteUrl(url);
      expect(check).toMatchObject({ custom: true, ok: false });
      expect(check.error).toContain('over plain http');
      expect(check.error).toContain(new URL(url).host);
      expect(check.notice).toBeUndefined();
    }
  });

  it('refuses a value that is not an http(s) URL at all', () => {
    for (const url of ['staging.restless.example', 'ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)']) {
      expect(checkSiteUrl(url)).toMatchObject({ custom: true, ok: false, error: expect.stringContaining('not an http(s) URL') });
    }
  });

  it('knows this machine by name and by address', () => {
    for (const host of ['localhost', 'LOCALHOST', 'api.localhost', '127.0.0.1', '127.8.9.10', '::1', '[::1]', 'localhost.']) {
      expect(isLoopback(host)).toBe(true);
    }
    for (const host of ['localhost.example.com', '127.0.0.1.example.com', '128.0.0.1', '0.0.0.0', 'example.com', '', null]) {
      expect(isLoopback(host)).toBe(false);
    }
  });
});

describe('guardSiteUrl', () => {
  const run = (siteUrl) => {
    const write = vi.fn();
    const exit = vi.fn();
    guardSiteUrl({ siteUrl, write, exit });
    return { lines: write.mock.calls.map((c) => c[0]), exit };
  };

  it('prints nothing and carries on for the default site', () => {
    expect(run('https://app.restless.ai')).toMatchObject({ lines: [] });
    expect(run('https://app.restless.ai').exit).not.toHaveBeenCalled();
  });

  it('prints the notice and carries on for a local or https override', () => {
    const local = run('http://localhost:4099');
    expect(local.lines).toHaveLength(1);
    expect(local.lines[0]).toContain('talks to localhost:4099');
    expect(local.exit).not.toHaveBeenCalled();
  });

  it('prints why and exits 1 for plain http to another host', () => {
    const remote = run('http://staging.restless.example');
    expect(remote.lines).toHaveLength(1);
    expect(remote.lines[0]).toContain('Refusing to run');
    expect(remote.exit).toHaveBeenCalledWith(1);
  });
});

describe('the CLI itself', () => {
  let world;
  beforeEach(async () => { world = await createWorld(); });
  afterEach(() => world.close());

  it('says on stderr which site it is talking to, and leaves stdout alone', async () => {
    const res = await world.run(['key', '--json'], { env: { RESTLESS_NONINTERACTIVE: '' } });

    expect(res.status).toBe(0);
    const host = new URL(world.siteUrl).host;
    expect(res.siteNotice).toBe(
      `Note: RESTLESS_SITE_URL is set, so this talks to ${host} instead of app.restless.ai. Your token, keys and OpenAPI file go there.`,
    );
    // The JSON document is still the whole of stdout.
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
  });

  it('refuses to send a token over plain http to another host, before sending anything', async () => {
    for (const args of [['init:oas', TOKEN], ['init', TOKEN], ['key', '--json'], ['login']]) {
      const res = await world.run(args, { env: { RESTLESS_SITE_URL: 'http://staging.restless.example' } });

      expect(res.status).toBe(1);
      expect(res.stderr).toContain('RESTLESS_SITE_URL points at staging.restless.example over plain http');
      expect(res.stderr).toContain('Refusing to run');
      expect(res.stdout).toBe('');
      expect(res.stdout + res.stderr).not.toContain(TOKEN);
    }
    expect(world.calls).toEqual([]);
  });

  it('prints no notice at all without the override', () => {
    const env = { ...process.env, HOME: world.home, RESTLESS_CONFIG_DIR: `${world.home}/.restless`, RESTLESS_DEBUG_DIR: world.debugDir, DO_NOT_TRACK: '1' };
    delete env.RESTLESS_SITE_URL;
    const res = spawnSync(process.execPath, [CLI, 'version'], { env, encoding: 'utf8' });

    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
  });
});
