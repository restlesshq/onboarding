import path from 'path';
import { bold, dim, cyan, askWithPreview, singleSelect } from '../lib/ui.js';
import { runAI, loadPrompt } from '../lib/ai.js';
import { CLI_NAME } from '../lib/config.js';
import { isInteractive } from '../lib/env.js';
import { findBaseUrl, dropDoubledMount, endpointPaths, describeSources, sourceNote, WHERE_TO_LOOK } from '../lib/base-url-ladder.js';
import * as debug from '../lib/debug.js';

/**
 * Settle the API's production base URL during setup: run the ladder in
 * `lib/base-url-ladder.js`, then say what it picked, or ask.
 *
 *   nobody to ask  `unattended` (`init:oas`), or a guided run with no
 *                terminal (CI, a pipe, a coding agent), where a prompt would
 *                answer itself with its default. A sure pick is recorded and
 *                named; anything less is not recorded, and the guesses are
 *                handed back so the caller can tell a coding agent to find
 *                out and pass it in. A model reads the repo for it when the
 *                quick search is unsure.
 *   at a terminal  the person is asked, as before: with the pick prefilled,
 *                or with the guesses to choose from. No model run: the
 *                person is right there and knows.
 *
 * Returns `{ domain, search }`: `domain` is what to record ('' for none),
 * `search` is `{ url, source, how, guesses, tie, removed }` for the caller's
 * own summary.
 */
export async function settleBaseUrl({
  rootDir, packageDir, apiRootDir = '.', oasDoc = null, oasFile = null, stated = null,
  unattended = false, update, setSpinner, firstEndpoint = '/example', onPhase = null,
  find = findBaseUrl, interactive = isInteractive(),
}) {
  // A question nobody can answer returns its prefill, which would record a guess unconfirmed.
  const nobody = unattended || !interactive;
  const apiDirAbs = path.resolve(packageDir, apiRootDir || '.');
  const dirs = [apiDirAbs, packageDir, rootDir];
  const specPaths = endpointPaths(oasDoc);

  const hunt = nobody
    ? async (known) => {
      try {
        return await runAI(loadPrompt('find-base-url', { known }), rootDir, {
          // Enforced, not only asked for: this run gets no shell and no way to write.
          setSpinner, maxTurns: 14, label: 'find-base-url', readOnly: true,
        });
      } catch {
        return null;
      }
    }
    : null;

  setSpinner?.({ phase: 'Looking for your production URL', detail: 'Deploy config, docs and your hosting platform' });
  let search;
  try {
    search = await find({
      stated, oas: oasDoc, oasFile, dirs, rootDir, hunt,
      onStep: (step) => { if (step === 'hunt') onPhase?.('base-url'); },
    });
  } catch {
    search = { url: null, source: null, how: 'found', guesses: [], tie: false };
  }
  setSpinner?.('');
  debug.log('generate-oas.base-url', {
    url: search.url, source: search.source, how: search.how, tie: search.tie, guesses: search.guesses.length,
  });

  // The mount every endpoint already starts with comes off an address that
  // was found or asked for. `servers` in someone's own spec is left as written.
  const settle = (url) => (search.how === 'spec' && url === search.url ? { url, removed: '' } : dropDoubledMount(url, specPaths));

  if (nobody) {
    const { url, removed } = settle(search.url || '');
    const lines = [];
    if (url) {
      lines.push(`  Base URL: ${bold(url)} ${dim(`(${sourceNote(search.source, removed)})`)}`);
    } else if (search.guesses.length) {
      lines.push(`  ${dim(search.tie
        ? 'Base URL: not recorded. More than one address could be production:'
        : 'Base URL: not recorded. Nothing we found was sure enough:')}`);
      for (const guess of search.guesses) lines.push(`    ${dim(`${guess.url} (from ${describeSources(guess.sources)})`)}`);
    } else {
      lines.push(`  ${dim('No public base URL found in this repo, so none was recorded.')}`);
    }
    lines.push(`  ${dim(`Change it any time with npx ${CLI_NAME} update.`)}`);
    update({ sub: { 0: 'done' }, activeSub: 1, message: lines });
    return { domain: url, search: { ...search, url: url || null, removed } };
  }

  // ── At a terminal ───────────────────────────────────────────────
  let prefill = search.url || '';
  let why = search.url ? `We found this in ${search.source} - press enter to keep it, or edit it.` : null;

  if (!search.url && search.guesses.length > 1) {
    update({ sub: { 0: 'done' }, activeSub: 1, message: [
      `  ${bold("What's your API's base URL in production?")}`,
      '',
      `  ${dim(search.tie ? 'More than one address could be it. Pick one, or type another.' : 'These are our best guesses. Pick one, or type another.')}`,
    ]});
    const picked = await singleSelect([
      ...search.guesses.map((guess) => ({ label: guess.url, hint: `from ${describeSources(guess.sources)}` })),
      { label: 'Something else', hint: 'Type it in' },
    ], { message: 'Production base URL' });
    if (picked < search.guesses.length) {
      prefill = search.guesses[picked].url;
      why = 'Press enter to keep it, or edit it.';
    }
  } else if (!search.url && search.guesses.length === 1) {
    prefill = search.guesses[0].url;
    why = `Our best guess, from ${describeSources(search.guesses[0].sources)}. Check it, then press enter, or edit it.`;
  }

  update({ sub: { 0: 'done' }, activeSub: 1, message: [
    `  ${bold("What's your API's base URL in production?")}`,
    '',
    why
      ? `  ${dim(why)}`
      : `  ${dim(`So we know ${firstEndpoint} lives at <base-url>${firstEndpoint}.`)}`,
  ]});
  // The guess is prefilled into the line editor, not just accepted for them:
  // backspace / arrows work, so a near-miss is a quick fix rather than a
  // retype from scratch. The line underneath shows a real request URL built
  // from whatever is currently typed, so a missing scheme or a stray
  // trailing path is obvious before they hit enter.
  const typed = (await askWithPreview(`\n  ${cyan('❯')} `, {
    defaultValue: prefill,
    // What they typed stays solid; the example path is dim, since it's the
    // illustrative half of the line.
    preview: (value) => {
      const base = dropDoubledMount(value.trim().replace(/\/+$/, ''), specPaths).url;
      return `  ${dim('Your requests:')} ${base || dim('<base-url>')}${dim(firstEndpoint)}`;
    },
  })).trim();

  const { url, removed } = settle(typed);
  return {
    domain: url,
    search: { ...search, url: url || null, removed, how: typed && typed === search.url ? search.how : 'asked' },
  };
}

/** `Base URL: https://test.com (dropped /api, your endpoints already start with it)`, for a caller's next screen. */
export function droppedMountLine(search) {
  return search?.removed && search.url
    ? `  Base URL: ${bold(search.url)} ${dim(`(${sourceNote(null, search.removed)})`)}`
    : null;
}

/**
 * The base URL as `guide oas` hands it to a coding agent that is about to
 * write the spec: the pick if the quick search is sure of one, and otherwise
 * what it has, where to look next, and when to ask. No model runs here: the
 * agent reading this is the model.
 */
export async function baseUrlForGuide(dirs, rootDir, { find = findBaseUrl } = {}) {
  const mount = 'If every path in the spec already starts with a mount such as /api, leave that mount out of servers[0].url.';
  const never = 'Never put localhost, 127.0.0.1, a dev port or a staging address in servers[0].url. If your user confirms no public URL exists, use a relative mount path like "/" instead.';
  let search = null;
  try { search = await find({ dirs, rootDir }); } catch {}
  if (search?.url) {
    return `${search.url} (found in ${search.source}, and something answers there. Check it against the code; if it's wrong and you can't confirm the real public URL, ask your user. ${mount})`;
  }
  const guesses = (search?.guesses || []).map((guess) => `${guess.url} (from ${describeSources(guess.sources)})`);
  const known = guesses.length
    ? `not settled. ${search.tie ? 'More than one address could be production' : 'Our best guesses, none sure enough to use as is'}: ${guesses.join('; ')}.`
    : 'unknown.';
  return `(${known} Find the API's PUBLIC production base URL yourself first: ${WHERE_TO_LOOK}. If you are still not sure, ask your user in chat rather than guessing or skipping it. ${never} ${mount})`;
}
