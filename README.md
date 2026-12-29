# npx restless init

Restless makes sure every 🔴 400 Bad Request turns out 🟢 200 Okay.

It's not just another observability platform (although you can use it to see what your users are up to!).

Think of us more as an API success platform. We give humans, AI and you the tools to quickly make successful calls.

# Supported stacks

| language | frameworks |
| --- | --- |
| JavaScript / TypeScript | Express, Fastify, Koa, Hono, NestJS, Next.js (App or Pages Router) |
| Python | Flask, Django, FastAPI, Starlette, and anything else speaking WSGI or ASGI |
| Ruby | Rails, Sinatra, Hanami, Grape, Roda, and anything else speaking Rack |
| Go | net/http, chi, gorilla/mux, Echo, Gin |

A repo can hold more than one. A Django API behind a Next.js frontend is two
real APIs, and setup scans for both and asks which you meant rather than
picking for you.

If `npx restless init` finds only a language we can't wire yet (a `composer.json`,
`Cargo.toml`, `pom.xml`, and so on) it tells you and stops
rather than scanning a codebase it can't set up. The call it prints is the
fastest way to get your language moved up.

That check only fires when there is nothing supported to find, so a Python API
with a `package.json` for its frontend, or a Node API with Python build
scripts, are both unaffected. If it does misjudge your repo - an HTTP framework
we don't know by name, or a bare `node:http` server we couldn't see - skip it
and scan anyway:

```
RESTLESS_SKIP_STACK_CHECK=1 npx restless init
```

The same check notices a documentation site. A repo whose `package.json`
installs Docusaurus, VitePress, Mintlify or another docs generator, with
Markdown pages and nothing that serves HTTP, is the repo for your docs, not
your API, and setup says so instead of hunting for endpoints in it: a coding
agent is told to ask you where the API lives, and the interactive flow asks
whether to scan anyway. A docs site that also serves an API (Next.js API
routes, Astro endpoints, an Express server in the same repo) counts as an
API and is never stopped, and so does a repo that deploys serverless
functions (Serverless Framework, Firebase, Vercel, Netlify, Cloudflare
Workers). Spec tooling such as `rdme` or `@redocly/cli` is not treated as a
sign of a docs site. The same escape hatch applies if it misjudges yours.

# What lands in your project

 - `.restless/` - your API's OpenAPI spec plus the settings the SDK reads at
   startup. **Commit it with your code.** It's configuration, not a build
   artifact, and it holds no credentials.
 - `RESTLESS_KEY` in `.env` - your project's write key. Keep this out of git.

# A spec split across files

If your spec pulls parts of itself in from other files with `$ref`
(`$ref: ./paths/users.yaml`), the CLI bundles those in before it uploads, so the
dashboard gets one complete spec. Your files stay as they are. A spec with no
external refs is uploaded exactly as written. If a ref points at a file that
isn't there, setup says which one when you pick the spec, rather than uploading
a spec with holes in it.

The spec file, and every file a `$ref` names, has to be a `.yaml`, `.yml` or
`.json` file inside your repo that git does not ignore, not a dotfile and not
in a dot-folder (`.restless/` is the exception), and the spec itself has to
have `openapi` or `swagger` at the top. Anything else is refused by name and
nothing is uploaded. If your real spec is git-ignored on purpose (a generated
file, say), take it out of `.gitignore`, or copy it to a path git does not
ignore and run `npx restless update --oas <that file>`.

What gets uploaded, so there are no surprises:

 - "Has `openapi` or `swagger` at the top" is the whole test for being an
   OpenAPI document. A file with that key is sent as it is written, with
   everything else in it, comments included. Keep nothing in a spec file that
   you would not put on your docs site.
 - The git-ignore rule needs git. In a folder with no `.git`, nothing is
   "ignored", and every other rule above still applies.

# One API, several spec files

A Restless project is one API with one spec. If yours is split across several
spec files, setup lists "Combine your specs into one" as the last choice
whenever it finds more than one (picking a single spec is still the default).
Untick any that aren't part of this API, such as test fixtures, and it writes
the combined spec to `.restless/openapi.json`. Your files are only ever read.

 - Each one is bundled first if it's split across files with `$ref`s.
 - Swagger 2.0 is converted to OpenAPI 3.0, so it can be combined with OpenAPI 3.0 specs.
 - A component defined differently in two files is renamed with the file's name
   (`Error` in `billing.yaml` becomes `BillingError`), and setup lists every rename.
 - It refuses, and tells you why, when two files define the same endpoint, point
   at different servers (those are separate APIs, so set each up on its own), or
   mix OpenAPI 3.0 and 3.1.

`npx restless update` re-combines the same files the next time you refresh.

# Running inside a coding agent

If you run `npx restless init` inside Claude Code or Codex, it doesn't quietly drive
its own AI through your codebase. It prints the setup as instructions for the
agent you're already talking to, so the work happens in front of you: you see
every diff and can stop or redirect it. Your agent handles reading the code,
writing the spec, and wiring the middleware; these commands cover the parts
that shouldn't be improvised:

| command | what it does |
| ------- | ------------ |
| `npx restless guide [oas\|sdk]` | Prints the spec-writing / SDK-wiring instructions |
| `npx restless key [--email <e>]` | Registers the project and writes `RESTLESS_KEY` to `.env` |
| `npx restless register --oas <file>` | Records a spec in `.restless/settings.json` (rejects localhost servers) |
| `npx restless verify --url <url>` | Sends one request, confirms the SDK saw it, the log landed, and no owner-id placeholder remains |
| `npx restless login` | Prints the URL you open to claim the project (or claims it for you, after `init <token>`) |
| `npx restless mcp --agent <name> --yes` | Optional, and only after you say yes: [adds the Restless MCP server](#the-restless-mcp-server) to your agent |

Re-running is safe: an unchanged key keeps its existing project rather than
registering a new one - even when `.restless/` is gone, `npx restless key` re-adopts
the project this machine first registered the key to, and if the key on disk
can't be matched to any known project it mints a fresh key (replacing the `.env`
line) instead of re-registering the old one into a project its logs would never
reach. It writes the key straight to `.env` and never echoes it into the agent's
transcript; `--inline` prints it on stdout instead, but only for humans - under
a coding agent it refuses. It also reports whether git ignores that env file
(`envIgnoredByGit`). If git doesn't, or the file is already committed, it prints
a warning last, and `--json` carries it as `envWarning`: committing that file
would expose the key, how to fix it, and, for a coding agent, to tell you and
not commit it. It never edits your `.gitignore` itself.

`--email` records the address you sign in with, and `npx restless login` links
the unclaimed project to it once the spec and settings are uploaded. The claim
link `login` prints is still the way in, but if you lose it,
signing in to the dashboard with that email shows the project under Projects,
waiting for one click to add it. Your agent asks for the email and reads it
back before using it, since a typo would offer the project to someone else.

**Not Claude Code or Codex?** Those two announce themselves in the environment;
everything else we infer from a run whose input and output are both pipes,
which is what an agent's shell tool looks like. That's enough to hand over the
playbook instead of driving your repo from a hidden sub-agent, but it can't
tell us *which* tool you are - so name yourself and it gets recorded on the
project: `--agent cursor` on any command, or `RESTLESS_AGENT=cursor` in the
environment. Piping on purpose as a human? `RESTLESS_INTERACTIVE=1` opts back
out.

Running in a plain terminal? Setup asks whether it can use your local agent.
Answer "No, other options" to copy that same prompt for an agent elsewhere, set
it up by hand with the commands above, book a call, or ask questions first.

Want the guided flow instead, with the CLI doing the work? `npx restless init --self-drive`.

# After you've claimed a project

`npx restless init` stays safe to re-run, and it notices what's already there: an API
you've mapped is offered back to you instead of being re-scanned, and a project
you've already claimed finishes without asking you to claim it a second time.

Changing things afterwards is `npx restless update`, not another `init`. It edits
settings (name, base URL, visibility, request prefix) and refreshes your spec,
then pushes both to the dashboard.

Refreshing means whatever it meant the first time, because setup records where
your spec came from:

| your spec came from | what "refresh" does | checked automatically |
| ------------------- | ------------------- | --------------------- |
| a URL | re-fetches that URL | yes |
| a file you maintain | re-reads it. We never regenerate over your file | yes |
| a command or location you described | runs that again | yes |
| several specs you combined | re-reads and re-combines them | yes |
| your framework's generator | runs it again, then fills gaps from your routes | yes |
| our AI reading your routes | reads them again | on request |

Anything with a source to go back to gets checked before `update` asks you
anything, so it opens with whether your spec actually changed:

```
$ npx restless update
  Your spec changed (3 endpoints now)

    + GET /pets/{id}
    + POST /pets

  Update the spec and sync your settings? [Y/n]
```

Say no and you get the full menu instead.

Nothing touches your spec before you answer, on any path through `update`: every
refresh - re-fetching a URL, replaying a recorded command, regenerating from your
routes - is written to a scratch directory and only moved into place once you
agree. If it fails, or you say no, the file you already had is exactly as it was.

It checks the dashboard too, which is the other way a spec goes out of date:

```
$ npx restless update
  ! Your dashboard is missing 2 endpoints that your spec has:
    + GET /api/v1/projects/{}/feedback
    + PATCH /api/v1/projects/{}/feedback/{}

  Your local .restless/openapi.json is already up to date.

  Push it to the dashboard? [Y/n]
```

Those are separate questions. Your local file can be perfectly current while the
dashboard serves something from weeks ago, and that's the one you notice, because
it's what your docs and AI chat answer from. Comparing needs an authorized
session, so if this machine hasn't been authorized yet the check says so instead
of guessing.

When there's genuinely nothing to do, it says so and ends:

```
  ✓ Your spec is unchanged (34 endpoints).
  ✓ Your dashboard is serving this version.

  Press Enter to exit, or s to edit settings.
```

The exception is a spec our AI wrote from your routes. There's no source to go
back to, so re-checking it means reading your whole codebase again from scratch
- a decision rather than a status check. You'll see what you have and can ask
for that explicitly.

If a refresh would remove endpoints from your docs, it says so and asks.
Regenerating from your routes is always available as an explicit choice, and it
writes to `.restless/openapi.json` rather than overwriting a spec you wrote
yourself - when that changes which file your project points at, the confirm says
so before you answer, not afterwards.

`update` also runs without prompts when you tell it exactly what to do, which is
what a coding agent or a CI job needs. Run it inside Claude Code or Codex with
no flags and it prints these rather than trying to drive a picker nobody can
answer:

```
npx restless update --status --json     # did the spec change? writes nothing
npx restless update --refresh --json    # re-run its source, then push spec + settings
npx restless update --oas <file|url>    # point at a different spec and push it
npx restless update --base-url https://api.acme.com   # also sets a generated spec's servers, then pushes it
npx restless update --sync              # push settings with no edits
```

Also `--name`, `--internal` / `--external`, `--prefix`, and `--project <id>` to
pick one API in a multi-API repo.

`--status` is the read-only one: no writes, nothing pushed. It answers two
separate questions, because they have different answers:

```json
{
  "specChanged": false,
  "dashboard": { "behind": true, "missing": ["GET /api/v1/projects/{}/feedback"] }
}
```

`specChanged` is "is my local file stale against its own source". `dashboard` is
"is what Restless serves stale against my local file". It never triggers a
browser login, so `dashboard.status` is `unauthorized` when this machine has no
session yet.

It's deliberately narrower than what the interactive flow checks. A URL or a
file it can answer instantly; re-running a recorded command or a framework
generator needs an agent, and having a status check spawn one defeats the point
of asking first. Those report `checkable: false` and point at `--refresh`, which
is the explicit "yes, do the expensive thing".

Local edits are saved before anything is pushed, so a sync that can't reach us
never discards them: `--json` reports `synced` separately from `ok` and says why.
Authorizing a machine needs a browser once; after that the session is reused for
24 hours.

# Feedback for an API's maintainers

Every request through Restless gets an id, and that id is enough to send the
people who run the API a note about it. No sign-in, no project id:

```
$ npx restless feedback pets-3f1c…-9a2e --message "the pagination params are confusing"
  ✓ Feedback sent to this API's maintainers.
```

Run it with no `--message` at a terminal and it asks for one, asks for your
email so they can reply (suggesting your `git config user.email`), and sends
the note as soon as you've answered. Under a coding agent it never prompts:
with `--message` missing it tells the agent what to collect from you and the
command to run, then exits non-zero. `--context` adds what you were doing,
`--email` sets your reply address, and `--json` prints the server's response
as JSON for scripts. The note lands on the project's API Feedback page
labelled as coming from the CLI, with the request attached. Unlike `debug`,
there's no five-minute window: a note about this morning's call still lands.

# A feedback command in your own CLI

If you ship a CLI for your API, `init:cli` gives it a `feedback` command, so its
users (and the coding agents driving it) can tell you what confused them:

```
$ npx restless init:cli
```

(`npx restless init cli`, with a space, runs the same command.)

Run it in your CLI's repo. It finds the CLI (a Node package with a `bin`, or a
Go, Python, Rust or Ruby one; in a monorepo it asks which, or takes
`--dir <path>`), signs you in and asks which project
the notes belong to (`--project <slug>` skips the question), then shows what it
will do and asks before changing anything:

- **oclif CLIs** get [`@restlessai/cli-sdk`](https://www.npmjs.com/package/@restlessai/cli-sdk)
  registered as an oclif plugin, with a `restless` block naming your project and
  the plugin commands your CLI opts into (`"commands": ["feedback"]`), so a later
  upgrade never adds a command you didn't ask for.
- **Any other Node CLI** gets the same package, and your local AI adds a
  `feedback` command built on it that follows your CLI's own conventions for
  commands, flags, help and exit codes.
- **Go, Python, Rust and Ruby CLIs** have no package to install: your local AI
  writes a `feedback` command in your CLI's language that posts the note straight
  to `https://<project>.restlessdocs.com/feedback`, using the HTTP client your
  CLI already has (the standard library in Go, Python and Ruby). Set
  `RESTLESS_FEEDBACK_URL` to point it somewhere else while testing.

Node CLIs install with your package manager (npm, pnpm, yarn or bun). Either
way the changes are left uncommitted for you to review. Notes arrive on your project's API
Feedback page, labelled with your CLI's name and version. Running it again on a
CLI that already has the command changes nothing.

Under a coding agent it doesn't spawn a second AI: it prints the steps, filled
in for your project, for the agent you're using to do in the open.

# Always the newest version

npm does this for you. A plain `npx restless` asks the registry for the latest
version each time and runs it, even when an older copy is in its cache (tested
with npm 9.9, 10.9 and 11.19; this package needs Node 22.19 or newer, which
comes with npm 10).

The CLI itself never downloads or starts another copy. It only tells you when
it can see that it is old: each command asks the npm registry what the latest
version is, and if the copy that is running is older it prints one line on
stderr and carries on with your command:

```
restless 0.13.1 is available (this is 0.13.0).
```

You would see that with an old npm that kept a cached copy, or with a copy
installed in your project or globally, where the line also says to update your
installed copy.

 - **It never gets in the way.** The check has one second. Offline, a slow
   network or an error all mean it carries on without a word.
 - **It leaves a version you chose alone.** `npx restless@0.12.0` runs 0.12.0,
   and is not checked.
 - **It does nothing with the answer but print it.** The registry is the one
   npm is set to, which a repo's `.npmrc` can change. The worst that can do
   is make the note appear.
 - **`help` and `version` don't check.**
 - **To turn it off**, set `RESTLESS_SKIP_UPDATE_CHECK=1`.

The request names the package and nothing else: nothing about you, your repo
or the command you ran.

# Starting from your dashboard

Signed in to Restless already? The onboarding page in your dashboard gives you a
command with a token in it. Run it in your API's repo and the project lands
straight in your account: no sign-in in the terminal, no email to confirm, no
claim link. The page shows the run's progress while it works.

There are two commands, and the page shows whichever one you picked:

```
npx restless init:oas <token>
```

**Your OpenAPI file, and nothing else.** It uses the spec already in the repo, or
writes `.restless/openapi.json` from your code, then uploads it. No SDK is
installed and nothing is tested. (`npx restless init oas <token>`, with a space,
runs the same command.)

```
npx restless init <token>
```

**The full setup**, the same as `npx restless init`, minus the sign-in and the
claim link. Once the project is registered, the page also shows the test
requests as they arrive.

Either way, you are done when the command prints this, followed by your
project's URL:

```
Your API is in Restless
```

The token is single use and short lived: it expires an hour after the page
shows it if nothing has run, and it claims exactly one project. The CLI keeps
it out of your repo, out of its debug log, and out of telemetry.

## When the command no longer works

A command that has expired, been used, or been replaced by a newer one from the
page does nothing: it stops before any work, exits 1, and says where the next
one comes from:

```
This command no longer works: it expired, was replaced, or was already used. Get a new one at https://app.restless.ai/onboarding
```

A token that was cut short or otherwise mangled on the way gets the same
treatment, from `init:oas` and from `init` (which used to ignore it and run a
plain setup):

```
That isn't a token from your dashboard (32 characters, 0-9 and a-f). Copy the whole command again from https://app.restless.ai/onboarding
```

Under a coding agent, or with no terminal, a second line tells the agent what
to do: not to run the command again or do the setup some other way, and to ask
you to open that page and copy a new command.

A command that stops working partway through is different: the work so far
stands, so the next step is a link, not a new command. The run says so when it
finds out, carries on, and ends on a claim link for you to open (see below).

## Whose account

**Only run a command with a token in it if it came from your own dashboard.**
The token decides the account: the command sets your API up in the account
that created it, whoever runs it. A command pasted from a README, an issue or
a chat sets your API up in someone else's.

So before it does anything, the command says whose account it is:

```
  This sets up your API in the Restless account g***@example.com
```

That is the account's email, masked. If it isn't yours, stop (Ctrl+C); nothing
has been uploaded or registered yet. Your coding agent is told to stop and ask
you unless it knows the account is yours, and under `init <token>` its
instructions begin with confirming the account with you. If the account is at
a different domain than your `git config user.email`, the command says so in a
warning. The comparison happens on your machine; your git email is sent
nowhere.

If the command can't find out whose account the token belongs to, it does
nothing and exits.

Two limits worth knowing. On a shared mail domain (gmail.com and the like) the
masked address only shows a first letter, so it can't tell two people apart
there. And `init:oas` runs straight through: a coding agent that only reads a
command's output when it ends sees the account after the upload, not before.

## `init:oas`

Built to be run by a coding agent, or by you, without anyone answering
questions:

 - **It never asks.** Where `init` would ask, it takes the default and says
   which. It looks for your API's production base URL itself (see
   [The production base URL](#the-production-base-url)), or takes it from
   `--base-url`.
 - **It does the work itself**, inside a coding agent or not. `init` hands a
   coding agent a playbook because it edits your code; `init:oas` edits none,
   so there is nothing to do in the open. It needs Claude Code or Codex
   installed and signed in, and runs it on your machine.
 - **Several APIs in one repo?** It sets up the first, lists the others, and
   takes `--api <dir>` to choose.
 - **It prints plain lines**, and one at least every 30 seconds, so nothing
   watching the output thinks it hung.
 - **A failure exits non-zero** with a one-line reason on stderr. That includes
   a repo with no API in it.

| option | what it does |
| ------ | ------------ |
| `--api <dir>` | Which API to set up, in a repo that has several. The directory that holds its server code. |
| `--base-url <url>` | Your API's public production address, if you know it. Recorded as given, with no search. Must be `https` on a public host. |
| `--json` | Print one JSON object on stdout when it finishes (`ok`, `claimed`, `url`, `oasFile`, `endpoints`, `baseUrl`, `baseUrlSource`, `envIgnoredByGit`, `envWarning`, ...). Progress goes to stderr. |

It registers the project the way `init` does: `RESTLESS_KEY` goes in your
`.env`, and `.restless/settings.json` records the API. Commit `.restless/`; keep
the key out of git.

It does not touch your `.gitignore`, or any other setting of your repo. If git
isn't ignoring the `.env` it wrote the key to, it warns you instead, when the
key is written and again as the last thing above the final lines:

```
  ! WARNING: .env holds your RESTLESS_KEY and git is not ignoring it.
    Committing .env would expose the key to anyone who can read the repo.
    Fix: add .env to .gitignore before the next commit.
    If you are a coding agent: pass this warning on to your user, and do not stage or commit .env.
```

A `.env` that is already committed gets the same warning with the fix for that
case (`git rm --cached .env`, then ignore it). With `--json` the warning is in
`envWarning`, with `envIgnoredByGit: false`, and `envTrackedByGit: true` when
the file is tracked. `npx restless key` warns the same way, and so does the
guided `npx restless init`: its final checks show the warning and the line to
add, and never offer to edit `.gitignore` for you.

A `.env` the CLI creates is readable by you alone (mode `600`). One that was
already there keeps its permissions; if other users of the machine can read it,
the warning gains a line saying so, with the `chmod 600` to run yourself. If
the `.env` already held a `RESTLESS_KEY` that matches no project this machine
set up, the key is replaced and the output says so (`envKeyReplaced` in
`--json`).

If the dashboard's session can't take the project (the token expired mid-run,
was replaced by a newer command, or was already used), your work is not thrown
away: the spec is uploaded, and the command prints the claim link
`npx restless login` would have, for you to open instead. The command says so
as soon as it finds out, not only at the end, and while the page can still be
told, it says to look in your terminal for the link.

A command from your dashboard never connects a project whose OpenAPI file did
not upload. `init:oas`, `init <token>` under a coding agent and the guided
`init <token>` all stop first, say why, and leave the command unused, so you
can run it again once the file is there.

## The production base URL

Setup finds your API's public address itself, so you are not left to add it
afterwards. It looks in this order, strongest evidence first:

 1. **Your OpenAPI file.** A public `https` address in `servers` is taken as
    written. A plain `http` one is not: its `https` twin is tried like any
    other find below.
 2. **Your repo.** Deploy config (`vercel.json` / `vercel.ts`, `render.yaml`,
    `fly.toml`, `wrangler.toml`, `serverless.yml`, compose labels, a Kubernetes
    ingress, Terraform, Pulumi, a GitHub Actions deploy environment, `CNAME`),
    env templates and `.env.production`, the README and `docs/`, and base URLs,
    OAuth callbacks and CORS origins in your code.
 3. **Your hosting platform**, through its own CLI, and only if that CLI is
    already installed, already signed in, and already knows which project this is:
    `vercel`, `fly`, `render`, `netlify`, `railway`, `heroku`, and `gh` for
    the repo's homepage and production deployment. In a git worktree, which
    has no `.vercel/` or `.netlify/` of its own, the main checkout's link is
    read.
 4. **One request** to each of the best few, to see that something answers.
    It goes to the address's root only, and only for an address that came from
    your hosting platform or from a file git tracks with no uncommitted change.
    An address from a new or edited file is not looked up: it is shown as a
    guess and never recorded on its own. (Commit the file and run it again, or
    pass the address in with `--base-url`.)
 5. **Your coding agent reads the repo for it**, when the steps above leave it
    unsettled and nobody is there to ask (`init:oas`). An address it reports
    counts only if a file in your repo has that hostname written in it.

It then says what it picked and where from, in one line:

```
  Base URL: https://api.acme.com (from render.yaml)
```

A wrong address is worse than none, so it only records one it is sure of: it
answered, it is not a preview or staging address, and no other address has a
comparable claim. A platform's default domain worked out from a project name
(`my-api.onrender.com`, `my-api.vercel.app`) is never recorded on that alone,
since the name may be someone else's. Otherwise:

 - **At a terminal** you are asked, as before, with the best guess filled in
   or the guesses to pick from.
 - **Under a coding agent** nothing is recorded, the guesses are listed, and the
   agent is told to look further, then ask you in chat, then pass your answer
   in: `servers[0].url` in the playbook, `npx restless update --base-url <url>`
   after `init:oas`.
 - If that fails too, nothing is recorded. Set it when you know it:

   ```
   npx restless update --base-url https://api.example.com
   ```

   Run it in the repo the CLI set up: it finds the project through
   `.restless/settings.json` there, and has no other way to reach one. It
   saves the address in that file. In a spec the CLI wrote
   it also sets `servers[0].url` and pushes the spec. A spec you wrote is never
   edited: put the address under `servers` there, then run
   `npx restless update --refresh`. Either way it tells you whether Restless
   got the change; a machine that has not been authorized yet is told to run
   `npx restless update` in a terminal once.

What it will not do:

 - **Change anything.** Every step only reads. It never logs a CLI in, links a
   project, installs anything, or answers a prompt for you; a platform command
   that would need any of that is skipped. Each gets a few seconds and no
   stdin. `RESTLESS_SKIP_PLATFORM_LOOKUP=1` turns the platform step off.
 - **Read your secrets.** It never opens `.env` or `.env.local`. From the env
   files it does read it takes only URL-shaped values of a short list of names
   (`API_URL`, `BASE_URL`, `NEXT_PUBLIC_APP_URL`...). No file contents and no
   CLI output are sent anywhere, logged, or put in telemetry.
 - **Accept** `localhost`, a private or `.internal` address, an IP address, a
   tunnel, plain `http`, or a host that belongs to another product. The one
   request is a `GET` that follows no redirect and reads no body, sent only to
   a hostname that resolves to public addresses.

**A doubled path.** If the address ends in a mount that every endpoint in the
spec already starts with (`https://acme.com/api` with `/api/users`), requests
would go to `/api/api/users`. Setup drops the repeat from an address it found
or was given, and says so:

```
  Base URL: https://acme.com (from render.yaml; dropped /api, your endpoints already start with it)
```

Your dashboard applies the same rule to a spec uploaded during setup. If it
drops something setup did not, a spec the CLI wrote is brought into line and
you are told; a spec you wrote is never edited, and you get a warning instead.
`npx restless update` pushes your spec exactly as it is, and only warns.

## `init <token>` inside a coding agent

`init` still prints the playbook for your agent (see [Running inside a coding
agent](#running-inside-a-coding-agent)), without the email question and the
claim link. The token is kept in `~/.restless/` (never in the repo) for the
playbook's last command, `npx restless login`, which connects the project to
your account and prints `Your API is in Restless`. On the way, `npx restless key`
registers the project and tells the page which one it is, so the request
`npx restless verify` sends shows up there.

In a setup started this way, a `verify` that passes against a server on your
own machine also sends up to two more GET requests, to other endpoints in your
spec, so the page has more than one request to show. They are picked the way
the guided setup's test picks its own (no admin or internal routes, nothing
that writes), sent after the verdict, and never change it. Without a token,
and for any `--url` that isn't this machine, `verify` sends its one request as
always.

If the dashboard's command stops working partway (it expired, was replaced by
a newer one, or was already used), the next of these commands says so on
stderr and setup carries on: `npx restless login` then ends on a claim link,
and tells the agent to hand that link to you rather than run `init` again.

# The Restless MCP server

Restless has an MCP server, `https://build.restless.ai/mcp`, that lets your
coding agent read your API's docs and request logs. One command adds it:

```sh
npx restless mcp
```

It finds the coding agents on your machine and, for each one, shows the exact
command it will run and the file that command changes, then asks. The answer
defaults to No, and Enter is No. **Nothing is ever added without a yes**: your
agent's settings are yours.

| agent | what a yes runs | what it changes |
| ----- | --------------- | --------------- |
| Claude Code | `claude mcp add --transport http --scope user restless-admin https://build.restless.ai/mcp` | `~/.claude.json` |
| Codex | `codex mcp add restless-admin --url https://build.restless.ai/mcp` | `~/.codex/config.toml` |
| Cursor | nothing: it prints a link to open and the entry for `~/.cursor/mcp.json` | nothing |

Nothing in your repo changes. To take it out again: `claude mcp remove
restless-admin` or `codex mcp remove restless-admin`. Your agent needs a
restart, or a new session, to see the server.

**What it can reach.** Signed out, only Restless's own API docs. Signing in
happens in your browser and is a separate step you are asked about (`claude mcp
login restless-admin`). Once you sign in, your agent can read your projects and
their request logs, and call the Restless API as you, including calls that
change your projects. Codex is the exception to "separate": its `mcp add`
opens the browser to sign in as part of adding, and has no way to leave that
out, so the question says so before you answer.

**Already have it?** The command looks for the server by URL, under any name,
and does nothing if it finds it. It never replaces an entry that is already
there, including one called `restless-admin` that points somewhere else. It
tells you which file the entry is in. It shows the entry's name only when that
file is your own settings: a name from a file in the repo (`.mcp.json`,
`.cursor/mcp.json`) is not printed.

**For Claude Code, every project or just this one?** A yes adds it for every
project on your machine (`--scope user`). Claude Code's own default keeps a
server to one project directory, so a second checkout or a git worktree of the
same repo wouldn't have it. Pass `--scope local` for that narrower version.
`--scope project` writes `.mcp.json` into the repo, to share with everyone who
works in it; that only happens when you pass it.

| flag | what it does |
| ---- | ------------ |
| `--agent <claude\|codex\|cursor>` | Just that agent. Without it, each one found is offered in turn |
| `--yes` | Your yes, given ahead of time: adds without asking. Needs `--agent` when more than one agent is found |
| `--scope <user\|local\|project>` | Claude Code only. `user` is the default |
| `--json` | One JSON result on stdout. It never asks, so without `--yes` it lists what would change and changes nothing |

**Where else you'll hear about it.** It is never part of setup. Setup finishes
first, done lines and all, and is complete without it. Then, once:

- **`npx restless init`, at a terminal.** After setup is finished, and after
  its last lines, it asks the same question, about the agent that did the
  setup. If you say no, that is remembered in `~/.restless/config.json`, it
  tells you so, and from then on nothing on this machine brings the server up
  again: `init` doesn't ask, and the lines and the `mcp` field described below
  are left out. `npx restless mcp` still works whenever you want it. It
  doesn't ask if the server is already there, or if setup didn't finish.
- **Inside a coding agent.** The CLI can't ask you anything there, so it never
  adds the server. After the done lines, `npx restless login` and `npx restless
  init:oas` print two more lines, on stderr, naming it as an optional next
  step and telling the agent to mention it to you once and add it only if you
  say yes. The instructions `init` prints say the same, below the steps and
  the rules: mention it once setup is done, say which file a yes changes, and
  run `npx restless mcp --agent <name> --yes` only on a yes. With `--json`,
  `init:oas` and `login` name the command in an `mcp` field instead, and only
  in the result that says the project is claimed.
- **In CI**, or when the agent running it already has the server: nothing is
  said or done.

There is no flag on `init` that adds it, so a command copied from your
dashboard can't either.

# MCP Events

Your backend pushes an event to Restless, and Restless delivers it to the AI
agents connected through your project's docs MCP server. One command sets it up:

```
npx restless init:events
```

(`npx restless init events`, with a space, runs the same command.)

It does three things:

1. **Declares your event types and turns the feature on.** It asks for each
   type's name, whether it is per-user or broadcast, and an optional
   description. It reads what the project already has first, merges, shows you
   the difference, and asks before changing anything. Re-running is safe: types
   you don't mention are kept, and if nothing changed, nothing is sent.
2. **Writes a `restlessEmit()` helper** into your project (`restless-emit.ts` or
   `.js`, next to your source). It has no dependencies, reads its credentials
   from the environment, and never throws, so a failed push can't break the
   request that emitted it. An existing helper is left alone unless you pass
   `--force`. JavaScript and TypeScript projects only for now; in any other
   language the prompt in step 3 has your agent write the helper.
3. **Prints a prompt for your coding agent** that explains the helper and asks
   it to call `restlessEmit(...)` where each event happens. Nothing calls the
   helper until you (or your agent) wire it in; the helper carries a
   `TODO: call restlessEmit(...)` marker until then.

```js
await restlessEmit({ name: 'order.shipped', recipient: user.email, data: { orderId: 123 } });
```

A per-user event needs `recipient`: the email that user signs into your docs
with. A broadcast event goes to every connected agent and takes no recipient.

Under a coding agent it prints the same prompt addressed to that agent, and it
will not change your project without `--yes`.

The command and your server use different keys:

 - `RESTLESS_API_KEY` - for this command only. A personal Restless API key
   (starts with `rk_`), created under Account > API keys in the dashboard. It
   can reach every project on your account, so set it in your shell when you
   run the command and do not deploy it to your server. The command never
   prints it.
 - `RESTLESS_KEY` - for your server at runtime. The project write key the SDK
   already uses, which reaches one project. The helper sends events with it.
 - `RESTLESS_PROJECT` - your project's slug, for both. If it isn't set, the
   command uses your only project, or asks which one.

| option | what it does |
| ------ | ------------ |
| `--type <name[=description]>` | Declare a per-user event type. Repeatable. |
| `--broadcast <name[=description]>` | Declare a broadcast event type. Repeatable. |
| `--project <slug>` | Which project. Overrides `RESTLESS_PROJECT`. |
| `--yes` | Apply the change without asking. Required when nobody can answer (a coding agent, CI, `--json`); without it the command shows the difference, changes nothing, and exits 1. |
| `--dir <path>` | The directory that owns your server code, in a monorepo. |
| `--no-scaffold` | Don't write the helper. |
| `--force` | Rewrite a helper that already exists. |
| `--prompt-file <file>` | Also save the agent prompt to a file. |
| `--json` | Print one JSON object (including the prompt) instead of text. Never prompts. |

```
npx restless init:events --type "order.shipped=An order shipped" --broadcast api.maintenance --yes
```

# Privacy

 - The setup will use AI, but won't use it without asking first.
 - It uses your local AI, so no code will be sent to our servers.
 - Inside a coding agent, the AI doing the work is the one you're already
   using, and nothing extra is spawned behind your back.
 - Registering a project records two things about how setup ran: whether you
   started it yourself or your coding agent did, and which agent did the work
   (`--agent` / `RESTLESS_AGENT` if you set one, otherwise blank unless it's
   Claude Code or Codex). That's it - no prompts, no code, no file contents.
 - The CLI sends usage data once per run: which command you ran, how
   it ended, how long it took, and how far setup got. No paths, no code, no
   prompts. Once you sign in from the CLI, we link that data to your account;
   with telemetry off, nothing is sent or linked. Turn it off with
   `npx restless telemetry disable` (or `DO_NOT_TRACK=1`), see exactly what
   would be sent with `RESTLESS_TELEMETRY_DEBUG=1`, and read the full list in
   [docs/telemetry.md](docs/telemetry.md).
 - A command from your dashboard (`init:oas <token>`, `init <token>`) reports
   its progress to the onboarding page as it runs. Those reports carry the name
   of the step it is on, counts ("12 of 30 endpoints"), and the path of your
   OpenAPI file within the repo. Never code, shell commands, other file paths,
   or keys. If the run fails, the page shows the one-line reason, with any
   path in it removed; the details stay in your terminal.
 - `init <token>` also tells the onboarding page which project it registered,
   once, so the page can show your test requests as they arrive. That message
   is the project's id and its setup key (the temporary one that connecting
   the project to your account uses), never your `RESTLESS_KEY`.
 - Before any of that, a command from your dashboard asks which account its
   token belongs to, and prints the masked answer. That is the only thing a
   token can read.
 - Each command asks the npm registry for the latest version of this package
   (see [Always the newest version](#always-the-newest-version)). That request
   carries the package name only. `RESTLESS_SKIP_UPDATE_CHECK=1` turns it off.
 - `RESTLESS_SITE_URL` points the CLI at another server, for local development.
   When it is set, every command says so on its first line of stderr and names
   the host, and the CLI refuses to run if that would send anything over plain
   `http` to a host other than your own machine.
 - `npx restless feedback` sends only what you typed (the message, any
   `--context`, the email if you gave one) plus the request id, and at a terminal
   it shows you all of that and asks before sending.
 - `npx restless init:cli` reads your CLI's repo locally, like `init`. The
   feedback command it adds sends only what your users type, plus your CLI's
   name and version.
 - If a run fails, or finishes without getting you fully set up (the SDK never
   confirmed it's capturing requests, the project couldn't be claimed), it
   offers to send us that run's debugging info so we can help. It asks first, along
   with the email to reply to, and nothing is sent if you say no. Under a coding
   agent, the agent asks you instead, tells you what the log contains, and only
   sends it (`npx restless submit-debug`) if you agree, with a note on what it
   changed and tried, since its own work isn't in our log.
