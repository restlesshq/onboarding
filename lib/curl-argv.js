/**
 * A curl command line as an argument list, for running curl WITHOUT a shell.
 *
 * The test step runs curl commands whose text comes from the repo: a
 * `testCurl` saved in `.restless/settings.json`, and paths out of the
 * OpenAPI file. Handed to a shell, a path like `/pets;touch x` or a saved
 * `curl $(...)` runs whatever it says. So the text is split into arguments
 * here and curl is started directly, and only the few options a test request
 * needs are let through: nothing that reads or writes a file, reads a config,
 * or adds a second address.
 *
 * curl has more ways to read a file than its options show, so the values are
 * checked too: `-d @file`, `-H @file`, `--url-query @file` and
 * `--url-query name@file` all send a file's contents. The address must be
 * `http://` or `https://` (curl also speaks `file://`) and must parse as a
 * URL, and every command starts with `--globoff` and `--proto =http,https`,
 * so `{a,b}` and `[1-100]` in an address are text and not a list of requests,
 * and no other protocol is spoken even after a redirect.
 *
 * Returns the arguments after `curl`, or null when the text is not a plain
 * curl command of that shape. A caller with null falls back to its own probe.
 */

// Options with no value, and options that take one.
const BARE = new Set(['-i', '--include', '-s', '--silent', '-S', '--show-error', '-G', '--get', '-sS', '-Ss', '-is', '-si', '-isS', '-iS', '-Si']);
const VALUED = new Set(['-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--url-query', '--max-time', '-m']);
// A value that starts with `@` names a file to send, for a body and for a header.
const AT_READS_FILE = new Set(['-d', '--data', '--data-raw', '-H', '--header']);
const SECONDS = new Set(['--max-time', '-m']);
// What every command starts with, whatever the text said.
const ALWAYS = ['--globoff', '--proto', '=http,https', '--proto-redir', '=http,https'];
const BODY = new Set(['-d', '--data', '--data-raw']);
const METHOD = new Set(['-X', '--request']);

/**
 * `--url-query` takes `name=content`, `+content`, `content`, `@file` and
 * `name@file`. curl looks for `=` first: with one, nothing is read from disk.
 * Without one, an `@` anywhere means a file.
 */
function queryReadsFile(value) {
  return !value.startsWith('+') && !value.includes('=') && value.includes('@');
}

/** Split on spaces the way a POSIX shell would, with quotes; null on anything a shell would act on. */
export function splitWords(text) {
  const words = [];
  let word = '';
  let open = false; // a word has started, even an empty quoted one
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r' || ch === '\0') return null;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '$' || ch === '`') return null;
      else if (ch === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) word += text[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      open = true;
    } else if (ch === ' ' || ch === '\t') {
      if (open) words.push(word);
      word = '';
      open = false;
    } else if ('$`;|&<>()\\'.includes(ch)) {
      // Unquoted, each of these makes a shell do something other than pass
      // the text on. No shell runs here, so the line would not mean what it
      // says: refuse it. (`?`, `{}` and the like are plain text in a URL.)
      return null;
    } else {
      word += ch;
      open = true;
    }
  }
  if (quote) return null;
  if (open) words.push(word);
  return words;
}

/**
 * The address as curl and this code must both read it: `http://` or
 * `https://`, no user or password before the host, and nothing two URL
 * parsers disagree on (a backslash, a space or a control character).
 */
function parseAddress(word) {
  if (!/^https?:\/\//i.test(word) || /[\\\s\u0000-\u001f\u007f]/.test(word)) return null;
  let url;
  try { url = new URL(word); } catch { return null; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || !url.hostname) return null;
  return url;
}

/** The command taken apart: curl's arguments, the parsed address, the method and whether it sends a body. */
function parseCurl(command) {
  const words = splitWords(String(command || '').trim());
  if (!words || words[0] !== 'curl') return null;
  const args = [...ALWAYS];
  let address = null;
  let method = 'GET';
  let body = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (BARE.has(word)) {
      args.push(word);
    } else if (VALUED.has(word)) {
      const value = words[++i];
      if (value === undefined) return null;
      if (AT_READS_FILE.has(word) && value.trimStart().startsWith('@')) return null;
      if (word === '--url-query' && queryReadsFile(value)) return null;
      if (SECONDS.has(word) && !/^\d{1,3}(\.\d+)?$/.test(value)) return null;
      if (METHOD.has(word)) method = value.toUpperCase();
      if (BODY.has(word)) body = true;
      args.push(word, value);
    } else if (word.startsWith('-')) {
      return null;
    } else {
      // One address, passed with `--url` so curl can never read it as an option.
      if (address) return null;
      address = parseAddress(word);
      if (!address) return null;
      args.push('--url', word);
    }
  }
  return address ? { args, address, method, body } : null;
}

export function curlArgv(command) {
  return parseCurl(command)?.args ?? null;
}

/** The one address a plain curl command goes to, as a parsed URL; null when it is not such a command. */
export function curlAddress(command) {
  return parseCurl(command)?.address ?? null;
}

/** A plain curl command that only reads: GET or HEAD, with no body. */
export function curlOnlyReads(command) {
  const parsed = parseCurl(command);
  return !!parsed && !parsed.body && (parsed.method === 'GET' || parsed.method === 'HEAD');
}
