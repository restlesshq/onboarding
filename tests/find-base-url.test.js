import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({ askWithPreview: vi.fn(), singleSelect: vi.fn() }));
vi.mock('../lib/ui.js', async (original) => ({ ...(await original()), askWithPreview: ui.askWithPreview, singleSelect: ui.singleSelect }));
const ai = vi.hoisted(() => ({ runAI: vi.fn() }));
vi.mock('../lib/ai.js', async (original) => ({ ...(await original()), runAI: ai.runAI }));

const { settleBaseUrl, droppedMountLine, baseUrlForGuide } = await import('../steps/find-base-url.js');
// The name the CLI was started under, which under a test runner is the runner's.
const { CLI_NAME } = await import('../lib/config.js');

const plain = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
let tmp;
let shown;
const update = ({ message } = {}) => { if (message) shown.push(...message.map(plain)); };

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-settle-')));
  shown = [];
  vi.clearAllMocks();
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const found = (url, source = 'render.yaml') => async () => ({ url, source, how: 'found', guesses: [], tie: false });
const unsure = (guesses, tie = false) => async () => ({ url: null, source: null, how: 'found', guesses, tie });
const guess = (url, ...sources) => ({ url, sources, score: 60, env: 'unknown', answered: true });
// `interactive`: someone is at a terminal. Under the test runner nobody is, so the terminal cases say so.
const settle = (opts) => settleBaseUrl({ rootDir: tmp, packageDir: tmp, update, setSpinner: () => {}, ...opts });
const atTerminal = (opts) => settle({ interactive: true, ...opts });
const API_PATHS = { paths: { '/api/pets': { get: {} }, '/api/owners': { get: {} } } };

describe('with nobody to ask', () => {
  it('records a sure pick and says where it came from, in one line', async () => {
    const res = await settle({ unattended: true, find: found('https://api.widgetco.dev') });
    expect(res.domain).toBe('https://api.widgetco.dev');
    expect(shown).toEqual([
      '  Base URL: https://api.widgetco.dev (from render.yaml)',
      `  Change it any time with npx ${CLI_NAME} update.`,
    ]);
    expect(ui.askWithPreview).not.toHaveBeenCalled();
  });

  it('drops the mount every endpoint already starts with, and says so on the same line', async () => {
    const res = await settle({ unattended: true, oasDoc: API_PATHS, find: found('https://widgetco.dev/api') });
    expect(res.domain).toBe('https://widgetco.dev');
    expect(res.search).toMatchObject({ url: 'https://widgetco.dev', removed: '/api', source: 'render.yaml' });
    expect(shown[0]).toBe('  Base URL: https://widgetco.dev (from render.yaml; dropped /api, your endpoints already start with it)');
  });

  it("leaves a spec's own servers as written, doubled or not: that file is its author's", async () => {
    const res = await settle({
      unattended: true, oasDoc: API_PATHS,
      find: async () => ({ url: 'https://widgetco.dev/api', source: 'your OpenAPI file', how: 'spec', guesses: [], tie: false }),
    });
    expect(res.domain).toBe('https://widgetco.dev/api');
    expect(res.search.removed).toBe('');
    expect(shown[0]).toBe('  Base URL: https://widgetco.dev/api (from your OpenAPI file)');
  });

  it('applies the same rule to an address that was passed in', async () => {
    const res = await settle({
      unattended: true, oasDoc: API_PATHS, stated: 'https://widgetco.dev/api',
      find: async ({ stated }) => ({ url: stated, source: '--base-url', how: 'stated', guesses: [], tie: false }),
    });
    expect(res.domain).toBe('https://widgetco.dev');
    expect(shown[0]).toBe('  Base URL: https://widgetco.dev (from --base-url; dropped /api, your endpoints already start with it)');
  });

  it('records nothing when it is not sure, and lists what it saw', async () => {
    const res = await settle({ unattended: true, find: unsure([guess('https://larkspur.onrender.com', 'render.yaml')]) });
    expect(res.domain).toBe('');
    expect(res.search.url).toBeNull();
    expect(shown).toEqual([
      '  Base URL: not recorded. Nothing we found was sure enough:',
      '    https://larkspur.onrender.com (from render.yaml)',
      `  Change it any time with npx ${CLI_NAME} update.`,
    ]);
  });

  it('says so when it is a tie', async () => {
    await settle({ unattended: true, find: unsure([guess('https://a.widgetco.dev', 'Vercel'), guess('https://b.customer.dev', 'Vercel', 'README.md')], true) });
    expect(shown.slice(0, 3)).toEqual([
      '  Base URL: not recorded. More than one address could be production:',
      '    https://a.widgetco.dev (from Vercel)',
      '    https://b.customer.dev (from Vercel and README.md)',
    ]);
  });

  it('keeps the old line when there was nothing to see at all', async () => {
    const res = await settle({ unattended: true, find: unsure([]) });
    expect(res.domain).toBe('');
    expect(shown[0]).toBe('  No public base URL found in this repo, so none was recorded.');
  });

  it('carries on with nothing when the search itself throws', async () => {
    const res = await settle({ unattended: true, find: async () => { throw new Error('boom'); } });
    expect(res).toMatchObject({ domain: '', search: { url: null, guesses: [] } });
  });

  it('hands the search a model to ask, which is told what is known and reads the repo root', async () => {
    ai.runAI.mockResolvedValue('{"candidates":[]}');
    const phases = [];
    let hunted;
    await settle({
      unattended: true,
      onPhase: (name) => phases.push(name),
      find: async ({ hunt, onStep }) => {
        onStep('platform');
        onStep('hunt');
        hunted = await hunt('- https://larkspur.onrender.com (from render.yaml)');
        return { url: null, source: null, how: 'found', guesses: [], tie: false };
      },
    });
    expect(hunted).toBe('{"candidates":[]}');
    // The page is told only when the slow part starts, and only its name.
    expect(phases).toEqual(['base-url']);
    const [prompt, cwd, opts] = ai.runAI.mock.calls[0];
    expect(cwd).toBe(tmp);
    // Read-only is enforced by the provider, not only asked for in the prompt.
    expect(opts).toMatchObject({ label: 'find-base-url', readOnly: true });
    expect(opts.maxTurns).toBeLessThanOrEqual(20);
    expect(prompt).toContain('- https://larkspur.onrender.com (from render.yaml)');
    expect(prompt).toContain('NEVER read `.env`');
    expect(prompt).toContain('do not run any hosting or cloud CLI');
    expect(prompt).not.toContain('{{');
  });

  it('treats a model that fails as one that found nothing', async () => {
    ai.runAI.mockRejectedValue(new Error('no model'));
    let hunted = 'unset';
    await settle({ unattended: true, find: async ({ hunt }) => { hunted = await hunt('Nothing.'); return { url: null, source: null, how: 'found', guesses: [], tie: false }; } });
    expect(hunted).toBeNull();
  });
});

describe('at a terminal', () => {
  it('asks as it always has, with a sure pick prefilled, and runs no model', async () => {
    ui.askWithPreview.mockResolvedValue('https://api.widgetco.dev');
    let huntGiven = 'unset';
    const res = await atTerminal({
      firstEndpoint: '/pets',
      find: async (opts) => { huntGiven = opts.hunt; return found('https://api.widgetco.dev')(); },
    });
    expect(huntGiven).toBeNull();
    expect(res.domain).toBe('https://api.widgetco.dev');
    expect(shown).toEqual([
      "  What's your API's base URL in production?",
      '',
      '  We found this in render.yaml - press enter to keep it, or edit it.',
    ]);
    expect(ui.askWithPreview.mock.calls[0][1].defaultValue).toBe('https://api.widgetco.dev');
    expect(ui.singleSelect).not.toHaveBeenCalled();
    expect(ai.runAI).not.toHaveBeenCalled();
  });

  it('asks with nothing prefilled when nothing was found, the same question as before', async () => {
    ui.askWithPreview.mockResolvedValue('');
    const res = await atTerminal({ firstEndpoint: '/pets', find: unsure([]) });
    expect(res.domain).toBe('');
    expect(shown.at(-1)).toBe('  So we know /pets lives at <base-url>/pets.');
    expect(ui.askWithPreview.mock.calls[0][1].defaultValue).toBe('');
  });

  it('shows the best guesses to pick from when it could not choose, then lets the pick be edited', async () => {
    ui.singleSelect.mockResolvedValue(1);
    ui.askWithPreview.mockImplementation(async (_prompt, { defaultValue }) => defaultValue);
    const res = await atTerminal({ find: unsure([guess('https://a.widgetco.dev', 'Vercel'), guess('https://b.customer.dev', 'Vercel', 'README.md')], true) });
    const [items, opts] = ui.singleSelect.mock.calls[0];
    expect(items).toEqual([
      { label: 'https://a.widgetco.dev', hint: 'from Vercel' },
      { label: 'https://b.customer.dev', hint: 'from Vercel and README.md' },
      { label: 'Something else', hint: 'Type it in' },
    ]);
    expect(opts.message).toBe('Production base URL');
    expect(shown).toContain('  More than one address could be it. Pick one, or type another.');
    expect(res.domain).toBe('https://b.customer.dev');
    expect(res.search.how).toBe('asked');
  });

  it('"Something else" leads to the empty question', async () => {
    ui.singleSelect.mockResolvedValue(2);
    ui.askWithPreview.mockResolvedValue('https://typed.widgetco.dev');
    const res = await atTerminal({ find: unsure([guess('https://a.widgetco.dev', 'Vercel'), guess('https://b.customer.dev', 'Vercel')]) });
    expect(ui.askWithPreview.mock.calls[0][1].defaultValue).toBe('');
    expect(res.domain).toBe('https://typed.widgetco.dev');
  });

  it('prefills a single unsure guess, and says it is a guess', async () => {
    ui.askWithPreview.mockImplementation(async (_prompt, { defaultValue }) => defaultValue);
    const res = await atTerminal({ find: unsure([guess('https://larkspur.onrender.com', 'render.yaml')]) });
    expect(ui.singleSelect).not.toHaveBeenCalled();
    expect(shown.at(-1)).toBe('  Our best guess, from render.yaml. Check it, then press enter, or edit it.');
    expect(res.domain).toBe('https://larkspur.onrender.com');
  });

  it('drops a doubled mount from what was typed, shows it in the preview, and has a line to say so', async () => {
    ui.askWithPreview.mockResolvedValue('https://widgetco.dev/api');
    const res = await atTerminal({ oasDoc: API_PATHS, firstEndpoint: '/api/pets', find: unsure([]) });
    expect(res.domain).toBe('https://widgetco.dev');
    const { preview } = ui.askWithPreview.mock.calls[0][1];
    expect(plain(preview('https://widgetco.dev/api'))).toBe('  Your requests: https://widgetco.dev/api/pets');
    expect(plain(preview(''))).toBe('  Your requests: <base-url>/api/pets');
    expect(plain(droppedMountLine(res.search))).toBe('  Base URL: https://widgetco.dev (dropped /api, your endpoints already start with it)');
    expect(droppedMountLine({ url: 'https://widgetco.dev', removed: '' })).toBeNull();
    expect(droppedMountLine(null)).toBeNull();
  });

  it('stores what was typed as typed when nothing is doubled', async () => {
    ui.askWithPreview.mockResolvedValue('http://API.widgetco.dev/v1');
    const res = await atTerminal({ oasDoc: { paths: { '/pets': {} } }, find: unsure([]) });
    expect(res.domain).toBe('http://API.widgetco.dev/v1');
  });
});

// A guided `init` in CI, through a pipe or under a coding agent: its prompts
// return their prefill unseen, so it must not get as far as one.
describe('a guided run with no terminal', () => {
  it('records nothing it is unsure of, a single guess or a tie, and asks no prompt', async () => {
    for (const [guesses, tie] of [
      [[guess('https://pets-api.onrender.com', 'render.yaml')], false],
      [[guess('https://api.widgetco.dev', 'Vercel'), guess('https://docs.widgetco.dev', 'Vercel')], true],
    ]) {
      const res = await settle({ interactive: false, find: unsure(guesses, tie) });
      expect(res.domain).toBe('');
      expect(res.search.url).toBeNull();
    }
    expect(shown.join('\n')).toContain('Base URL: not recorded.');
    expect(shown.join('\n')).toContain('https://pets-api.onrender.com (from render.yaml)');
    expect(ui.askWithPreview).not.toHaveBeenCalled();
    expect(ui.singleSelect).not.toHaveBeenCalled();
  });

  it('records a sure pick and names it, and has a model look when the quick search is unsure', async () => {
    const res = await settle({ interactive: false, find: found('https://api.widgetco.dev') });
    expect(res.domain).toBe('https://api.widgetco.dev');
    expect(shown[0]).toBe('  Base URL: https://api.widgetco.dev (from render.yaml)');

    let hunt;
    await settle({ interactive: false, find: async (opts) => { hunt = opts.hunt; return unsure([])(); } });
    expect(typeof hunt).toBe('function');
    await atTerminal({ find: async (opts) => { hunt = opts.hunt; return found('https://api.widgetco.dev')(); } });
    expect(hunt).toBeNull();
  });
});

describe('what `guide oas` tells a coding agent', () => {
  it('gives a sure pick, to be checked against the code', async () => {
    const text = await baseUrlForGuide([tmp], tmp, { find: found('https://api.widgetco.dev') });
    expect(text).toMatch(/^https:\/\/api\.widgetco\.dev \(found in render\.yaml, and something answers there\./);
    expect(text).toContain('ask your user');
    expect(text).toContain('leave that mount out of servers[0].url');
  });

  it('lists the guesses when it could not choose, and says to look, then ask', async () => {
    const text = await baseUrlForGuide([tmp], tmp, { find: unsure([guess('https://a.widgetco.dev', 'Vercel'), guess('https://b.customer.dev', 'Vercel')], true) });
    expect(text).toContain('not settled. More than one address could be production: https://a.widgetco.dev (from Vercel); https://b.customer.dev (from Vercel).');
    expect(text.indexOf('yourself first')).toBeLessThan(text.indexOf('ask your user in chat'));
    expect(text).toContain('Never put localhost');
  });

  it('says unknown when there is nothing, with the same order: look, then ask, never skip', async () => {
    const text = await baseUrlForGuide([tmp], tmp, { find: unsure([]) });
    expect(text).toMatch(/^\(unknown\. Find the API's PUBLIC production base URL yourself first: deploy config/);
    expect(text).toContain('ask your user in chat rather than guessing or skipping it');
    expect(text).toContain('never log in, link a project or change anything');
    expect(text).toContain('use a relative mount path like "/" instead');
    // No model is run for the guide: the agent reading it is the model.
    const noHunt = vi.fn(unsure([]));
    await baseUrlForGuide([tmp], tmp, { find: noHunt });
    expect(noHunt.mock.calls[0][0].hunt).toBeUndefined();
    expect(await baseUrlForGuide([tmp], tmp, { find: async () => { throw new Error('boom'); } })).toMatch(/^\(unknown\./);
  });
});
