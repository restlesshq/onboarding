# Telemetry

`npx restless` sends usage data so we can see which commands people run, how
often setup works, and where it goes wrong. It is on by default and takes one
command to turn off.

Nothing it sends can identify your code. Until you sign in it can't identify you
either; once you sign in to Restless from the CLI, we link this machine's usage
data to your account (see [Linked to your account](#linked-to-your-account)).

## Turning it off

```sh
npx restless telemetry disable
```

That writes your choice to `~/.restless/config.json` and it sticks for every
future run. To turn it back on, `npx restless telemetry enable`.

For a single run, or for a CI image where you would rather not store a config
file, set either of these instead:

```sh
RESTLESS_TELEMETRY_DISABLED=1   # ours
DO_NOT_TRACK=1                  # the cross-tool convention; we honor it
```

To see where you stand and which of those rules is winning:

```sh
npx restless telemetry status
```

## Seeing exactly what would be sent

```sh
RESTLESS_TELEMETRY_DEBUG=1 npx restless init
```

Prints the payload to stderr, prefixed `[telemetry]`, and sends **nothing**.
This is the honest answer to "what do you actually collect": it is the same
payload the CLI would have sent, not a description of it. It also writes
nothing: on a machine with no anonymous id yet, the one it prints is a
throwaway that is never saved.

## What it collects

One request per run, at the end of the run. Roughly a kilobyte.

| | |
| --- | --- |
| Which command | `init`, `init:oas`, `update`, `context`, `mcp`… Anything we don't recognize is reported as `unknown`. Arguments are never sent, so the token in `init <token>` and `init:oas <token>` isn't either. |
| Which flags | Flag *names* only, from a fixed list, and only the ones that change what the CLI does. |
| How it ended | `ok`, `error` or `interrupted`, plus the exit code and an error *code* if there was one. |
| How long it took | Total, and a breakdown by category: AI, package installs, network, scanning, waiting on you, animation. |
| How far setup got | For `init`: whether each of the three middle steps — mapping your API, installing the SDK, testing — started, finished, or failed, and how long each took. |
| About your project | Language, framework, and how the spec was obtained — each from a fixed list, anything else reported as `other`. |
| About the machine | CLI version, OS, Node version, whether `CI` is set, and whether a human or a coding agent ran the command. |
| Two random IDs | One per machine, one per run. Both randomly generated — see below. |

## What it never collects

This list is enforced by the code, not by policy. Everything that leaves is
checked against a fixed list of permitted values first, so an unrecognized
value is reported as `other` rather than passed through.

- environment variables, names or values
- **file paths** — including your working directory, repo name, and git remotes
- file contents, your OpenAPI spec, or any fragment of either
- AI prompts, AI responses, or anything a model wrote
- error messages, stack traces, or HTTP response bodies
- your hostname or username
- your `RESTLESS_KEY`, setup keys, CLI tokens, onboarding tokens, or request IDs
- project IDs or account IDs

Nothing is sent about the Restless MCP server beyond that a `mcp` command ran
and how it ended. Whether you said yes or no, to the question at the end of
`init` or to `npx restless mcp` itself, is not sent, and neither is which coding
agent it was for (the flag *name* `--agent` is counted, as on any command; its
value is not). A No at the end of `init` is remembered so you aren't asked
again, in `~/.restless/config.json` on your machine and nowhere else.

The two IDs are randomly generated UUIDs. The per-machine one is stored in
`~/.restless/config.json` and is **not** derived from your hostname, username,
MAC address, or working directory — so it counts machines without being able to
name one. Delete that file and you become a new machine.

## Linked to your account

When you sign in to Restless from the CLI (the browser step in `init`, `context`
and `init:cli`), the CLI hands the sign-in your per-machine ID. Once you approve
it, we record that this ID belongs to your account. From then on, the usage data
from this machine, past runs and future ones, can be read as yours by Restless
staff. That's how we can see where *your* setup got stuck and reach out.

The payload itself doesn't change: it still carries no account ID, project ID, or
anything from the list above. The link lives on our side, is kept as long as
the usage data it explains (180 days from your latest sign-in), and a machine
that more than one person signs in on is linked to each of them.

With telemetry off, the CLI doesn't send the ID when you sign in, so nothing is
linked. To start fresh on a linked machine, delete `~/.restless/config.json`:
the next ID is a new machine nobody has signed in on. That file also holds your
telemetry choice, so run `npx restless telemetry disable` again afterwards if
you had it off.

## How this relates to `--debug` and sending us debugging info

Different thing. `npx restless <command> --debug` uploads a full diagnostic log
of one run, on purpose, when you are asking us for help with it. That log is
detailed — it contains file paths and the contents of what the AI did — which is
exactly why it is opt-in, one run at a time, and never sent unless you pass the
flag.

The debugging info a run offers to send when it fails, or ends without getting you fully
set up, is that same log: the copy every run saves to `~/.restless/debug/`. The
CLI asks before sending anything, along with the
email we should reply to (it suggests your `git config user.email`, and you
confirm or change it). Under a coding agent, the CLI can't ask you itself, so it
tells the agent what the log contains, to ask you, and the
`npx restless submit-debug` command to run if you say yes.
The agent adds a `--note` saying what it changed and tried, which you see before
it's sent.

Telemetry is the opposite trade: always on, but only ever counts and categories.

## Where it goes

`POST https://app.restless.ai/api/telemetry`, once, with a 1.5-second timeout.
If it fails, times out, or you are offline, the CLI ignores it silently and
carries on — telemetry is never allowed to slow down, block, or break a run.
