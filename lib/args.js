/**
 * Reading flags off argv.
 *
 * One implementation because a flag that means one thing to `register` and
 * another to `update` is a bug waiting to happen: both used to carry their own
 * copy of the same "is the next token a value or the next flag" logic.
 */

/**
 * Look up `--flag <value>`.
 *
 * Returns `{ present, value }` so a caller can tell the two failure modes
 * apart. `--base-url` with nothing after it is `{ present: true, value: null }`
 * - which is a mistake worth reporting, not the same thing as not passing the
 * flag at all. A flag is never allowed to swallow the next flag as its value.
 *
 * `--flag=value` is the same flag in one token. Read here so that it is never
 * silently dropped: `mcp --agent=codex --yes` taken as "no agent named" would
 * change the settings of whichever agent happened to be installed.
 */
export function readFlag(argv, flag) {
  const i = argv.indexOf(flag);
  if (i === -1) {
    const joined = argv.find((a) => typeof a === 'string' && a.startsWith(`${flag}=`));
    if (joined === undefined) return { present: false, value: null };
    return { present: true, value: joined.slice(flag.length + 1) || null };
  }
  const next = argv[i + 1];
  if (!next || next.startsWith('-')) return { present: true, value: null };
  return { present: true, value: next };
}

/**
 * The lenient form: the value, or null whether the flag was absent or empty.
 * Fine where a missing value can only mean "fall back to the default", which
 * is how the `register` / `verify` / `debug` flags read it.
 */
export function flagValue(argv, flag) {
  return readFlag(argv, flag).value;
}

const INIT_WORDS = ['init', 'setup', 'supercharge'];

/**
 * Which `init:<thing>` sub-command argv names, or null.
 *
 * Setup commands beyond the main flow are namespaced with a colon
 * (`init:events`, `init:cli`), and the spaced form (`init events`) selects the
 * same command, as does either form under an `init` alias (`setup:cli`).
 * Returns `{ name, rest }`, where `rest` is argv after the command.
 */
export function initSubcommand(argv, names) {
  const word = argv[2] || '';
  const colon = word.indexOf(':');
  if (colon !== -1) {
    const name = word.slice(colon + 1);
    if (INIT_WORDS.includes(word.slice(0, colon)) && names.includes(name)) return { name, rest: argv.slice(3) };
    return null;
  }
  if (INIT_WORDS.includes(word) && names.includes(argv[3])) return { name: argv[3], rest: argv.slice(4) };
  return null;
}

/**
 * The first positional argument after the command, if it isn't a flag.
 *
 * `update --base-url https://x` must not read "--base-url" as a project id and
 * fail with "no API with that projectId".
 */
export function positionalArg(argv, index) {
  const val = argv[index];
  if (!val || val.startsWith('-')) return null;
  return val;
}
