import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveOnPath } from './portable-exec.js';
import { findGitRoot } from './project.js';
import { loadConfig } from './user-config.js';
import { cleanText, agentLabel } from './clean-text.js';

/**
 * The Restless MCP server, and what it takes to add it to a coding agent.
 *
 * Everything here only READS. It works out, for one agent, whether the server
 * is already there, the exact command that would add it, and the file that
 * command changes, so `steps/mcp.js` can say all of that before anyone is
 * asked anything. Nothing in this file runs a command or writes a file.
 *
 * WHAT IS READ IS NOT OURS. A server's name is a key in a settings file, and
 * one of those files (`.mcp.json`, `.cursor/mcp.json`) is in the repo, where
 * anyone who can commit can write it. Names and paths are compared as they
 * are, and leave this file only as one clean line (`shown`), so a name with
 * a newline or a terminal escape in it can't put a line of its own in front
 * of a person or a coding agent. A name from a file in the repo doesn't leave
 * at all: one clean line can still read as an instruction.
 *
 * A No to the question `init` asks is kept in the CLI's own config, and it
 * covers more than the question: after it, nothing the CLI prints brings the
 * server up again on this machine (see `mcpDeclined`). `npx restless mcp`
 * still works for someone who changes their mind.
 *
 * The one rule the rest follows: an agent's settings belong to the person.
 * They are never changed without a yes, and never because a flag arrived on
 * a copied command.
 */

export const MCP_URL = 'https://build.restless.ai/mcp';

/**
 * The name the dashboard's own install row uses (`SELF_MCP_SERVER_NAME` in
 * the app's `src/lib/mcp/selfMcp.ts`), so the CLI and the dashboard add the
 * same entry. Another surface installs the same URL as `restless-docs`, which
 * is why an existing install is looked for by URL, under any name.
 */
export const MCP_NAME = 'restless-admin';

export const MCP_AGENTS = ['claude', 'codex', 'cursor'];
export const CLAUDE_SCOPES = ['user', 'local', 'project'];

const LABELS = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' };

/** Has this machine answered No? Then it is not mentioned again, anywhere. */
export const mcpDeclined = () => Boolean(loadConfig().mcp?.declined);

/** What the server is for, in the one line the question leads with. */
export const WHAT_IT_DOES = "It lets your agent read your API's docs and request logs in Restless.";

/** Break a sentence into lines that fit a terminal, so nothing wraps mid-word. */
function wrap(text, width = 76) {
  const lines = [''];
  for (const word of text.split(' ')) {
    const last = lines[lines.length - 1];
    if (last && last.length + word.length + 1 > width) lines.push(word);
    else lines[lines.length - 1] = last ? `${last} ${word}` : word;
  }
  return lines;
}

/**
 * What it can reach, said before anyone answers. `opensBrowser` is Codex:
 * its add command signs in as part of adding, so sign-in isn't a later step.
 */
export function accessLines(target) {
  const when = target?.opensBrowser
    ? `Signed in (${target.label} opens your browser for this as it adds the server)`
    : 'Signed in (a separate step, in your browser)';
  return [
    "Signed out, it can only search Restless's own API docs.",
    ...wrap(`${when}, it can read your projects and their request logs, and call the Restless API as you, including calls that change your projects.`),
  ];
}

// ── Reading what is already there ─────────────────────────────────────────

/** A name or a path on its way to the screen or a `--json` result: one clean line. */
const shown = (value, max = 300) => cleanText(value, { max });

const norm = (url) => String(url ?? '').trim().replace(/\/+$/, '').toLowerCase();
const isOurs = (url) => norm(url) === norm(MCP_URL);

/** `~/...` for a path under the home directory: what a person recognizes. */
export function tilde(file) {
  const home = os.homedir();
  if (!home || !file.startsWith(home + path.sep)) return file;
  return `~/${file.slice(home.length + 1).split(path.sep).join('/')}`;
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** Is `command` on PATH? No process is started to find out. */
export function onPath(command, { env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32') return Boolean(resolveOnPath(command, env));
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, command);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return true;
    } catch {}
  }
  return false;
}

function repoRoot(cwd) {
  const root = findGitRoot(cwd) || cwd;
  try { return fs.realpathSync(root); } catch { return root; }
}

const samePath = (a, b) => {
  const flat = (p) => {
    const s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  return flat(a) === flat(b);
};

/** The entries of one `mcpServers` object, as `{ name, url, scope, file }`. */
function jsonServers(servers, scope, file) {
  if (!servers || typeof servers !== 'object') return [];
  return Object.entries(servers).map(([name, entry]) => {
    // A remote server run through a local bridge (`npx mcp-remote <url>`)
    // names the URL in its arguments instead.
    const fromArgs = Array.isArray(entry?.args) ? entry.args.find(isOurs) : null;
    return { name, url: entry?.url || entry?.serverUrl || fromArgs || null, scope, file };
  });
}

/** Where Claude Code keeps its settings. `CLAUDE_CONFIG_DIR` moves the file. */
export function claudeConfigFile(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');
}

/** Every MCP server Claude Code would load in `cwd`: user, this project, and the repo's own. */
function claudeServers({ cwd, env }) {
  const file = claudeConfigFile(env);
  const config = readJson(file) || {};
  const root = repoRoot(cwd);
  const out = jsonServers(config.mcpServers, 'user', file);
  // The `local` scope is keyed by the project's root directory.
  for (const [dir, project] of Object.entries(config.projects || {})) {
    if (samePath(dir, root)) out.push(...jsonServers(project?.mcpServers, 'local', file));
  }
  const shared = path.join(root, '.mcp.json');
  out.push(...jsonServers(readJson(shared)?.mcpServers, 'project', shared));
  return out;
}

export function codexConfigFile(env = process.env) {
  return path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
}

const TOML_NAME = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))/;
const tomlName = (text) => {
  const m = TOML_NAME.exec(text);
  return m ? m[1] || m[2] || m[3] : null;
};

/**
 * The MCP servers in Codex's `config.toml`.
 *
 * Not a TOML parser: it finds the `[mcp_servers.<name>]` tables and whether
 * one of them names our URL, which is all that is asked of it. Anything it
 * can't read is "not found", and `codex mcp get` is asked again before
 * anything is added (see `steps/mcp.js`), because `codex mcp add` replaces an
 * entry of the same name without a word.
 */
function codexServers({ env }) {
  const file = codexConfigFile(env);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const found = new Map();
  const entry = (name) => {
    if (!found.has(name)) found.set(name, { name, url: null, scope: 'user', file });
    return found.get(name);
  };
  let table = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?/.exec(line);
    if (header) {
      table = tomlName(header[1]);
      if (table) entry(table);
      continue;
    }
    // The dotted form: `mcp_servers.<name>.url = "..."`.
    const name = tomlName(line) || table;
    if (tomlName(line)) entry(name);
    const quoted = /["']([^"']+)["']/g;
    for (let m = quoted.exec(line); m; m = quoted.exec(line)) {
      // Our URL outside any table we recognize still means "already there".
      if (isOurs(m[1])) entry(name ?? '').url = m[1];
    }
  }
  return [...found.values()];
}

function cursorFiles({ cwd }) {
  return [path.join(os.homedir(), '.cursor', 'mcp.json'), path.join(repoRoot(cwd), '.cursor', 'mcp.json')];
}

function cursorServers({ cwd }) {
  const [user, project] = cursorFiles({ cwd });
  return [
    ...jsonServers(readJson(user)?.mcpServers, 'user', user),
    ...jsonServers(readJson(project)?.mcpServers, 'project', project),
  ];
}

function isInstalled(agent, { env }) {
  if (agent === 'cursor') {
    return onPath('cursor', { env }) || onPath('cursor-agent', { env })
      || fs.existsSync(path.join(os.homedir(), '.cursor'));
  }
  return onPath(agent, { env });
}

// ── What adding it would do ───────────────────────────────────────────────

/**
 * Cursor's install link: the same one the dashboard's button opens.
 * `cursor://anysphere.cursor-deeplink/mcp/install?name=<name>&config=<base64 JSON>`
 */
function cursorLink() {
  const config = Buffer.from(JSON.stringify({ url: MCP_URL, type: 'http' })).toString('base64');
  return `cursor://anysphere.cursor-deeplink/mcp/install?${new URLSearchParams({ name: MCP_NAME, config })}`;
}

const quote = (arg) => (/[\s"']/.test(arg) ? JSON.stringify(arg) : arg);

/**
 * Everything about adding the server to one agent, without doing it.
 *
 * `status` is one of:
 *   ready          the command below would add it
 *   configured     the URL is already there (`existing` says under what name)
 *   name-taken     an entry called `restless-admin` points somewhere else
 *   manual         Cursor: there is no add command, so steps are printed
 *   not-installed  the agent isn't on this machine
 *
 * `scope` is Claude Code's. `user` is the default: see `steps/mcp.js`.
 */
export function planFor(agent, { cwd = process.cwd(), env = process.env, scope = 'user' } = {}) {
  const label = LABELS[agent];
  const target = { agent, label, name: MCP_NAME, url: MCP_URL, installed: isInstalled(agent, { env }) };

  let servers = [];
  if (agent === 'claude') {
    const args = ['mcp', 'add', '--transport', 'http', '--scope', scope, MCP_NAME, MCP_URL];
    const inRepo = scope === 'project';
    Object.assign(target, {
      bin: 'claude',
      args,
      scope,
      inRepo,
      file: inRepo ? '.mcp.json' : tilde(claudeConfigFile(env)),
      fileNote: {
        user: 'your Claude Code settings, for every project on this machine',
        local: 'your Claude Code settings, for this project only',
        project: 'a file in this repo, shared with everyone who works in it',
      }[scope],
      opensBrowser: false,
      signIn: ['mcp', 'login', MCP_NAME],
      signInWithout: `start Claude Code, run /mcp, and choose ${MCP_NAME}`,
      remove: `claude mcp remove ${MCP_NAME}`,
    });
    servers = claudeServers({ cwd, env });
  } else if (agent === 'codex') {
    Object.assign(target, {
      bin: 'codex',
      args: ['mcp', 'add', MCP_NAME, '--url', MCP_URL],
      scope: 'user',
      inRepo: false,
      file: tilde(codexConfigFile(env)),
      fileNote: 'your Codex settings, for every project on this machine',
      // `codex mcp add --url` starts the OAuth sign-in itself when the server
      // supports it, and has no flag to leave that out.
      opensBrowser: true,
      signIn: ['mcp', 'login', MCP_NAME],
      signInWithout: `update Codex, then run codex mcp login ${MCP_NAME}`,
      remove: `codex mcp remove ${MCP_NAME}`,
    });
    servers = codexServers({ env });
  } else {
    Object.assign(target, {
      scope: 'user',
      inRepo: false,
      file: tilde(cursorFiles({ cwd })[0]),
      link: cursorLink(),
      snippet: JSON.stringify({ mcpServers: { [MCP_NAME]: { url: MCP_URL } } }, null, 2),
    });
    servers = cursorServers({ cwd });
  }

  if (target.bin) {
    target.command = [target.bin, ...target.args].map(quote).join(' ');
    target.signInCommand = [target.bin, ...target.signIn].join(' ');
  }

  const existing = servers.find((s) => isOurs(s.url));
  // Claude Code keeps a name per scope and refuses a second one in the same
  // scope. Codex has one scope and would replace it, so it counts everywhere.
  const taken = servers.find((s) => s.name === MCP_NAME && (agent !== 'claude' || s.scope === scope));
  target.file = shown(target.file);
  if (existing) {
    target.status = 'configured';
    // `project` is a file in the repo. Its server names are text that anyone
    // who can commit chose, so they are not shown at all: the file is named
    // instead. A name from the person's own settings is theirs, and is shown.
    target.existing = {
      ...(existing.scope !== 'project' && { name: shown(existing.name, 80) }),
      scope: existing.scope,
      file: shown(existing.scope === 'project' ? path.relative(repoRoot(cwd), existing.file) : tilde(existing.file)),
    };
  } else if (!target.installed) target.status = 'not-installed';
  else if (taken) target.status = 'name-taken';
  else target.status = agent === 'cursor' ? 'manual' : 'ready';
  return target;
}

/** The agents on this machine, in the order they're offered. */
export function detectedAgents({ env = process.env } = {}) {
  return MCP_AGENTS.filter((agent) => isInstalled(agent, { env }));
}

// ── What a coding agent is told ───────────────────────────────────────────

/**
 * What the playbook says about the server, or '' when there is nothing to
 * say: the agent reading it already has it, or this machine has said No.
 *
 * Deliberately not a setup step. Setup finishes first and is a complete
 * success without this; the agent is told it may mention the server once,
 * afterwards, as something the person can do next. The CLI can't ask a yes/no
 * question through an agent, so the agent is told what to say and the one
 * command to run on a yes.
 */
export function mcpPlaybookStep({ cli, agentSlug = null, cwd = process.cwd(), env = process.env }) {
  if (mcpDeclined()) return '';
  const npx = (cmd) => `npx ${cli} ${cmd}`;
  const known = agentSlug === 'claude' || agentSlug === 'codex';
  const target = known ? planFor(agentSlug, { cwd, env }) : null;
  if (target?.status === 'configured') return '';
  const ready = target?.status === 'ready';
  const who = ready ? target.label : 'their coding agent';

  const head = `## Once setup is done - a possible next step

This is not a setup step. Setup is finished when step 4 is, and it is a
complete success whether or not this ever happens. Don't start on it before
then.

The Restless MCP server lets ${who} work with this API from now on: reading
its docs and its request logs in Restless. When you tell the user setup is
done, mention it once as something they can do next. (If your wrap-up ends on
a claim link, the link still goes last.)

- Don't present it as required, or as unfinished setup.
- Don't add it yourself, by any command, unless they say yes. It changes their
  coding agent's settings, and those are theirs to change.
- If they say no, or say nothing, leave it there. Don't ask again.
`;

  if (ready) {
    const browser = target.opensBrowser
      ? `- ${target.label} opens their browser to sign in to Restless as part of that command.
  Signed in, the server can read their projects and request logs, and call the
  Restless API as them, including calls that change their projects.`
      : `- Signing in is a separate step in their browser (\`${target.signInCommand}\`), and theirs
  to run. Signed out, the server only searches Restless's own API docs. Signed in,
  it can read their projects and request logs, and call the Restless API as
  them, including calls that change their projects.`;
    return `${head}
What a yes does, so you can tell them:

- It runs \`${target.command}\`.
- That changes \`${agentLabel(target.file, { max: 200 })}\` (${target.fileNote}).
  Nothing in this repo changes.
${browser}
- \`${target.remove}\` removes it again.

Only if they say yes:

\`\`\`
${npx(`mcp --agent ${agentSlug} --yes`)}
\`\`\`

Then tell them ${target.label} needs a restart (or a new session) to see the server.
`;
  }

  return `${head}
To see what a yes would do, so you can tell them, run this. As printed it
changes nothing:

\`\`\`
${npx('mcp')}
\`\`\`

It lists, for each coding agent on this machine, the exact command it would run
and the file that command changes, and it exits 1 because nothing was
confirmed: that is the listing, not a failure. Once they sign in, the server
can read their projects and request logs and call the Restless API as them.

Only if they say yes, run \`${npx('mcp --agent <claude|codex> --yes')}\` for the agent
they named. For Cursor, \`${npx('mcp --agent cursor')}\` prints the steps for the user to
follow; it does not change Cursor's settings.
`;
}
