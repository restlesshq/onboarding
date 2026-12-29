import { beforeEach, describe, expect, it, vi } from 'vitest';

// How setup ends: claimed directly with the welcome screen's session, or the claim link when that fails.
const claim = vi.hoisted(() => ({ result: null, calls: [] }));
vi.mock('../lib/context-auth.js', () => ({
  claimWithSession: vi.fn(async (args) => { claim.calls.push(args); return claim.result; }),
}));
const renew = vi.hoisted(() => ({ calls: [], result: { setupKey: 'sk-renewed', artifacts: {} } }));
// What the upload came to: `uploaded`, `none` (no file to send), `failed` or `claimed`.
const stage = vi.hoisted(() => ({ artifacts: null }));
vi.mock('../lib/project-init.js', () => ({
  hashWriteKey: () => 'hash',
  stageForClaim: vi.fn(async ({ setupKey }) => ({ artifacts: stage.artifacts, setupKey })),
  renewAndRestage: vi.fn(async (args) => { renew.calls.push(args); return renew.result; }),
}));
vi.mock('../lib/settings.js', () => ({ loadSettings: () => ({ apis: [{ rootDir: '.' }] }) }));
const env = vi.hoisted(() => ({ interactive: false }));
vi.mock('../lib/env.js', async (orig) => ({ ...(await orig()), isInteractive: () => env.interactive }));

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

async function run(extra = {}) {
  const updates = [];
  const { default: setupAccount } = await import('../steps/setup-account.js');
  const result = await setupAccount({
    rootDir: '/nowhere',
    update: (u) => updates.push(u),
    apiKey: 'rk_1',
    projectId: 'p1',
    setupKey: 'sk',
    ...extra,
  });
  const last = updates.at(-1);
  return { result, last, text: strip((last?.message || []).filter(Boolean).join('\n')) };
}

beforeEach(() => {
  stage.artifacts = { oas: 'uploaded', endpoints: 3 };
  claim.calls.length = 0;
  renew.calls.length = 0;
  renew.result = { setupKey: 'sk-renewed', artifacts: {} };
  env.interactive = false;
  vi.unstubAllGlobals();
});

describe('setupAccount claim', () => {
  it('claims with the welcome session and finishes without a claim link', async () => {
    claim.result = { ok: true, email: 'me@acme.com', slug: 'acme-api' };
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { result, last, text } = await run({ sessionToken: 'welcome-token' });

    expect(claim.calls[0]).toEqual({ projectId: 'p1', setupKey: 'sk', token: 'welcome-token' });
    expect(result).toEqual({ apiKey: 'rk_1', email: 'me@acme.com', slug: 'acme-api' });
    expect(last.status).toBe('done');
    expect(text).toContain('Logged in as me@acme.com');
    expect(text).toContain('/api/acme-api');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back to the claim link when the direct claim fails', async () => {
    claim.result = { ok: false, reason: 'no-session' };
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const { result, text } = await run();

    expect(fetchSpy.mock.calls[0][0]).toMatch(/\/api\/auth\/start$/);
    expect(result).toEqual({ apiKey: 'rk_1' });
    expect(text).toMatch(/\/init\/[0-9a-f]{32}/);
    // Nothing about a dashboard: this setup never had one.
    expect(text).not.toContain('dashboard');
  });

  it('stops waiting on the browser claim after the time limit, and says how to finish', async () => {
    claim.result = { ok: false, reason: 'unreachable' };
    env.interactive = true;
    vi.stubGlobal('fetch', vi.fn(async (url) => new Response(
      JSON.stringify(String(url).includes('/api/auth/check') ? { status: 'pending' } : {}),
      { status: 200 },
    )));

    const { result, last, text } = await run({ claimWaitMs: 10 });

    expect(result).toEqual({ apiKey: 'rk_1' });
    expect(last.status).toBe('failed');
    expect(text).toContain('Stopped waiting for the browser');
    expect(text).toContain('npx');
  });
});

// `init <token>`: the dashboard's onboarding session claims the project, so
// there is no sign-in to reuse and no link to open.
describe('setupAccount with an onboarding session', () => {
  const TOKEN = '0123456789abcdef0123456789abcdef';

  /** A real session over a fake dashboard that answers each claim from `answers`, in order. */
  async function onboardingWith(...answers) {
    const { createSession } = await import('../lib/onboarding-session.js');
    const posts = [];
    const claims = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (String(url).endsWith('/claim')) {
        claims.push(body);
        const { status, json } = answers[Math.min(claims.length, answers.length) - 1];
        return new Response(JSON.stringify(json), { status });
      }
      posts.push(body);
      return new Response(null, { status: 204 });
    };
    const session = createSession({ token: TOKEN, fetchImpl, sleep: async () => {} });
    return { session, posts, claims };
  }

  it('claims through the session: no welcome sign-in, no claim link', async () => {
    const { session, posts, claims } = await onboardingWith({ status: 200, json: { claimed: true, project_slug: 'acme-api' } });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { result, last, text } = await run({ onboarding: session });

    expect(claims).toEqual([{ token: TOKEN, project_id: 'p1', setup_key: 'sk' }]);
    expect(claim.calls).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ apiKey: 'rk_1', email: '', slug: 'acme-api' });
    expect(last.status).toBe('done');
    expect(text).toContain('/api/acme-api');
    // The session names no email, so none is claimed.
    expect(text).not.toContain('Logged in as');
    expect(posts.map((p) => [p.message, p.progress])).toEqual([
      ['Uploading to Restless', 90],
      ['Connecting to your account', 97],
    ]);
    expect(session.settled).toBe('claimed');
  });

  // The token claims once, and the page then says the OpenAPI file is in. So
  // it is only spent on a project whose spec went up: the rule `init:oas` and
  // an agent's `login` follow too.
  describe('a spec that did not go up', () => {
    const neverClaims = async (artifacts) => {
      stage.artifacts = artifacts;
      const { session, posts, claims } = await onboardingWith({ status: 200, json: { claimed: true, project_slug: 'acme-api' } });
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const out = await run({ onboarding: session });
      // No claim through the token, no welcome-session claim, and no claim link.
      expect(claims).toEqual([]);
      expect(claim.calls).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out.result).toEqual({ apiKey: 'rk_1' });
      expect(out.last.status).toBe('failed');
      // The token is untouched: not claimed, not handed off, still able to post.
      expect(session.settled).toBeNull();
      expect(session.dead).toBe(false);
      expect(posts.map((p) => p.message)).toEqual(['Uploading to Restless']);
      return out;
    };

    it('is not claimed when there was no file to upload, and says what to do next', async () => {
      const { text } = await neverClaims({ oas: 'none', settings: 'uploaded', endpoints: 0 });
      expect(text.split('\n')).toEqual([
        '  ✗ No OpenAPI file was uploaded, so this project was not connected to your account.',
        '  This setup has no OpenAPI file on record.',
        '  Run the same command again. Step 1 finds your OpenAPI file, or writes one from your code.',
        '  This run did not use the command up. If it has expired by then, get a new one at https://app.restless.ai/onboarding',
      ]);
      expect(text).not.toMatch(/claimed|Setup complete|Logged in/);
    });

    it('is not claimed when the upload failed, and gives the reason', async () => {
      const { text } = await neverClaims({ oas: 'failed', error: 'OAS upload failed: 500 nope', endpoints: 3 });
      expect(text).toContain('✗ OAS upload failed: 500 nope');
      expect(text).not.toMatch(/claimed|Setup complete/);
    });

    it('is claimed as before once the spec is up', async () => {
      stage.artifacts = { oas: 'uploaded', settings: 'uploaded', endpoints: 3 };
      const { session, claims } = await onboardingWith({ status: 200, json: { claimed: true, project_slug: 'acme-api' } });
      const { result, last } = await run({ onboarding: session });
      expect(claims).toEqual([{ token: TOKEN, project_id: 'p1', setup_key: 'sk' }]);
      expect(result).toEqual({ apiKey: 'rk_1', email: '', slug: 'acme-api' });
      expect(last.status).toBe('done');
      expect(session.settled).toBe('claimed');
    });

    it('still ends on the claim link without a token: a setup with no spec is only refused for the dashboard command', async () => {
      stage.artifacts = { oas: 'none', settings: 'uploaded', endpoints: 0 };
      claim.result = { ok: true, email: 'a@b.co', slug: 'acme-api' };
      const { result } = await run({ sessionToken: 'welcome' });
      expect(result).toMatchObject({ slug: 'acme-api' });
    });
  });

  it('falls back to the claim link when the session will not take the project', async () => {
    const { session, posts } = await onboardingWith({ status: 409, json: { error: 'session_used' } });
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const { result, text } = await run({ onboarding: session });

    // The page is told the link took over, instead of sitting at 97%.
    await session.flush();
    expect(posts.at(-1).message).toBe('Open the link in your terminal to finish');
    expect(session.settled).toBe('handed-off');

    expect(fetchSpy.mock.calls[0][0]).toMatch(/\/api\/auth\/start$/);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ projectId: 'p1', setupKey: 'sk' });
    expect(result).toEqual({ apiKey: 'rk_1' });
    expect(text).toMatch(/\/init\/[0-9a-f]{32}/);
    expect(text).not.toContain(TOKEN);
    // And the terminal is told why a dashboard setup ends on a link after all.
    expect(text).toContain("Your dashboard couldn't connect this by itself: this command was already used for another project.");
  });

  it('says a dead token is why it ends on a link: the guided screen had nowhere to say it mid-run', async () => {
    const { session } = await onboardingWith({ status: 404, json: { error: 'unknown_session' } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));

    const { text } = await run({ onboarding: session });

    expect(text).toContain("Your dashboard couldn't connect this by itself: this command expired, was replaced, or was already used.");
    expect(text).toMatch(/\/init\/[0-9a-f]{32}/);
  });

  it('renews an expired setup key, claims with the new one, and would link with it too', async () => {
    const { session, claims } = await onboardingWith(
      { status: 410, json: { error: 'expired' } },
      { status: 404, json: { error: 'unknown_session' } },
    );
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    await run({ onboarding: session });

    expect(renew.calls).toHaveLength(1);
    expect(renew.calls[0]).toMatchObject({ projectId: 'p1', writeKeyHash: 'hash' });
    expect(claims.map((c) => c.setup_key)).toEqual(['sk', 'sk-renewed']);
    // The old key is dead: the claim link has to carry the renewed one.
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).setupKey).toBe('sk-renewed');
  });

  it('stops without claiming, or a link, when the spec cannot be staged again under the renewed key', async () => {
    const { session, claims } = await onboardingWith({ status: 401, json: { error: 'setup_key_invalid' } });
    renew.result = { setupKey: 'sk-renewed', artifacts: { oas: 'failed', error: 'OAS upload failed (HTTP 500).' } };
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { result, last, text } = await run({ onboarding: session });

    // One claim, with the old key: the token is not spent on a project with no spec.
    expect(claims.map((c) => c.setup_key)).toEqual(['sk']);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(last.status).toBe('failed');
    expect(text).toContain('OAS upload failed (HTTP 500).');
    expect(result).toEqual({ apiKey: 'rk_1' });
    expect(session.settled).toBeNull();
  });

  it('leaves the page unsettled when the claim link cannot be made, so the failure reaches it', async () => {
    const { session, posts } = await onboardingWith({ status: 409, json: { error: 'session_used' } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));

    const { last } = await run({ onboarding: session });

    expect(last.status).toBe('failed');
    await session.flush();
    expect(posts.map((p) => p.message)).not.toContain('Open the link in your terminal to finish');
    // The run's exit hook posts the error for an unsettled session.
    expect(session.settled).toBeNull();
  });

  it('says the project is already claimed rather than handing out a link to it', async () => {
    const { session, posts } = await onboardingWith({ status: 409, json: { error: 'already_claimed' } });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { result, text } = await run({ onboarding: session });

    await session.flush();
    expect(posts.at(-1).message).toBe('This project is already in a Restless account');

    expect(text).toContain('This project is already claimed');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ apiKey: 'rk_1' });
  });
});
