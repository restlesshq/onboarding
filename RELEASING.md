# Releasing

A release starts when a version tag is pushed. The `Publish` workflow
(`.github/workflows/publish.yml`) tests the tagged commit and uploads the
package to npm as a **staged** version. A staged version is not live. It goes
live when a maintainer approves it on npm with 2FA.

So every release passes two gates, on two accounts:

1. An approval on GitHub, before the workflow may upload anything.
2. An approval on npm with 2FA, before anyone can install the version.

No npm token is stored anywhere. The workflow logs in with npm trusted
publishing, and that login can stage a version but cannot make one live.

Before the first release, do the [one-time setup](#one-time-setup) in the
order it is written. The order matters.

## Cut a release

One maintainer can do all of this alone.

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

3. **Check the run, then approve it on GitHub.** Open the `Publish` workflow
   under the Actions tab. The `verify` job runs the checks in
   [What stops a release](#what-stops-a-release), then `npm ci` and `npm test`,
   and prints the hashes of the tarball in the run summary. Then the `publish`
   job waits for you. Do the checks in
   [Before you approve](#before-you-approve), then approve. The job packs the
   same commit again, stops unless it gets the same sha256, and stages that
   file on npm.

4. **Inspect the stage.** Do not trust a run summary by itself at this step.
   Someone who has taken over a GitHub account can push a tag that brings its
   own workflow, approve that run and stage a file. That run shows a green
   summary with hashes that match, too. So check the stage against things a
   run cannot fake. In a terminal where you are logged in to npm:

   ```sh
   npm stage list restless
   npm stage view <stage-id>
   ```

   - The list must show **exactly one** stage: the one from the run you
     checked and approved in step 3. [Reject](#reject-a-stage) any stage you
     did not start.
   - The view must show the version you tagged, the tag `latest`, and a
     "staged by" that you expect. The hash of the file does not cover the
     dist-tag, so this is the only place to read it.

   Then download the staged file, and pack your own from the commit you
   checked in step 3:

   ```sh
   mkdir stage-check && cd stage-check
   npm stage download <stage-id>
   shasum restless-<version>-<stage-id>.tgz
   gunzip -c restless-<version>-<stage-id>.tgz | shasum -a 256

   git clone https://github.com/restlesshq/onboarding.git own && cd own
   git checkout <sha>
   npm pack --ignore-scripts
   gunzip -c restless-<version>.tgz | shasum -a 256
   ```

   The two `shasum -a 256` lines must print the same hash. That is the hash of
   the tar inside, which is the same on every machine (see
   [Pack your own tarball](#pack-your-own-tarball)). Keep the output of the
   plain `shasum` line for step 6.

   If anything does not match, do not approve.
   [Reject the stage](#reject-a-stage) and find out why.

5. **Approve it on npm.** Use the id of the file you downloaded:

   ```sh
   npm stage approve <stage-id>
   ```

   npm asks for 2FA. The version is now live. You can also approve that one
   stage on npmjs.com, on the "Staged Packages" tab of the `restless` package
   page. Never use a bulk approve there: it can approve a stage you did not
   inspect.

6. **Check npm.** Use the new version in place of `<version>`:

   ```sh
   npm view restless dist-tags.latest
   npm view restless@<version> dist.shasum
   npm view restless@<version> dist.attestations.provenance.predicateType
   ```

   The first prints the new version. The second must print the same value as
   the plain `shasum` of the file you downloaded in step 4. The third should
   print `https://slsa.dev/provenance/v1`, which means the release has
   provenance. See [Check on the first release](#check-on-the-first-release) if
   it prints nothing.

7. **Create the GitHub release.** The workflow does not do this for a staged
   version, because the version is not live when the run ends.

   ```sh
   gh release create v<version> --verify-tag --generate-notes --title v<version>
   ```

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
   `.github/workflows/publish.yml`. `pushed_by` must be you, or a maintainer
   who tells you they meant to release. Keep the `sha` for the next steps.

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

If all four hold, the summary of `verify` can be trusted.

**A re-run is a new release.** If `attempt` is above 1, or `started_by` is not
`pushed_by`, someone started the run again. Do every check again before you
approve again.

## Reject a stage

On npmjs.com, use Reject on the "Staged Packages" tab. Or run:

```sh
npm stage reject <stage-id>
```

npm asks for 2FA. The staged file is deleted for good, and nothing went live.
Then delete the tag, so it does not point at a release that never happened:

```sh
git push origin --delete v<version>
git tag -d v<version>
```

Fix the problem on `main` and release again. npm's documents suggest that a
rejected version can be staged again, but they do not say it outright. Try the
same number once. If npm refuses it, bump to the next patch version.

## What stops a release

The `verify` job stops, and nothing reaches npm, unless all of these hold:

| Check | If it fails |
|---|---|
| The tag is `v` + the `version` in `package.json`, like `v1.2.3` | Delete the tag and push the right one. |
| The tagged commit is on `main` | Merge the work first, then tag the commit on `main`. |
| The version is not on npm yet | A version can be published only once. Bump again. |
| The version is higher than every version on npm | Every release gets the dist-tag `latest`. Publish an older line by hand with its own tag. |
| `npm ci` and `npm test` pass | Fix it on `main`, then tag the new commit. |

These checks stop mistakes. They do not stop a person who is allowed to push a
`v*` tag, for the reason given in [Before you approve](#before-you-approve).
The tag ruleset, the protection on the `npm` environment, the approver's checks
and the approval on npm are what stop that.

Pre-release tags like `v1.2.3-beta.1` are refused. Publish those by hand with
`npm publish <file.tgz> --tag <name>`.

A run that stopped has sent nothing to npm, so the version number is still
free. To try again with the same version, delete the tag as shown above, fix
the problem, and tag again.

Only one release runs at a time. While one run is going or waits for approval,
one more can wait behind it, and a third tag cancels the one that waits. Any
workflow in the repo, on any branch, can use the same queue name and make a
release wait. It cannot make one go out. If a release hangs behind a run you do
not know, cancel that run.

## Pack your own tarball

To compare a staged file or a run summary with a tarball of your own, make a
fresh clone, check out the commit and run:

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

## Check on the first release

Staged publishing is new, and npm's documents leave some things open. Look at
each of these during the first release, and write down here what you find.

- **Provenance on a staged version.** The npm client makes the provenance
  statement and sends it with the staged file. That is read from the npm source
  code. npm's documents do not say that the approved version keeps it. The
  third `npm view` check in step 6 tells you. If it prints nothing, the version
  is live and is the file you inspected, but it has no provenance.
- **Does a stage expire?** npm does not say. Do not leave a stage waiting.
  Approve it or reject it the same day.
- **What does `npm view` show while a version is staged?** npm does not say.
  Between steps 3 and 5, run `npm view restless versions --json` and look for
  the new version. This matters for one check: if a staged version is not in
  that list, the "not on npm yet" check cannot see it. A second tag for the
  same version would then pass `verify` and be refused by npm at the upload.
  Nothing would go live either way.
- **Is the version number free after a reject?** npm's documents suggest it is,
  but do not say it outright. You find out the first time you reject a stage.
- **Does a staged upload count as the first use of the trusted publisher?** npm
  says a new trusted publisher must make its first successful publish within 2
  days. It does not say whether a staged upload counts, or whether the approval
  must also fall inside the 2 days. So approve the first staged version soon
  after it is staged. Before the second release, look in the package settings
  under Trusted publishing. If the trusted publisher is gone, add it again.

## One person or two

The `npm` environment has "Prevent self-review" **off**, so the maintainer who
pushed the tag can approve the run. One person can release alone.

That is a fair trade here because the GitHub approval is not the last gate.
With one person, the GitHub approval is a pause and a checklist. It stops a tag
pushed by mistake, and anything that can push a tag but cannot sign in to
github.com as a reviewer, like a stolen SSH key or git token. It does not stop
someone who has taken over a maintainer's GitHub account. The approval on npm
stops that: it needs a different account and its 2FA.

What this does not guard against: a maintainer who makes a mistake at both
gates, or someone who holds a maintainer's GitHub account, their npm account
and their 2FA device at once. To guard against the first, turn "Prevent
self-review" on. Then a second maintainer must approve the run, and no release
can go out while that person is away, except by hand.

## Direct publish, the other way

The workflow can also publish with no stage. Change one line near the top of
`publish.yml`:

```diff
-  PUBLISH_MODE: stage
+  PUBLISH_MODE: publish
```

Then the workflow runs `npm publish`, the version is live when the `publish`
job ends, and the `release` job creates the GitHub release. Steps 4, 5 and 7
above go away.

In this mode the approval on GitHub is the last gate, and nothing on npm stands
behind it. With "Prevent self-review" off, one GitHub account alone could push
a tag, approve the run and put a version live. So the switch has three steps,
and the order matters:

1. Turn "Prevent self-review" **on** for the `npm` environment. This is a
   must, and it comes first. From then on a release needs two maintainers.
2. Only then, on npmjs.com, delete the trusted publisher and add it again with
   `npm publish` ticked. It allows staging only today, and it cannot be
   edited.
3. Change the line above in a pull request.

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
npm pack --dry-run --ignore-scripts    # read the list of files
npm pack --ignore-scripts --pack-destination ..
gunzip -c ../restless-<version>.tgz | shasum -a 256
npm ci
npm test
gunzip -c ../restless-<version>.tgz | shasum -a 256
npm publish ../restless-<version>.tgz
```

The tarball is packed first, before `npm ci` and `npm test`, so no dependency
code has run in the tree that is packed. The hash is printed twice. Both lines
must be the same.

Before the last line, also compare the hash with one from somewhere else: the
`sha256 of the tar inside` from a `verify` run of the same commit if there is
one, or the hash a second maintainer gets from their own fresh clone. Publishing
a `.tgz` file runs no scripts from the package.

A release made by hand has no provenance. Do not push a `v` tag for it
afterwards unless you want the tag for the record: the workflow will start,
stop at "already on npm", send nothing, and show a failed run.

## One-time setup

Do these in order. GitHub comes first and npm comes last, for this reason: npm
checks four things only, which are the repo, the workflow file name, the
environment name and the allowed command. It does not look at the branch, the
tag or what started the run. So from the moment the trusted publisher is saved,
the `npm` environment is the lock on uploads. If that environment is open,
anyone with write access can push a branch with their own `publish.yml` and
stage a version from it, with no tag at all.

**1. Create the `npm` environment by hand.** Do it before any `v` tag exists. If
the workflow runs first, GitHub creates the environment with no protection.
In the repo settings, under Environments:

- Name: `npm`
- Required reviewers: the maintainers
- "Prevent self-review": off. See [One person or two](#one-person-or-two).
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

The first must show the reviewers, `"prevent_self_review": false` and
`"can_admins_bypass": false`. The second must print exactly one line, with the
name `v*` and the type `tag`. The third must list the tag ruleset as `active`.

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
strong as the rule for what gets into `main`. And limit GitHub Apps with admin
rights to the repos that need them: an app with admin rights here can change
the rules above.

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
| Allowed actions | Leave `npm publish` and `npm dist-tag` unticked. Staging is always allowed. |

Never leave "Environment name" blank. With no environment name, npm accepts
any run of a file named `publish.yml` in this repo, from any branch, and steps
1 and 2 protect nothing. Every field is case-sensitive, and npm does not check
them when you save. A trusted publisher cannot be edited: if a field is wrong,
delete it and add it again. `package.json` must keep its `repository` field
pointing at this repo, or npm refuses the provenance.

**7. After the first good release.** In the package settings on npmjs.com,
under Publishing access, pick "Require two-factor authentication and disallow
tokens". The workflow keeps working, and a release by hand still works with
your npm login and 2FA.
