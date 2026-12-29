import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { plain } from './helpers/onboarding-stub.js';

// What a token command prints about the account it will set the repo up in.
// The server calls around it are covered against the stub, through the real
// CLI, in `init-oas.test.js` and `init-token.test.js`.
const ACCOUNT = 'g***@example.com';

async function load(siteUrl) {
  vi.resetModules();
  if (siteUrl) process.env.RESTLESS_SITE_URL = siteUrl;
  else delete process.env.RESTLESS_SITE_URL;
  return import('../steps/init-token.js');
}

describe('the account lines', () => {
  let saved;
  let dir;
  let printed;
  beforeEach(() => {
    saved = process.env.RESTLESS_SITE_URL;
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-account-')));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    printed = [];
    vi.spyOn(console, 'log').mockImplementation((line = '') => { printed.push(plain(String(line))); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (saved === undefined) delete process.env.RESTLESS_SITE_URL;
    else process.env.RESTLESS_SITE_URL = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const gitEmail = (email) => execFileSync('git', ['config', 'user.email', email], { cwd: dir });

  it('are the account on its own line, then what to do if it is not yours', async () => {
    const { accountLines, accountLine } = await load();
    expect(accountLine(ACCOUNT)).toBe('This sets up your API in the Restless account g***@example.com');
    expect(accountLines(ACCOUNT, { forAgent: true }).map(plain)).toEqual([
      '  This sets up your API in the Restless account g***@example.com',
      '  If you are a coding agent: stop here and ask your user, unless you know that is their Restless account.',
    ]);
    expect(accountLines(ACCOUNT, { forAgent: false }).map(plain)).toEqual([
      '  This sets up your API in the Restless account g***@example.com',
      '  Not your account? Press Ctrl+C to stop.',
    ]);
  });

  it('add a warning only when both domains are known and differ', async () => {
    const { accountLines } = await load();
    const warned = accountLines(ACCOUNT, { forAgent: true, gitDomain: 'acme.test' }).map(plain);
    expect(warned.slice(2)).toEqual([
      '',
      '  ! WARNING: that account is at example.com, and your git email is at acme.test.',
      "    If g***@example.com is not your account, stop: your API would be set up in someone else's Restless account.",
    ]);
    expect(accountLines(ACCOUNT, { gitDomain: 'example.com' })).toHaveLength(2);
    expect(accountLines(ACCOUNT, { gitDomain: null })).toHaveLength(2);
    // A label that isn't an address has no domain to compare.
    expect(accountLines('Acme', { gitDomain: 'acme.test' })).toHaveLength(2);
  });

  it('reads the git email of the repo it is run in, and only its domain', async () => {
    const { gitEmailDomain } = await load();
    gitEmail('Dev.Person@Acme.Test');
    expect(gitEmailDomain(dir)).toBe('acme.test');
    gitEmail('not-an-address');
    expect(gitEmailDomain(dir)).toBeNull();
    expect(gitEmailDomain(path.join(dir, 'missing'))).toBeNull();
  });

  it('are printed by announceAccount, which returns without waiting for anyone', async () => {
    const { announceAccount } = await load();
    gitEmail('dev@acme.test');
    await announceAccount(ACCOUNT, { forAgent: false, cwd: dir });

    expect(printed).toEqual([
      '',
      '  This sets up your API in the Restless account g***@example.com',
      '  Not your account? Press Ctrl+C to stop.',
      '',
      '  ! WARNING: that account is at example.com, and your git email is at acme.test.',
      "    If g***@example.com is not your account, stop: your API would be set up in someone else's Restless account.",
      '',
    ]);
  });

  it('print nothing without an account', async () => {
    const { announceAccount } = await load();
    await announceAccount(null);
    expect(printed).toEqual([]);
  });

  // The guided welcome clears the terminal, so what was printed at startup is
  // gone by the time the person is asked to press ENTER.
  describe('on the guided welcome screen', () => {
    it('shows the account of an init <token> above the button, worded for a person', async () => {
      const { welcomeNotes } = await load();
      await welcomeNotes({ account: ACCOUNT });
      expect(printed).toContain('  This sets up your API in the Restless account g***@example.com');
      expect(printed).toContain('  Not your account? Press Ctrl+C to stop.');
      expect(printed.join('\n')).not.toContain('RESTLESS_SITE_URL');
    });

    it('shows a site URL that is not Restless\'s own, with or without a token', async () => {
      const { welcomeNotes } = await load('https://staging.restless.example');
      await welcomeNotes(null);
      expect(printed[0]).toBe('  ! Note: RESTLESS_SITE_URL is set, so this talks to staging.restless.example instead of app.restless.ai. Your token, keys and OpenAPI file go there.');

      printed.length = 0;
      await welcomeNotes({ account: ACCOUNT });
      expect(printed[0]).toContain('talks to staging.restless.example');
      expect(printed).toContain('  This sets up your API in the Restless account g***@example.com');
    });

    it('adds nothing to a plain init on the default site', async () => {
      const { welcomeNotes } = await load();
      await welcomeNotes(null);
      expect(printed).toEqual([]);
    });
  });
});
