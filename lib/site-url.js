import { DEFAULT_SITE_URL, SITE_URL } from './config.js';

/**
 * `RESTLESS_SITE_URL` points the whole CLI at another server: the onboarding
 * token, the setup key and the OpenAPI file all go wherever it says. Tests
 * and local development need that. Nobody else does, and a command pasted
 * from somewhere with the variable set in front of it would send all three
 * to a stranger without a word. So an override is always said out loud, and
 * one that would send them unencrypted across a network is refused.
 *
 * Returns `{ custom, ok, host, notice, error }`:
 *
 *   custom  the site is not the default one
 *   notice  the one line to print when it isn't
 *   ok      false when it must not be used: plain http to anything but this
 *           machine, or a value that isn't an http(s) URL at all
 *   error   the one line to print then
 */
export function checkSiteUrl(siteUrl = SITE_URL) {
  const trim = (url) => String(url).replace(/\/+$/, '');
  if (trim(siteUrl) === trim(DEFAULT_SITE_URL)) return { custom: false, ok: true };

  let url;
  try { url = new URL(siteUrl); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname) {
    return {
      custom: true,
      ok: false,
      error: 'RESTLESS_SITE_URL is not an http(s) URL, so there is nowhere safe to send anything. Unset it to use Restless.',
    };
  }
  const host = url.host;
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    return {
      custom: true,
      ok: false,
      host,
      error: `RESTLESS_SITE_URL points at ${host} over plain http, so your token, keys and OpenAPI file would travel unencrypted. `
        + 'Refusing to run. Use https, or unset it to use Restless.',
    };
  }
  return {
    custom: true,
    ok: true,
    host,
    notice: `Note: RESTLESS_SITE_URL is set, so this talks to ${host} instead of ${new URL(DEFAULT_SITE_URL).host}. `
      + 'Your token, keys and OpenAPI file go there.',
  };
}

/** This machine, by name or address: the one place plain http stays on the box. */
export function isLoopback(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/**
 * Call once, before anything is sent. Prints the notice on stderr, so a
 * command's own output (a `--json` document, the done line) is untouched,
 * and exits 1 on a site URL that must not be used.
 */
export function guardSiteUrl({ siteUrl = SITE_URL, write = (line) => process.stderr.write(`${line}\n`), exit = (code) => process.exit(code) } = {}) {
  const check = checkSiteUrl(siteUrl);
  if (!check.ok) {
    write(check.error);
    exit(1);
  } else if (check.notice) {
    write(check.notice);
  }
  return check;
}
