# Releasing

A release goes to npm from GitHub Actions when a version tag is pushed. The
`Publish` workflow (`.github/workflows/publish.yml`) does the work. No npm
token is stored anywhere: the workflow logs in with npm trusted publishing.

Before the first release, do the [one-time setup](#one-time-setup) in the
order it is written. The order matters.

## Cut a release

1. **Bump the version in a pull request.** On a new branch:

   ```sh
   npm version <patch|minor|major> --no-git-tag-version
   ```

   This changes `package.json` and `package-lock.json` and makes no tag. Open
   the pull request, wait for CI, merge it.

2. **Tag the merge commit and push the tag.**

   ```sh
   git checkout main && git pull --ff-only
   git tag "v$(node -p "require('./package.json').version")"
   git push origin "v$(node -p "require('./package.json').version")"
   ```

   Push the one tag by name. Do not use `git push --tags`, which sends every
   tag you have.

3. **Watch the run.** Open the `Publish` workflow under the Actions tab. It has
   three jobs:

   - `verify` runs the checks in [What stops a release](#what-stops-a-release),
     then `npm ci` and `npm test`. Then it packs the tarball and prints its
     sha256, sha1 and file count in the run summary.
   - `publish` waits for approval. Do the checks in
     [Before you approve](#before-you-approve), then approve. The job packs the
     same commit again, stops unless it gets the same sha256, and hands that
     file to npm.
   - `release` creates the GitHub release for the tag, with generated notes.

4. **Check npm.** In `stage` mode, approve the version on npm first (see
   [Two ways to publish](#two-ways-to-publish)). Then use the new version in
   place of `<version>`:

   ```sh
   npm view restless dist-tags.latest
   npm view restless@<version> dist.shasum
   npm view restless@<version> dist.attestations.provenance.predicateType
   ```

   The first prints the new version. The second prints the same value as
   `sha1` in the run summary. The third prints
   `https://slsa.dev/provenance/v1`, which means the release has provenance.

## Before you approve

A tag runs the copy of the workflow file that is in the tagged commit. So a
bad tag can bring its own workflow, skip every check and print any summary it
likes. Do not approve because the summary looks right. Check these first. They
use only what GitHub and git tell you.

1. **Who pushed it, and what is it?** Take the run id from the URL of the run.

   ```sh
   gh api repos/restlesshq/onboarding/actions/runs/<run-id> --jq '{event, tag: .head_branch, sha: .head_sha, file: .path, attempt: .run_attempt, pushed_by: .actor.login, started_by: .triggering_actor.login}'
   ```

   `event` must be `push`. `tag` must be the tag you expect. `file` must be
   `.github/workflows/publish.yml`. `pushed_by` must be a maintainer, and that
   person must tell you they meant to release. Keep the `sha` for the next
   steps.

2. **Is the commit on `main`?**

   ```sh
   git fetch origin main --tags
   git merge-base --is-ancestor <sha> origin/main && echo "on main"
   ```

3. **Did the release machinery change?**

   ```sh
   git diff <last tag> <sha> -- .github/workflows package.json package-lock.json
   ```

   This must show the version bump and nothing else, or only changes that you
   have read and agree with. For the first tagged release, use the commit of
   the last release in place of `<last tag>`.

4. **Has the rest been read?** Someone must have read
   `git diff <last tag> <sha>`. That is everything that ships.

If all four hold, the summary of `verify` can be trusted, and you can compare
its hashes with a tarball of your own (see below).

**A re-run is a new release.** If `attempt` is above 1, or `started_by` is not
`pushed_by`, someone started the run again. Do every check again before you
approve again.

## What stops a release

The `verify` job stops, and nothing is published, unless all of these hold:

| Check | If it fails |
|---|---|
| The tag is `v` + the `version` in `package.json`, like `v1.2.3` | Delete the tag and push the right one. |
| The tagged commit is on `main` | Merge the work first, then tag the commit on `main`. |
| The version is not on npm yet | A version can be published only once. Bump again. |
| `npm ci` and `npm test` pass | Fix it on `main`, then tag the new commit. |

These checks stop mistakes. They do not stop a person who is allowed to push a
`v*` tag, for the reason given above. The tag ruleset, the protection on the
`npm` environment and the approver's checks are what stop that.

Pre-release tags like `v1.2.3-beta.1` are refused. Publish those by hand with
`npm publish <file.tgz> --tag <name>`.

A run that stopped has published nothing, so the version number is still free.
To try again with the same version, delete the tag, fix the problem, and tag
again:

```sh
git push origin --delete v<version>
git tag -d v<version>
```

Only one release runs at a time. While one run is going or waits for approval,
one more can wait behind it, and a third tag cancels the one that waits. Any
workflow in the repo, on any branch, can use the same queue name and make a
release wait. It cannot make one go out. If a release hangs behind a run you do
not know, cancel that run.

## Compare a release with a tarball you reviewed

The summary of the `verify` job lists the hashes of the tarball. To compare
with your own copy, make a fresh clone of the same commit and run:

```sh
npm pack --ignore-scripts
shasum -a 256 restless-<version>.tgz
gunzip -c restless-<version>.tgz | shasum -a 256
```

The first hash is `sha256` in the summary. It matches only if your Node has the
same zlib as the one in the workflow, because zlib decides the compressed
bytes. For example, Node from Homebrew gives a different `.tgz` from the same
files. The second hash is `sha256 of the tar inside`. It does not depend on
zlib, so it is the one to trust across machines. If it matches, the files, the
file names and the file modes are the same.

## Two ways to publish

The line `PUBLISH_MODE` near the top of `publish.yml` picks one. The trusted
publisher on npmjs.com must allow the same command.

**`publish` (set today).** The workflow runs `npm publish`. The version is live
when the job ends. The approval on the `npm` environment is the last gate, and
it is a GitHub gate. Someone who controls a maintainer's GitHub account can
pass it.

**`stage`.** The workflow runs `npm stage publish`. The version is uploaded
with its provenance, but it is not live and nobody can install it. A maintainer
must approve it on npm, and npm asks for 2FA every time:

- On npmjs.com: the `restless` package page, the "Staged Packages" tab, then
  Approve.
- Or from a terminal where you are logged in to npm:

  ```sh
  npm stage list restless
  npm stage download <stage-id>     # to compare hashes before you approve
  npm stage approve <stage-id>
  ```

To drop a staged version, use Reject on the same tab, or
`npm stage reject <stage-id>`. A staged version takes its version number: the
same version cannot be staged or published again while it is there.

In `stage` mode the last gate is on npm, with a second account and a second
factor. Someone who controls only GitHub can upload a version but cannot make
it live. The cost is one more step by hand for every release. The `release` job
is skipped in this mode, because the version is not live when the run ends.
After you approve on npm, create the release:

```sh
gh release create v<version> --verify-tag --generate-notes --title v<version>
```

Staged publishing needs npm 11.15.0 or newer. The workflow checks for it.

## One person or two

The `npm` environment has a setting called "Prevent self-review".

**On: a release needs two people.** The person who pushed the tag cannot
approve the run, so the other maintainer must. This guards against a mistake by
one person, and against one maintainer's GitHub account being taken over, since
one account cannot both push the tag and approve it. The cost: if the other
maintainer is away, there is no release from the workflow. The by-hand way
below still works.

**Off: one maintainer can release alone.** The same person pushes the tag and
approves. The approval is then a pause and a checklist, not a second pair of
eyes. It still stops a tag pushed by mistake. It still stops anything that can
push a tag but cannot sign in to github.com as a reviewer, like a stolen SSH key
or git token. It does not stop someone who has taken over a maintainer's GitHub
account, because that account can do both.

With `stage` mode, one person alone still passes two gates on two accounts:
GitHub for the run, and npm with 2FA for the approval.

## Roll back

A published version cannot be replaced, and should not be unpublished. Point
`latest` back at the last good version, then mark the bad one:

```sh
npm dist-tag add restless@<old> latest
npm deprecate restless@<bad> "Broken release, use <old> or newer"
```

Both commands are run by hand by an npm maintainer. Then fix the problem and
release a new patch version.

## Release by hand

This is the fallback for when GitHub Actions is down or the workflow is broken.
It needs an npm maintainer with two-factor authentication.

Do not publish from the folder you work in. `git status` does not show ignored
files, and npm packs them if they sit in a folder that ships. And `npm publish`
from a folder runs the package's `prepublishOnly`, `prepack` and `prepare`
scripts next to your npm login. Publish a file from a fresh clone:

```sh
git clone https://github.com/restlesshq/onboarding.git restless-release
cd restless-release
git checkout <sha>                 # the commit on main with the new version
npm ci
npm test
npm pack --dry-run --ignore-scripts    # read the list of files
npm pack --ignore-scripts
gunzip -c restless-<version>.tgz | shasum -a 256
npm publish restless-<version>.tgz
```

Before the last line, compare the hash with one from somewhere else: the
`sha256 of the tar inside` from a `verify` run of the same commit if there is
one, or the hash a second maintainer gets from their own fresh clone. Publishing
a `.tgz` file runs no scripts from the package.

A release made by hand has no provenance. Do not push a `v` tag for it
afterwards unless you want the tag for the record: the workflow will start,
stop at "already on npm", publish nothing, and show a failed run.

## One-time setup

Do these in order. GitHub comes first and npm comes last, for this reason: npm
checks four things only, which are the repo, the workflow file name, the
environment name and the allowed command. It does not look at the branch, the
tag or what started the run. So from the moment the trusted publisher is saved,
the `npm` environment is the lock on publishing. If that environment is open,
anyone with write access can push a branch with their own `publish.yml` and
publish from it, with no tag at all.

**1. Create the `npm` environment by hand.** Do it before any `v` tag exists. If
the workflow runs first, GitHub creates the environment with no protection.
In the repo settings, under Environments:

- Name: `npm`
- Required reviewers: the maintainers. See [One person or two](#one-person-or-two)
  for "Prevent self-review".
- "Allow administrators to bypass configured protection rules": off
- Deployment branches and tags: "Selected branches and tags", with one rule.
  Ref type **Tag**, pattern `v*`. No branch rules.
- No environment secrets and no variables.

**2. Add a tag ruleset.** In the repo settings, under Rules, Rulesets, New tag
ruleset:

- Enforcement: Active
- Target tags: include the pattern `v*`
- Rules: Restrict creations, Restrict updates, Restrict deletions, Block force
  pushes
- Bypass list: the role "Repository admin" only. No apps and no teams.

**3. Check that both hold.**

```sh
gh api repos/restlesshq/onboarding/environments/npm
gh api repos/restlesshq/onboarding/environments/npm/deployment-branch-policies --jq '.branch_policies[] | {name, type}'
gh api repos/restlesshq/onboarding/rulesets
```

The first must show the reviewers and `"can_admins_bypass": false`. The second
must print exactly one line, with the name `v*` and the type `tag`. The third
must list the tag ruleset as `active`.

Then have a person with write access who is not an admin try to push a test
tag:

```sh
git fetch origin main
git push origin origin/main:refs/tags/v0.0.0-test
```

GitHub must refuse it. If it goes through, the ruleset is wrong: fix it, and
have an admin delete the tag. This test is safe at this point. npm is not set
up yet, and the workflow refuses that tag name anyway.

**4. Recommended.** Turn on immutable releases for the repo, so a released tag
cannot be moved or deleted. And require a review before code reaches `main`:
either one required approval on `main`, or a required reviewer for
`.github/workflows/**` and `package.json`. The "on main" check is only as
strong as the rule for what gets into `main`.

**5. Check the npm side.** `npm owner ls restless` must list only the
maintainers. Each must have 2FA on. Delete any old token that can publish.

**6. Add the trusted publisher, just before the first release.** A new trusted
publisher stops working if it is not used within 2 days, so do not add it
early. On npmjs.com, open the `restless` package, then Settings, then Trusted
publishing, and add one for GitHub Actions:

| Field | Value |
|---|---|
| Organization or user | `restlesshq` |
| Repository | `onboarding` |
| Workflow filename | `publish.yml` |
| Environment name | `npm` |
| Allowed actions | For `publish` mode, tick `npm publish`. For `stage` mode, leave it unticked. |

Never leave "Environment name" blank. With no environment name, npm accepts
any run of a file named `publish.yml` in this repo, from any branch, and steps
1 and 2 protect nothing. Every field is case-sensitive, and npm does not check
them when you save. A trusted publisher cannot be edited: if a field is wrong,
delete it and add it again.
`package.json` must keep its `repository` field pointing at this repo, or npm
refuses the provenance.

**7. After the first good release.** In the package settings on npmjs.com,
under Publishing access, pick "Require two-factor authentication and disallow
tokens". The workflow keeps working, and a release by hand still works with
your npm login and 2FA.
