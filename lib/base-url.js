/**
 * What counts as a base URL that may be published as an API's address, and
 * the gate a spec's `servers[0].url` goes through before it is recorded.
 *
 * Finding the address is `lib/base-url-ladder.js` and `lib/base-url-scan.js`.
 */

import { cleanText } from './clean-text.js';

// A base URL is printed, saved to settings and posted. Whitespace or a
// control character inside one is never an address: it is a second line.
const NOT_URL_TEXT_RE = /[\s\u0000-\u001f\u007f-\u009f]/;
const PLAIN_ASCII_RE = /^[\x21-\x7e]+$/;

// Hosts that appear in READMEs and configs but are never someone's API.
const NEVER_HOSTS = [
  'localhost', '127.0.0.1', '0.0.0.0', '::1',
  'example.com', 'example.org', 'acme.com',
  'github.com', 'raw.githubusercontent.com', 'gitlab.com',
  'npmjs.com', 'www.npmjs.com', 'img.shields.io', 'shields.io',
  'codecov.io', 'travis-ci.org', 'circleci.com', 'badge.fury.io',
  'openapis.org', 'spec.openapis.org', 'json-schema.org', 'swagger.io',
  'opensource.org', 'choosealicense.com', 'nodejs.org', 'npmtrends.com',
];

/** Is this a URL we'd be willing to show as someone's production API? */
export function isPlausibleBaseUrl(url) {
  if (!url || typeof url !== 'string') return false;
  // `new URL` drops tabs and newlines without a word, so they are refused first.
  if (NOT_URL_TEXT_RE.test(url.trim())) return false;
  let u;
  try { u = new URL(url.trim()); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const host = u.hostname.toLowerCase();
  if (NEVER_HOSTS.includes(host)) return false;
  if (host.endsWith('.local') || host.endsWith('.internal')) return false;
  // A bare hostname with no dot is a container/service name, not public.
  if (!host.includes('.')) return false;
  // Private / loopback / link-local IPv4 ranges are dev addresses.
  if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)\d/.test(host)) return false;
  return true;
}

/** Trailing slashes only ever cause double-slash bugs downstream. */
export function normalize(url) {
  if (!url) return null;
  const trimmed = String(url).trim().replace(/[)>,.'"`]+$/, '');
  if (!isPlausibleBaseUrl(trimmed)) return null;
  // Plain ASCII stays as written (`{version}` and all). Anything else is
  // taken from the parsed URL: a punycode host and a percent-encoded path.
  const text = PLAIN_ASCII_RE.test(trimmed) ? trimmed : new URL(trimmed).href;
  return text.replace(/\/+$/, '');
}

/**
 * Gate for a spec that is about to be recorded and eventually uploaded:
 * is `servers[0].url` something we're willing to publish as this API's
 * base URL? Three outcomes:
 *
 *   ok + url       - a plausible public URL (normalized).
 *   ok + relative  - a path-only server ("/", "/v1"): the honest form for
 *                    an API with no public URL. Nothing to publish.
 *   not ok         - localhost, a loopback/container host, a dev port -
 *                    an address that must not ship to the dashboard.
 *
 * A missing/empty servers array is fine (OAS defaults it to "/").
 */
export function checkOasServers(oas) {
  const first = oas?.servers?.[0]?.url;
  if (!first || typeof first !== 'string' || !first.trim()) return { ok: true, url: null };
  const url = first.trim();
  if (url.startsWith('/')) return { ok: true, url: cleanText(url), relative: true };
  const normalized = isPlausibleBaseUrl(url) ? normalize(url) : null;
  if (normalized) return { ok: true, url: normalized };
  return { ok: false, url: cleanText(url) };
}
