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
 * Returns the arguments after `curl`, or null when the text is not a plain
 * curl command of that shape. A caller with null falls back to its own probe.
 */

// Options with no value, and options that take one. `-d` family values that
// start with `@` name a file to send, so those are refused below.
const BARE = new Set(['-i', '--include', '-s', '--silent', '-S', '--show-error', '-G', '--get', '-sS', '-Ss', '-is', '-si', '-isS', '-iS', '-Si']);
const VALUED = new Set(['-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--url-query', '--max-time', '-m']);
const SENDS_BODY = new Set(['-d', '--data', '--data-raw']);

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

export function curlArgv(command) {
  const words = splitWords(String(command || '').trim());
  if (!words || words[0] !== 'curl') return null;
  const args = [];
  let urls = 0;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (BARE.has(word)) {
      args.push(word);
    } else if (VALUED.has(word)) {
      const value = words[++i];
      if (value === undefined) return null;
      if (SENDS_BODY.has(word) && value.startsWith('@')) return null;
      args.push(word, value);
    } else if (word.startsWith('-')) {
      return null;
    } else {
      // One address, passed with `--url` so curl can never read it as an option.
      if (++urls > 1) return null;
      args.push('--url', word);
    }
  }
  return urls === 1 ? args : null;
}
