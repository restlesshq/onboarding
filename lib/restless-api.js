import { SITE_URL } from './config.js';
import { cleanText } from './clean-text.js';

/**
 * Minimal client for the Restless public REST API (`/api/v1/*`).
 *
 * Auth is a personal API key (`rk_live_...`, created in the dashboard under
 * Account > API keys) sent as a Bearer token. This is NOT the project write
 * key (`RESTLESS_KEY`, `rstlss_...`) the SDK uploads logs with - the two are
 * separate credentials and neither works in place of the other.
 *
 * Responses use one envelope: `{ data }` on success and
 * `{ error: { code, message } }` on failure. `apiRequest` unwraps the first
 * and throws the second as an `ApiRequestError`, so callers only ever see a
 * payload or a readable error.
 */

export const API_KEY_ENV = 'RESTLESS_API_KEY';
export const API_KEY_PREFIX = 'rk_';
export const API_KEYS_URL = `${SITE_URL}/account/api-keys`;

export class ApiRequestError extends Error {
  constructor({ status, code, message }) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

/** Cheap shape check, so a write key pasted by mistake fails with a useful message. */
export function looksLikeApiKey(value) {
  return typeof value === 'string' && value.startsWith(API_KEY_PREFIX);
}

/**
 * One request to `/api/v1<path>`. Returns the unwrapped payload. Throws
 * `ApiRequestError` carrying the server's own `code` and `message` on any
 * non-2xx, and on a network failure (status 0).
 */
export async function apiRequest({ method = 'GET', path, apiKey, body, fetchImpl = fetch, baseUrl = SITE_URL }) {
  const url = `${baseUrl}/api/v1${path}`;
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new ApiRequestError({
      status: 0,
      code: 'network_error',
      message: `Couldn't reach ${baseUrl}: ${err?.message || err}`,
    });
  }

  let payload = null;
  try { payload = await res.json(); } catch {}

  if (!res.ok) {
    const error = payload?.error;
    throw new ApiRequestError({
      status: res.status,
      code: cleanText(error && error.code, { max: 60 }) || `http_${res.status}`,
      message: cleanText(error && error.message) || `Request failed (HTTP ${res.status}).`,
    });
  }
  // Tolerate a bare payload as well as the `{ data }` envelope.
  return payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
}

export const listProjects = (opts) => apiRequest({ ...opts, path: '/projects' });

export const getEventsConfig = ({ slug, ...opts }) =>
  apiRequest({ ...opts, path: `/projects/${encodeURIComponent(slug)}/events/config` });

export const putEventsConfig = ({ slug, config, ...opts }) =>
  apiRequest({ ...opts, method: 'PUT', path: `/projects/${encodeURIComponent(slug)}/events/config`, body: config });
