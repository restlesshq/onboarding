import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The guided flow's "Generate API key" substep is where `/api/projects/init`
// is called. With a dashboard session (`init <token>`), it is also where the
// page learns which project to watch for the test requests two steps later.
const registered = { projectId: 'p1', setupKey: 'sk1', reused: false };
vi.mock('../lib/project-init.js', async (orig) => ({
  ...(await orig()),
  ensureProject: vi.fn(async () => registered),
}));

const { default: prepareAccount } = await import('../steps/prepare-account.js');
const { ensureProject } = await import('../lib/project-init.js');
const { createSession } = await import('../lib/onboarding-session.js');

const TOKEN = '0123456789abcdef0123456789abcdef';

describe('guided init <token>: naming the project when it is registered', () => {
  let dir;
  let calls;
  let answer;
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return answer(String(url));
  };
  // A key already in .env: the step registers it and is done, with nothing to ask.
  const run = (onboarding) => {
    const ctx = { packageDir: dir, rootDir: dir, apiRootDir: '.', apiDir: dir, agent: 'claude' };
    return prepareAccount({ ctx, update: () => {}, setSpinner: () => {}, onboarding });
  };
  const projectPosts = () => calls.filter((c) => c.url.endsWith('/api/onboarding/session/project'));

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-onboarding-')));
    fs.writeFileSync(path.join(dir, '.env'), 'RESTLESS_KEY=rstlss_test_key\n');
    calls = [];
    answer = () => new Response(null, { status: 204 });
    ensureProject.mockClear();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('posts the token, project and setup key once, after the project is registered', async () => {
    const session = createSession({ token: TOKEN, fetchImpl });
    const result = await run(session);
    await session.flush();

    expect(ensureProject).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ projectId: 'p1', setupKey: 'sk1' });
    expect(projectPosts().map((c) => c.body)).toEqual([{ token: TOKEN, project_id: 'p1', setup_key: 'sk1' }]);
  });

  it('does not wait for the answer', async () => {
    let release;
    answer = () => new Promise((resolve) => { release = () => resolve(new Response(null, { status: 204 })); });
    const session = createSession({ token: TOKEN, fetchImpl });

    // Resolves while the post is still out.
    expect(await run(session)).toMatchObject({ projectId: 'p1' });
    expect(projectPosts()).toHaveLength(1);
    release();
    await session.flush();
  });

  for (const status of [401, 404, 409, 500]) {
    it(`carries on when the post is answered ${status}`, async () => {
      answer = () => new Response(JSON.stringify({ error: 'x' }), { status });
      const session = createSession({ token: TOKEN, fetchImpl });

      expect(await run(session)).toMatchObject({ apiKey: 'rstlss_test_key', projectId: 'p1', setupKey: 'sk1' });
      await session.flush();
      expect(session.dead).toBe(false);
      expect(session.settled).toBeNull();
    });
  }

  it('carries on when the post cannot be sent at all', async () => {
    const session = createSession({ token: TOKEN, fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    expect(await run(session)).toMatchObject({ projectId: 'p1', setupKey: 'sk1' });
    await session.flush();
  });

  it('posts nothing in a plain init, which has no session', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      expect(await run(undefined)).toMatchObject({ projectId: 'p1', setupKey: 'sk1' });
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toEqual([]);
  });
});
