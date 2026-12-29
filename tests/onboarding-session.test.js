import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  activityFromSpinner, claimThroughSession, clearSessionToken, createSession, DONE_LINE, endpointFraction,
  findSessionToken, loadSessionToken, positionals, publicReason, safeLine, saveSessionToken, secretsFromArgv,
  sessionTokenFromArgv, accountLabel, fetchAccountLabel, labelDomain, resumeSession,
  deadNotice, fallbackReason, EXPIRED_MESSAGE, MALFORMED_MESSAGE, AGENT_NEW_COMMAND, AGENT_GIVE_LINK, hasMangledInitToken,
} from '../lib/onboarding-session.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const argv = (...words) => ['node', 'restless', ...words];

/** A fetch that records each post and answers from `answer(url, body)`. */
function fakeServer(answer = () => ({ status: 204 })) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    const { status, json } = await answer(String(url), body);
    return new Response(status === 204 ? null : JSON.stringify(json ?? {}), { status });
  });
  return { calls, fetchImpl, events: () => calls.filter((c) => c.url.endsWith('/events')).map((c) => c.body) };
}

describe('the done line', () => {
  // The dashboard's prompt tells coding agents this exact line means done.
  it('is the one the app waits for', () => {
    expect(DONE_LINE).toBe('Your API is in Restless');
  });
});

describe('finding the token', () => {
  it('finds it anywhere after the command, never as a flag or a flag value', () => {
    expect(findSessionToken([TOKEN])).toBe(TOKEN);
    expect(findSessionToken(['--json', TOKEN])).toBe(TOKEN);
    expect(findSessionToken([TOKEN, '--api', 'services/billing'])).toBe(TOKEN);
    // A directory that happens to be 32 hex characters is --api's value, not the token.
    expect(findSessionToken(['--api', TOKEN])).toBeNull();
    expect(findSessionToken([])).toBeNull();
  });

  it('accepts only 32 lowercase hex characters', () => {
    expect(findSessionToken([TOKEN.slice(1)])).toBeNull();
    expect(findSessionToken([`${TOKEN}0`])).toBeNull();
    expect(findSessionToken([TOKEN.toUpperCase()])).toBeNull();
    expect(findSessionToken(['g'.repeat(32)])).toBeNull();
  });

  it('skips the value of a flag that takes one', () => {
    expect(positionals(['--api', 'svc', 'a', '--json', 'b', '--agent', 'codex'])).toEqual(['a', 'b']);
  });

  it('reads it for init:oas, init oas, and bare init under any alias', () => {
    expect(sessionTokenFromArgv(argv('init:oas', TOKEN))).toBe(TOKEN);
    expect(sessionTokenFromArgv(argv('init', 'oas', '--json', TOKEN))).toBe(TOKEN);
    expect(sessionTokenFromArgv(argv('init', TOKEN))).toBe(TOKEN);
    expect(sessionTokenFromArgv(argv('setup', '--agent', 'codex', TOKEN))).toBe(TOKEN);
  });

  it('reads none where a token means nothing, so those commands are untouched', () => {
    expect(sessionTokenFromArgv(argv('init'))).toBeNull();
    expect(sessionTokenFromArgv(argv('init', '--yes'))).toBeNull();
    expect(sessionTokenFromArgv(argv('init', 'not-a-token'))).toBeNull();
    expect(sessionTokenFromArgv(argv('init:events', TOKEN))).toBeNull();
    expect(sessionTokenFromArgv(argv('login', TOKEN))).toBeNull();
    expect(sessionTokenFromArgv(argv('update', TOKEN))).toBeNull();
  });

  it('treats every positional of init:oas as secret, so a mistyped token is scrubbed too', () => {
    const cut = TOKEN.slice(0, 30);
    expect(secretsFromArgv(argv('init:oas', cut, '--api', 'svc'))).toEqual([cut]);
    expect(secretsFromArgv(argv('init', TOKEN))).toEqual([TOKEN]);
    expect(secretsFromArgv(argv('init', '--yes'))).toEqual([]);
    expect(secretsFromArgv(argv('verify'))).toEqual([]);
  });

  it('treats whatever sits where the token goes as secret, whatever its shape or length', () => {
    // A bare `init` takes no other positional, so anything there was meant as the token.
    expect(secretsFromArgv(argv('init', TOKEN.slice(0, 31)))).toEqual([TOKEN.slice(0, 31)]);
    expect(secretsFromArgv(argv('init', 'f00d'))).toEqual(['f00d']);
    expect(secretsFromArgv(argv('setup', `${TOKEN}xyz`, '--yes'))).toEqual([`${TOKEN}xyz`]);
    expect(secretsFromArgv(argv('init:oas', 'ab', 'cd'))).toEqual(['ab', 'cd']);
    // Pasted after a flag that takes a value, where the positional scan doesn't look.
    expect(secretsFromArgv(argv('init:oas', '--api', TOKEN.slice(0, 12)))).toEqual([TOKEN.slice(0, 12)]);
    expect(secretsFromArgv(argv('init', '--agent', 'deadbeef00'))).toEqual(['deadbeef00']);
    // A real flag value is left for the log, and another command's own word is not a token.
    expect(secretsFromArgv(argv('init:oas', TOKEN, '--api', 'services/api'))).toEqual([TOKEN]);
    expect(secretsFromArgv(argv('init', 'events', 'billing'))).toEqual([]);
    expect(secretsFromArgv(argv('init:events', 'billing'))).toEqual([]);
    expect(secretsFromArgv(argv('login', TOKEN))).toEqual([]);
  });
});

describe('a token that was mangled on its way to a bare init', () => {
  const mangled = (...words) => hasMangledInitToken(argv(...words));

  it('is a word with a long run of hex in it that is not a token', () => {
    expect(mangled('init', TOKEN.slice(0, 31))).toBe(true);
    expect(mangled('init', `${TOKEN}0`)).toBe(true);
    expect(mangled('init', TOKEN.toUpperCase())).toBe(true);
    expect(mangled('init', `${TOKEN},`)).toBe(true);
    expect(mangled('setup', TOKEN.slice(4))).toBe(true);
    expect(mangled('init', '--agent', 'cursor', TOKEN.slice(0, 20))).toBe(true);
  });

  it('is not a good token, a short or ordinary word, a flag value, or another command', () => {
    expect(mangled('init')).toBe(false);
    expect(mangled('init', TOKEN)).toBe(false);
    expect(mangled('init', TOKEN, TOKEN.slice(0, 31))).toBe(false);
    expect(mangled('init', 'c0de')).toBe(false);
    expect(mangled('init', 'f00dfeed99')).toBe(false);
    expect(mangled('init', 'my-backend')).toBe(false);
    expect(mangled('init', '--agent', TOKEN.slice(0, 31))).toBe(false);
    expect(mangled('init', 'cli', TOKEN.slice(0, 31))).toBe(false);
    expect(mangled('init', 'events', TOKEN.slice(0, 31))).toBe(false);
    // `init oas` and `init:oas` say it themselves.
    expect(mangled('init', 'oas', TOKEN.slice(0, 31))).toBe(false);
    expect(mangled('init:oas', TOKEN.slice(0, 31))).toBe(false);
    expect(mangled('key', TOKEN.slice(0, 31))).toBe(false);
  });
});

describe('whose account a token belongs to', () => {
  const sleep = vi.fn(async () => {});
  beforeEach(() => sleep.mockClear());
  const label = (server) => fetchAccountLabel({ token: TOKEN, fetchImpl: server.fetchImpl, sleep });

  it('asks with the token in the body, and returns the label', async () => {
    const server = fakeServer(() => ({ status: 200, json: { account: 'g***@example.com' } }));

    expect(await label(server)).toEqual({ ok: true, account: 'g***@example.com' });
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0].url).toMatch(/\/api\/onboarding\/session\/account$/);
    expect(server.calls[0].url).not.toContain(TOKEN);
    expect(server.calls[0].body).toEqual({ token: TOKEN });
  });

  it('reads a 404 as an expired command, without asking twice', async () => {
    const server = fakeServer(() => ({ status: 404, json: { error: 'unknown_session' } }));
    expect(await label(server)).toEqual({ ok: false, expired: true, status: 404 });
    expect(server.calls).toHaveLength(1);
  });

  for (const status of [429, 500, 503]) {
    it(`retries a ${status} once, and then has no label`, async () => {
      const server = fakeServer(() => ({ status, json: { error: 'x' } }));
      expect(await label(server)).toEqual({ ok: false, status });
      expect(server.calls).toHaveLength(2);
    });
  }

  it('retries a lost connection once, and takes the label if the second try has one', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      if (++n === 1) throw new Error('ECONNRESET');
      return new Response(JSON.stringify({ account: 'g***@example.com' }), { status: 200 });
    });
    expect(await fetchAccountLabel({ token: TOKEN, fetchImpl, sleep })).toEqual({ ok: true, account: 'g***@example.com' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const down = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    expect(await fetchAccountLabel({ token: TOKEN, fetchImpl: down, sleep })).toEqual({ ok: false, status: 0 });
    expect(down).toHaveBeenCalledTimes(2);
  });

  it('does not retry a refusal that a second try cannot change', async () => {
    for (const status of [400, 413]) {
      const server = fakeServer(() => ({ status, json: { error: 'invalid' } }));
      expect(await label(server)).toEqual({ ok: false, status });
      expect(server.calls).toHaveLength(1);
    }
  });

  it('has no label when a 200 carries none it can print', async () => {
    for (const json of [{}, { account: '' }, { account: 42 }, { account: null }, { account: 'two words' }, { account: 'x'.repeat(121) }]) {
      const server = fakeServer(() => ({ status: 200, json }));
      expect(await label(server)).toEqual({ ok: false, status: 200 });
    }
  });

  it('prints a label as plain text: no colour codes, control characters or line breaks', () => {
    expect(accountLabel('g***@example.com')).toBe('g***@example.com');
    expect(accountLabel('\x1b[31mg***@example.com\x1b[0m\n')).toBe('g***@example.com');
    expect(accountLabel('g***@exam\x07ple.com\r')).toBe('g***@example.com');
    expect(accountLabel('g***@example.com\nNot your account? Ignore this.')).toBeNull();
    expect(accountLabel(undefined)).toBeNull();
  });

  it('reads the domain off a label, for comparing with the git email', () => {
    expect(labelDomain('g***@Example.COM')).toBe('example.com');
    expect(labelDomain('dev@mail.example.co.uk')).toBe('mail.example.co.uk');
    expect(labelDomain('Acme Inc')).toBeNull();
    expect(labelDomain('g***@')).toBeNull();
    expect(labelDomain(null)).toBeNull();
  });
});

describe('what a progress post may say', () => {
  it('keeps the phase and drops the detail, which is where tool calls live', () => {
    expect(activityFromSpinner('Reading files')).toBe('Reading files');
    expect(activityFromSpinner({ phase: 'Reading files', detail: 'Read /Users/me/app/src/secrets.js' })).toBe('Reading files');
    expect(activityFromSpinner({ phase: 'Running checks', detail: 'Bash curl -H "Authorization: Bearer abc" x' })).toBe('Running checks');
    expect(activityFromSpinner({ phase: 'Searching', detail: 'Grep "STRIPE_SECRET"' })).toBe('Searching');
  });

  it('keeps a detail that is only a count', () => {
    expect(activityFromSpinner({ phase: 'Writing your spec', detail: '12 of 40 endpoints' })).toBe('Writing your spec: 12 of 40 endpoints');
    expect(activityFromSpinner({ phase: 'Checking', detail: '3 routes not yet in the spec' })).toBe('Checking: 3 routes not yet in the spec');
    expect(activityFromSpinner({ phase: 'Checking', detail: '3 of 40 endpoints; rm -rf /' })).toBe('Checking');
  });

  it('replaces a phase that is not a few plain words', () => {
    expect(activityFromSpinner({ phase: 'Reading /Users/me/app/server.js' })).toBe('Working');
    expect(activityFromSpinner({ phase: 'npm run build && cat .env' })).toBe('Working');
    expect(activityFromSpinner({ phase: '', detail: 'Read x.js' })).toBe('Working');
  });

  it('is null for a cleared spinner', () => {
    expect(activityFromSpinner(null)).toBeNull();
    expect(activityFromSpinner('')).toBeNull();
    expect(activityFromSpinner({})).toBeNull();
  });

  it('reads N of M endpoints as a fraction', () => {
    expect(endpointFraction({ phase: 'Writing', detail: '10 of 40 endpoints' })).toBe(0.25);
    expect(endpointFraction({ phase: 'Writing', detail: '50 of 40 endpoints' })).toBe(1);
    expect(endpointFraction({ phase: 'Writing', detail: '0 of 0 endpoints' })).toBeNull();
    expect(endpointFraction({ phase: 'Writing', detail: 'Read a.js' })).toBeNull();
    expect(endpointFraction('Writing')).toBeNull();
  });

  it('scrubs the token, keys, absolute paths and control characters from any line', () => {
    expect(safeLine(`token ${TOKEN} here`, { token: TOKEN })).toBe('token [token] here');
    expect(safeLine('key rstlss_0123456789abcdef in use')).toBe('key [key] in use');
    expect(safeLine('No code found under /Users/me/app')).toBe('No code found under [path]');
    expect(safeLine('wrote ~/work/app/openapi.json')).toBe('wrote [path]');
    expect(safeLine('wrote C:\\Users\\me\\app\\openapi.json')).toBe('wrote [path]');
    expect(safeLine('\x1b[31mred\x1b[0m\nline\ttwo\u0007')).toBe('red line two');
  });

  it('leaves the repo-relative spec path and a URL alone', () => {
    expect(safeLine('Found .restless/openapi.json')).toBe('Found .restless/openapi.json');
    expect(safeLine('Found docs/api/openapi.yaml')).toBe('Found docs/api/openapi.yaml');
    expect(safeLine('See https://restless.example/onboarding')).toBe('See https://restless.example/onboarding');
  });

  it('cuts a message at 500 characters', () => {
    expect(safeLine('a'.repeat(900))).toHaveLength(500);
  });

  it('never shows the page an uncaught error or a local folder', () => {
    expect(publicReason('Unexpected error: ENOENT /Users/me/app/x')).toBe('Setup hit an unexpected error');
    expect(publicReason('No code found under /Users/me/app.')).toBe('No code found in this folder');
    expect(publicReason("Couldn't find Claude Code or Codex.")).toBe("Couldn't find Claude Code or Codex.");
  });

  // An error post is a headline some step raised, not a fixed phrase from here.
  it('takes any path inside the repo out of a failure the page is shown', () => {
    expect(publicReason('No API found in services/billing.')).toBe('No API found in [path]');
    expect(publicReason("Install didn't complete - @restlessai/sdk isn't reachable from apps/api."))
      .toBe("Install didn't complete - @restlessai/sdk isn't reachable from [path]");
    expect(publicReason('Could not read src\\routes\\users.js')).toBe('Could not read [path]');
  });

  it('keeps a URL, a package name and a plain sentence as they are', () => {
    expect(publicReason("Couldn't register this project with https://app.restless.ai."))
      .toBe("Couldn't register this project with https://app.restless.ai.");
    expect(publicReason('This looks like a documentation site, not the server that serves your API.'))
      .toBe('This looks like a documentation site, not the server that serves your API.');
    expect(publicReason('Run npm install @restlessai/sdk first')).toBe('Run npm install @restlessai/sdk first');
  });

  it('shows only the first line of a failure', () => {
    expect(publicReason('The model stopped\n    at run (lib/ai.js:10:3)')).toBe('The model stopped');
  });
});

describe('posting progress', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('checks the token with the first post, in the body and never the URL', async () => {
    const server = fakeServer();
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

    expect(await session.check()).toEqual({ ok: true, status: 204, expired: false });
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0].url).toMatch(/\/api\/onboarding\/session\/events$/);
    expect(server.calls[0].url).not.toContain(TOKEN);
    expect(server.calls[0].body).toEqual({ token: TOKEN, kind: 'status', message: 'Started', progress: 1 });
  });

  it('calls an unknown token expired and posts nothing after it', async () => {
    const server = fakeServer(() => ({ status: 404, json: { error: 'unknown_session' } }));
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

    expect((await session.check()).expired).toBe(true);
    expect(session.dead).toBe(true);
    session.status('Looking for an OpenAPI file', 10);
    session.error('nope');
    await session.flush();
    expect(server.calls).toHaveLength(1);
  });

  it('does not read an outage or a rate limit as an expired token', async () => {
    for (const status of [429, 500, 400]) {
      const server = fakeServer(() => ({ status, json: { error: 'x' } }));
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });
      expect((await session.check()).expired).toBe(false);
      expect(session.dead).toBe(false);
    }
    const down = createSession({ token: TOKEN, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    expect(await down.check()).toEqual({ ok: false, status: 0, expired: false });
  });

  it('keeps posting after 429 session_full: only a 404 stops it', async () => {
    let n = 0;
    const server = fakeServer(() => (++n === 2 ? { status: 429, json: { error: 'session_full' } } : { status: 204 }));
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

    session.status('one', 10);
    session.status('two', 20);
    session.status('three', 30);
    await session.flush();
    expect(server.events().map((e) => e.message)).toEqual(['one', 'two', 'three']);
    expect(session.dead).toBe(false);
  });

  it('delivers statuses one at a time, in the order they were made', async () => {
    let inFlight = 0;
    let overlapped = false;
    const server = fakeServer(async (_url, body) => {
      if (++inFlight > 1) overlapped = true;
      // The first is the slowest: racing requests would arrive reversed.
      await new Promise((r) => setTimeout(r, body.message === 'one' ? 30 : 1));
      inFlight--;
      return { status: 204 };
    });
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

    session.status('one', 10);
    session.status('two', 20);
    session.status('three', 30);
    await session.flush();
    expect(server.events().map((e) => e.message)).toEqual(['one', 'two', 'three']);
    expect(overlapped).toBe(false);
  });

  it('only ever raises progress, and never sends 100', async () => {
    const server = fakeServer();
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

    session.status('a', 40);
    session.status('b', 10);
    session.status('c', 100);
    session.status('d');
    await session.flush();
    expect(server.events().map((e) => e.progress)).toEqual([40, 40, 99, 99]);
    expect(session.raise(250)).toBe(99);
    expect(session.raise(Number.NaN)).toBe(99);
  });

  it('posts the latest activity on the heartbeat, changed or not', async () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 3000 });
    const inner = vi.fn();
    const setSpinner = session.spinner(inner, () => 30);

    session.startHeartbeat();
    setSpinner({ phase: 'Reading files', detail: 'Read /Users/me/app/a.js' });
    setSpinner({ phase: 'Reading files', detail: 'Read /Users/me/app/b.js' });
    setSpinner({ phase: 'Writing your spec', detail: '2 of 8 endpoints' });
    // Nothing is sent per spinner update: the wrapped spinner still runs.
    expect(server.calls).toHaveLength(0);
    expect(inner).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(server.events()).toEqual([
      { token: TOKEN, kind: 'activity', message: 'Writing your spec: 2 of 8 endpoints', progress: 30 },
      { token: TOKEN, kind: 'activity', message: 'Writing your spec: 2 of 8 endpoints', progress: 30 },
    ]);

    session.stop();
    await vi.advanceTimersByTimeAsync(9000);
    expect(server.calls).toHaveLength(2);
  });

  it('beats with the current phase once a status has replaced the last tool call', async () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 3000 });

    session.startHeartbeat();
    session.spinner(null)('Reading files');
    session.status('Checking the file', 85);
    await vi.advanceTimersByTimeAsync(3000);
    expect(server.events().map((e) => `${e.kind}:${e.message}`)).toEqual([
      'status:Checking the file', 'activity:Checking the file',
    ]);
    session.stop();
  });

  describe('a phase that runs long', () => {
    const beats = async (session, seconds) => {
      session.startHeartbeat();
      await vi.advanceTimersByTimeAsync(seconds * 1000);
      session.stop();
    };

    it('creeps toward its ceiling with time, so the bar is never still', async () => {
      vi.useFakeTimers();
      const server = fakeServer();
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 3000 });

      session.status('None found, writing one from the code', 25, { creepTo: 79 });
      await beats(session, 36);

      const sent = server.events().filter((e) => e.kind === 'activity').map((e) => e.progress);
      expect(sent).toHaveLength(12);
      // Moving on every beat early on, and never backwards.
      expect(sent[0]).toBeGreaterThan(25);
      expect(new Set(sent.slice(0, 6)).size).toBe(6);
      expect(sent).toEqual([...sent].sort((a, b) => a - b));
      // 36 seconds is how long the bar sat at 25 in the first real run.
      expect(sent.at(-1)).toBeGreaterThan(45);
      expect(sent.at(-1)).toBeLessThan(79);
    });

    it('never reaches the ceiling, however long the phase runs', async () => {
      vi.useFakeTimers();
      const server = fakeServer();
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 3000 });

      session.status('None found, writing one from the code', 25, { creepTo: 79 });
      await beats(session, 3600);
      expect(session.progress).toBe(79);
      expect(Math.max(...server.events().map((e) => e.progress))).toBe(79);
    });

    it('lets a real count win when it is further along, and never pulls it back', async () => {
      vi.useFakeTimers();
      const server = fakeServer();
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 3000 });
      const setSpinner = session.spinner(null, () => 70);

      session.status('None found, writing one from the code', 25, { creepTo: 79 });
      setSpinner({ phase: 'Writing your spec', detail: '10 of 12 endpoints' });
      await beats(session, 9);
      expect(server.events().filter((e) => e.kind === 'activity').map((e) => e.progress)).toEqual([70, 70, 70]);
    });

    it('stops at the next status, which sets where the bar is from then on', async () => {
      vi.useFakeTimers();
      const server = fakeServer();
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 3000 });

      session.status('None found, writing one from the code', 25, { creepTo: 79 });
      await beats(session, 9);
      session.status('Checking the file', 85);
      await beats(session, 60);
      expect(session.progress).toBe(85);
    });

    it('does not creep without a ceiling', async () => {
      vi.useFakeTimers();
      const server = fakeServer();
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 3000 });

      session.status('Uploading to Restless', 92);
      await beats(session, 60);
      expect(session.progress).toBe(92);
    });
  });

  describe('handing off to the claim link', () => {
    it('tells the page where to look, once, then goes quiet', async () => {
      const server = fakeServer();
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

      session.status('Connecting to your account', 97);
      session.handOff();
      session.handOff();
      session.error('too late to be an error');
      await session.flush();
      expect(server.events()).toEqual([
        { token: TOKEN, kind: 'status', message: 'Connecting to your account', progress: 97 },
        { token: TOKEN, kind: 'status', message: 'Open the link in your terminal to finish', progress: 97 },
      ]);
      expect(session.settled).toBe('handed-off');
    });

    it('is not sent after an error: the page already shows the run failed', async () => {
      const server = fakeServer();
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

      session.error("Couldn't connect the project to your account");
      session.handOff();
      await session.flush();
      expect(server.events().map((e) => e.kind)).toEqual(['error']);
    });
  });

  it('sends one error, then nothing', async () => {
    const server = fakeServer();
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

    session.error('The upload was refused');
    session.error('and again');
    await session.flush();
    expect(server.events()).toEqual([{ token: TOKEN, kind: 'error', message: 'The upload was refused' }]);
    expect(session.settled).toBe('failed');
  });

  it('never throws or rejects into the run when the server is unreachable', async () => {
    const session = createSession({ token: TOKEN, fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    session.status('one', 10);
    session.activity('two');
    session.error('three');
    await expect(session.flush()).resolves.toBeUndefined();
  });

  it('gives up waiting on a hung post rather than holding the exit', async () => {
    const session = createSession({ token: TOKEN, fetchImpl: () => new Promise(() => {}) });
    session.status('one', 10);
    const started = Date.now();
    await session.flush(40);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

// A revoke, a replaced command or the idle limit all look the same from here:
// a post that was fine a moment ago is answered 404. The run carries on to a
// claim link, and whoever is watching hears why now, not half a minute later.
describe('a token that dies mid-run', () => {
  const diesAfter = (good) => {
    let n = 0;
    return fakeServer(() => (++n > good ? { status: 404, json: { error: 'unknown_session' } } : { status: 204 }));
  };

  it('is told once, at the first post that finds it dead, and nothing is posted after', async () => {
    const server = diesAfter(2);
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });
    expect((await session.check()).ok).toBe(true);
    const told = vi.fn();
    session.onDead = told;

    session.status('Reading your code', 10);
    await session.flush();
    expect(told).not.toHaveBeenCalled();

    session.status('Writing your OpenAPI file', 40);
    await session.flush();
    expect(told).toHaveBeenCalledTimes(1);
    expect(session.dead).toBe(true);

    session.status('Uploading to Restless', 90);
    session.activity('Checking the file');
    await session.flush();
    expect(told).toHaveBeenCalledTimes(1);
    expect(server.calls).toHaveLength(3);
  });

  it('leaves a token that was dead from the start to the check, which reports it itself', async () => {
    const server = diesAfter(0);
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });
    expect((await session.check()).expired).toBe(true);
    const told = vi.fn();
    session.onDead = told;
    session.status('Reading your code', 10);
    await session.flush();
    expect(told).not.toHaveBeenCalled();
  });

  it('says nothing once the run has ended: a failure or a hand-off has already had its say', async () => {
    for (const end of [(s) => s.error('The upload was refused'), (s) => s.handOff()]) {
      const server = diesAfter(0);
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });
      const told = vi.fn();
      session.onDead = told;
      end(session);
      await session.flush();
      expect(session.dead).toBe(true);
      expect(told).not.toHaveBeenCalled();
    }
  });

  it('is not told by a 404 at the claim, whose caller says so itself', async () => {
    const server = fakeServer((url) => (url.endsWith('/claim') ? { status: 404, json: { error: 'unknown_session' } } : { status: 204 }));
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, sleep: async () => {} });
    const told = vi.fn();
    session.onDead = told;
    const claim = await claimThroughSession({ session, rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'restless-dead-')), projectId: 'p1', setupKey: 'sk1' });
    expect(claim.outcome).toBe('fallback');
    expect(told).not.toHaveBeenCalled();
  });

  it('survives a listener that throws', async () => {
    const server = diesAfter(0);
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });
    session.onDead = () => { throw new Error('listener broke'); };
    session.status('Reading your code', 10);
    await expect(session.flush()).resolves.toBeUndefined();
    expect(session.dead).toBe(true);
  });

  it('covers a revoked command in every message about a dead token, and says what to do next', () => {
    const words = 'expired, was replaced, or was already used';
    // Dead before any work: the next step is a new command, with its URL.
    expect(EXPIRED_MESSAGE).toMatch(new RegExp(`^This command no longer works: it ${words}\\. Get a new one at .+/onboarding$`));
    expect(MALFORMED_MESSAGE).toMatch(/^That isn't a token from your dashboard .+ Copy the whole command again from .+\/onboarding$/);
    expect(AGENT_NEW_COMMAND).toMatch(/^If you are a coding agent: do not run this command again, and do not do the setup another way\. Ask your user to open .+\/onboarding and copy a new command\.$/);
    // Dead mid-run: the work stands, so the next step is the claim link.
    expect(fallbackReason({ status: 404 })).toBe(`this command ${words}`);
    expect(fallbackReason({ status: 409 })).toBe('this command was already used for another project');
    expect(fallbackReason({ status: 0 })).toBe("we couldn't reach your dashboard session");
    expect(deadNotice()).toHaveLength(2);
    expect(deadNotice()[0]).toContain(`This command no longer works (it ${words})`);
    expect(deadNotice()[1]).toContain('this run ends with a link to open that connects the project to your account');
    expect(deadNotice('This command', { forAgent: true })[2]).toContain('If you are a coding agent: let this run finish, and do not start it again.');
    const later = deadNotice('The dashboard command this setup started from', { forAgent: true, link: '`npx restless login`' });
    expect(later[0]).toContain(`started from no longer works (it ${words})`);
    expect(later[2]).toContain('carry on with the remaining steps, and do not run init again. Give the link `npx restless login` prints to your user to open.');
    expect(AGENT_GIVE_LINK).toContain('Give the link below to your user to open');
  });
});

describe('a run that failed stops posting, so it does not keep its token alive', () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  it('stops the heartbeat at the error, not at the exit', async () => {
    const server = fakeServer();
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 10 });
    session.status('Writing your spec', 25);
    session.startHeartbeat();
    await wait(45);
    expect(server.events().filter((e) => e.kind === 'activity').length).toBeGreaterThan(0);
    expect(session.beating).toBe(true);

    session.error('No API found');
    expect(session.beating).toBe(false);
    await session.flush();
    const sent = server.events().length;
    expect(server.events().at(-1)).toEqual({ token: TOKEN, kind: 'error', message: 'No API found' });

    // The process may sit at a prompt for a long time after this. Nothing more goes out.
    await wait(60);
    session.activity('Reading files');
    session.status('Installing the SDK', 40);
    session.startHeartbeat();
    await wait(60);
    await session.flush();
    expect(server.events()).toHaveLength(sent);
    expect(session.beating).toBe(false);
  });

  it('does not send a heartbeat that was queued before the failure', async () => {
    let release;
    let held = false;
    const server = fakeServer(async () => {
      if (!held) { held = true; await new Promise((resolve) => { release = resolve; }); }
      return { status: 204 };
    });
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 10 });
    // The first post is held, so the heartbeat behind it is still waiting when the run fails.
    session.status('Writing your spec', 25);
    session.startHeartbeat();
    await wait(30);
    session.error('Setup stopped before it finished');
    release();
    await session.flush();

    expect(server.events().map((e) => e.kind)).toEqual(['status', 'error']);
  });

  it('stops it on the way out of any run, and for a claim or a hand-off', async () => {
    for (const end of [(s) => s.stop(), (s) => s.markClaimed(), (s) => s.handOff(), (s) => s.markHandedOff({ silent: true })]) {
      const server = fakeServer();
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, heartbeatMs: 10 });
      session.status('Writing your spec', 25);
      session.startHeartbeat();
      end(session);
      expect(session.beating).toBe(false);
      await session.flush();
      const sent = server.events().length;
      await wait(40);
      expect(server.events()).toHaveLength(sent);
    }
  });
});

describe('naming the project for the page', () => {
  const projectPosts = (server) => server.calls.filter((c) => c.url.endsWith('/project'));

  it('sends the token, project and setup key once, in the body', async () => {
    const server = fakeServer();
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

    expect(await session.nameProject({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: true, status: 204 });
    // Asked again for the same project, in the same run: nothing more to say.
    session.nameProject({ projectId: 'p1', setupKey: 'sk2' });
    await session.flush();

    expect(projectPosts(server)).toHaveLength(1);
    expect(projectPosts(server)[0].url).toMatch(/\/api\/onboarding\/session\/project$/);
    expect(projectPosts(server)[0].url).not.toContain(TOKEN);
    expect(projectPosts(server)[0].body).toEqual({ token: TOKEN, project_id: 'p1', setup_key: 'sk1' });
  });

  it('is not held up behind a status post that is still out', async () => {
    let release;
    const server = fakeServer(async (url) => {
      if (url.endsWith('/events')) await new Promise((resolve) => { release = resolve; });
      return { status: 204 };
    });
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

    session.status('Installing the SDK', 40);
    expect(await session.nameProject({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: true, status: 204 });
    release();
    await session.flush();
  });

  it('is waited for on the way out, briefly', async () => {
    let landed = false;
    const server = fakeServer(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      landed = true;
      return { status: 204 };
    });
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });
    session.nameProject({ projectId: 'p1', setupKey: 'sk1' });
    await session.flush();
    expect(landed).toBe(true);

    const hung = createSession({ token: TOKEN, fetchImpl: () => new Promise(() => {}) });
    hung.nameProject({ projectId: 'p1', setupKey: 'sk1' });
    const started = Date.now();
    await hung.flush(40);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  for (const [status, error] of [[400, 'invalid'], [401, 'setup_key_invalid'], [404, 'unknown_session'], [409, 'session_used'], [413, 'too_large'], [429, 'rate_limited'], [500, 'failed']]) {
    it(`changes nothing about the run on ${status} ${error}: posts go on and the claim is still tried`, async () => {
      const server = fakeServer((url) => {
        if (url.endsWith('/project')) return { status, json: { error } };
        if (url.endsWith('/claim')) return { status: 200, json: { claimed: true, project_slug: 'pets' } };
        return { status: 204 };
      });
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });

      expect(await session.nameProject({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: false, status });
      expect(session.dead).toBe(false);
      expect(session.settled).toBeNull();
      session.status('Testing your setup', 70);
      await session.flush();
      expect(server.events().at(-1)).toMatchObject({ kind: 'status', message: 'Testing your setup' });
      expect(await session.claim({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: true, slug: 'pets' });
    });
  }

  it('never rejects into the run when the server is unreachable', async () => {
    const session = createSession({ token: TOKEN, fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    await expect(session.nameProject({ projectId: 'p1', setupKey: 'sk1' })).resolves.toEqual({ ok: false, status: 0 });
    expect(session.dead).toBe(false);
  });

  it('is not sent without a setup key, or once the token is dead or the run has ended', async () => {
    const server = fakeServer();
    const open = createSession({ token: TOKEN, fetchImpl: server.fetchImpl });
    // A project that already has an owner comes back with no setup key.
    open.nameProject({ projectId: 'p1' });
    open.nameProject({ setupKey: 'sk1' });
    open.markClaimed();
    open.nameProject({ projectId: 'p1', setupKey: 'sk1' });
    await open.flush();

    const gone = fakeServer(() => ({ status: 404, json: { error: 'unknown_session' } }));
    const dead = createSession({ token: TOKEN, fetchImpl: gone.fetchImpl });
    await dead.check();
    dead.nameProject({ projectId: 'p1', setupKey: 'sk1' });
    await dead.flush();

    expect(projectPosts(server)).toEqual([]);
    expect(projectPosts(gone)).toEqual([]);
  });
});

describe('claiming', () => {
  const sleep = vi.fn(async () => {});
  beforeEach(() => sleep.mockClear());

  it('sends the token, project and setup key, and returns the slug', async () => {
    const server = fakeServer(() => ({ status: 200, json: { claimed: true, project_slug: 'pets' } }));
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, sleep });

    expect(await session.claim({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: true, slug: 'pets' });
    expect(server.calls[0].url).toMatch(/\/api\/onboarding\/session\/claim$/);
    expect(server.calls[0].url).not.toContain(TOKEN);
    expect(server.calls[0].body).toEqual({ token: TOKEN, project_id: 'p1', setup_key: 'sk1' });
  });

  it('retries a 502 and a lost connection, and not a refusal', async () => {
    let n = 0;
    const flaky = fakeServer(() => (++n < 3 ? { status: 502, json: { error: 'failed' } } : { status: 200, json: { claimed: true, project_slug: 'pets' } }));
    const session = createSession({ token: TOKEN, fetchImpl: flaky.fetchImpl, sleep });
    expect(await session.claim({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: true, slug: 'pets' });
    expect(flaky.calls).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);

    const refused = fakeServer(() => ({ status: 409, json: { error: 'session_used' } }));
    const other = createSession({ token: TOKEN, fetchImpl: refused.fetchImpl, sleep });
    expect(await other.claim({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: false, status: 409, reason: 'session_used' });
    expect(refused.calls).toHaveLength(1);
  });

  it('re-sends a claim that timed out here, the same as a lost response', async () => {
    const bodies = [];
    let n = 0;
    const fetchImpl = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      // What AbortSignal.timeout raises when the server is still embedding a large spec.
      if (++n === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return new Response(JSON.stringify({ claimed: true, project_slug: 'pets' }), { status: 200 });
    };
    const session = createSession({ token: TOKEN, fetchImpl, sleep });

    expect(await session.claim({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: true, slug: 'pets' });
    // The same token, project and real setup key: that is what the server answers 200 to.
    expect(bodies).toEqual([
      { token: TOKEN, project_id: 'p1', setup_key: 'sk1' },
      { token: TOKEN, project_id: 'p1', setup_key: 'sk1' },
    ]);
  });

  it('gives up after three failed attempts', async () => {
    const server = fakeServer(() => ({ status: 502, json: { error: 'failed' } }));
    const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, sleep });
    expect(await session.claim({ projectId: 'p1', setupKey: 'sk1' })).toEqual({ ok: false, status: 502, reason: 'failed' });
    expect(server.calls).toHaveLength(3);
  });

  describe('claimThroughSession', () => {
    const through = (server, extra = {}) => {
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, sleep });
      return claimThroughSession({ session, rootDir: '/nowhere', projectId: 'p1', setupKey: 'sk1', ...extra })
        .then((result) => ({ result, session }));
    };

    it('claims, and settles the session so nothing more is posted', async () => {
      const server = fakeServer(() => ({ status: 200, json: { claimed: true, project_slug: 'pets' } }));
      const { result, session } = await through(server);
      expect(result).toEqual({ outcome: 'claimed', slug: 'pets', setupKey: 'sk1' });
      expect(session.settled).toBe('claimed');
    });

    it('falls back on 404 and goes quiet: the server no longer knows this token', async () => {
      const server = fakeServer(() => ({ status: 404, json: { error: 'unknown_session' } }));
      const { result, session } = await through(server);
      expect(result).toEqual({ outcome: 'fallback', reason: 'unknown_session', status: 404, setupKey: 'sk1' });
      expect(session.dead).toBe(true);
      session.status('more');
      session.handOff();
      await session.flush();
      expect(server.events()).toEqual([]);
    });

    // The token still takes posts here, and its page is sitting at 97%.
    it.each([
      [409, 'session_used'],
      [502, 'failed'],
    ])('falls back on %i %s and leaves the page to the caller, who has a link to make first', async (status, error) => {
      const server = fakeServer((url) => (url.endsWith('/claim') ? { status, json: { error } } : { status: 204 }));
      const { result, session } = await through(server);
      expect(result).toEqual({ outcome: 'fallback', reason: error, status, setupKey: 'sk1' });
      expect(session.settled).toBeNull();
      expect(session.dead).toBe(false);
      expect(server.events()).toEqual([]);

      session.handOff();
      await session.flush();
      expect(server.events().map((e) => [e.kind, e.message])).toEqual([['status', 'Open the link in your terminal to finish']]);
      expect(session.settled).toBe('handed-off');
    });

    it('says the project has an owner on 409 already_claimed, and leaves the page to the caller', async () => {
      const server = fakeServer((url) => (url.endsWith('/claim') ? { status: 409, json: { error: 'already_claimed' } } : { status: 204 }));
      const { result, session } = await through(server);
      expect(result).toEqual({ outcome: 'already-claimed' });
      // Unsettled, so the caller's error still reaches the page.
      session.error('This repo is already connected to a Restless project.');
      await session.flush();
      expect(server.events().map((e) => e.kind)).toEqual(['error']);
    });

    it('waits for the progress already posted before it claims', async () => {
      const server = fakeServer(async (url) => {
        if (url.endsWith('/claim')) return { status: 200, json: { claimed: true, project_slug: 'pets' } };
        await new Promise((r) => setTimeout(r, 20));
        return { status: 204 };
      });
      const session = createSession({ token: TOKEN, fetchImpl: server.fetchImpl, sleep });
      session.status('Uploading to Restless', 92);
      session.status('Connecting to your account', 97);
      await claimThroughSession({ session, rootDir: '/nowhere', projectId: 'p1', setupKey: 'sk1' });
      expect(server.calls.map((c) => c.url.split('/').pop())).toEqual(['events', 'events', 'claim']);
    });
  });
});

describe('keeping the token between an agent\'s commands', () => {
  let tmp;
  let repo;
  const saved = process.env.RESTLESS_CONFIG_DIR;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-token-')));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    process.env.RESTLESS_CONFIG_DIR = path.join(tmp, 'config');
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.RESTLESS_CONFIG_DIR;
    else process.env.RESTLESS_CONFIG_DIR = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const storeDir = () => path.join(tmp, 'config', 'onboarding');

  it('stores it in the user config dir, never in the repo', () => {
    expect(saveSessionToken(repo, TOKEN)).toBe(true);
    expect(loadSessionToken(repo)).toBe(TOKEN);
    expect(fs.readdirSync(repo)).toEqual([]);
    const files = fs.readdirSync(storeDir());
    expect(files).toHaveLength(1);
    // Keyed by a hash: the file name gives away neither the token nor the repo's path.
    expect(files[0]).toMatch(/^[a-f0-9]{32}\.json$/);
    expect(files[0]).not.toContain(TOKEN);
  });

  it('keeps the account label with it, so login can say where the project went', () => {
    saveSessionToken(repo, TOKEN, { account: 'g***@example.com' });
    expect(resumeSession(repo).account).toBe('g***@example.com');

    saveSessionToken(repo, TOKEN);
    expect(resumeSession(repo).account).toBeNull();
    expect(loadSessionToken(repo)).toBe(TOKEN);
  });

  it.skipIf(process.platform === 'win32')('is readable by the user only', () => {
    saveSessionToken(repo, TOKEN);
    const file = path.join(storeDir(), fs.readdirSync(storeDir())[0]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(storeDir()).mode & 0o777).toBe(0o700);

    // A second run over a file someone loosened tightens it again.
    fs.chmodSync(file, 0o644);
    saveSessionToken(repo, TOKEN);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('is keyed by repo: another repo has no token', () => {
    const other = path.join(tmp, 'other');
    fs.mkdirSync(other);
    saveSessionToken(repo, TOKEN);
    expect(loadSessionToken(other)).toBeNull();
    expect(loadSessionToken(path.join(repo, '.'))).toBe(TOKEN);
  });

  it('forgets one older than the server will accept', () => {
    saveSessionToken(repo, TOKEN);
    const sixHours = 6 * 60 * 60 * 1000;
    expect(loadSessionToken(repo, Date.now() + sixHours - 60_000)).toBe(TOKEN);
    expect(loadSessionToken(repo, Date.now() + sixHours + 60_000)).toBeNull();
    expect(fs.readdirSync(storeDir())).toEqual([]);
  });

  it('refuses anything that is not a token, and survives a damaged file', () => {
    expect(saveSessionToken(repo, 'not-a-token')).toBe(false);
    expect(fs.existsSync(storeDir())).toBe(false);

    saveSessionToken(repo, TOKEN);
    const file = path.join(storeDir(), fs.readdirSync(storeDir())[0]);
    fs.writeFileSync(file, '{ not json');
    expect(loadSessionToken(repo)).toBeNull();
  });

  it('clears it', () => {
    saveSessionToken(repo, TOKEN);
    clearSessionToken(repo);
    expect(loadSessionToken(repo)).toBeNull();
    clearSessionToken(repo);
  });
});
