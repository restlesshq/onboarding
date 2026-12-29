/**
 * Text we did not write, made safe to print.
 *
 * A spec, a settings file in the repo, a reply from a server and a model's
 * answer can all hold anything: a newline followed by a line that looks like
 * ours, a terminal escape that writes to the clipboard, a character that
 * flips the reading direction. Everything of that kind that reaches the
 * terminal, a `--json` document or instructions for a coding agent goes
 * through `cleanText` first.
 */

// Whole escape sequences come out with their payload: an OSC (`ESC ]` up to
// BEL or `ESC \`), a DCS/PM/APC/SOS string, a CSI, or a lone two-byte escape.
const ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P^_X][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]?|\x1b[@-_]?/g;
// C0 and C1 controls (newlines and tabs with them), the Unicode line and
// paragraph separators, and the marks that reorder or hide text.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

// The Unicode tag block: invisible in a terminal, readable to a model.
const TAG_RE = /\udb40[\udc00-\udc7f]/g;

export const DEFAULT_MAX = 200;

/** One printable line, at most `max` characters. Never throws. */
export function cleanText(value, { max = DEFAULT_MAX } = {}) {
  if (value === null || value === undefined) return '';
  let text;
  try { text = typeof value === 'string' ? value : String(value); } catch { return ''; }
  const out = text.replace(ESCAPE_RE, '').replace(TAG_RE, '').replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (out.length <= max) return out;
  return `${Array.from(out).slice(0, Math.max(1, max - 1)).join('')}…`;
}

/** True when cleaning would change the text: it holds a newline, a control or escape, or is too long. */
export function needsCleaning(value, { max = DEFAULT_MAX } = {}) {
  return typeof value !== 'string' || cleanText(value, { max }) !== value;
}

/**
 * A project slug on its way into a URL: as the server sent it when it looks
 * like a slug, otherwise cleaned and percent-encoded so it stays one path
 * segment of our own address.
 */
export function slugForUrl(value) {
  const text = cleanText(value, { max: 100 });
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text) ? text : encodeURIComponent(text);
}

/**
 * True for text with a control character or a line break in it. A file or
 * folder can be named this way (git carries the name), and nothing with such
 * a name is scanned, recorded, printed or uploaded.
 */
export function hasControl(value) {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(String(value ?? ''));
}

/** True for text with a line break of any kind in it. */
export function hasLineBreak(value) {
  return /[\n\r\u000b\u000c\u0085\u2028\u2029]/.test(String(value ?? ''));
}

/**
 * A repo or server value on its way into instructions for a coding agent:
 * one clean line, short, and without the backticks and asterisks that would
 * end the code span or the bold it is shown in.
 */
export function agentLabel(value, { max = 80, stars = false } = {}) {
  // `stars` keeps asterisks, for a masked label (`g***@example.com`) shown in a code span.
  return cleanText(value, { max }).replace(stars ? /`/g : /[`*]/g, '').replace(/ {2,}/g, ' ').trim();
}
