# Releasing

A release goes to npm from GitHub Actions when a version tag is pushed. The
`Publish` workflow (`.github/workflows/publish.yml`) does the work. No npm
token is stored anywhere: the workflow logs in with npm trusted publishing.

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

3. **Watch the run.** Open the `Publish` workflow under the Actions tab, or run
   `gh run watch`. It has three jobs:

   - `verify` runs the checks below, then `npm ci` and `npm test`. Then it packs
     the tarball and prints its sha256, sha1 and file count in the run summary.
   - `publish` waits for approval if the `npm` environment asks for one. Look
     at the hashes from `verify` first, then approve. The job packs the same
     commit again, stops unless it gets the same sha256, and publishes that
     file.
   - `release` creates the GitHub release for the tag, with generated notes.

4. **Check npm.** Use the new version in place of `<version>`:

   ```sh
   npm view restless dist-tags.latest
   npm view restless@<version> dist.shasum
   npm view restless@<version> dist.attestations.provenance.predicateType
   ```

   The first prints the new version. The second prints the same value as
   `sha1` in the run summary. The third prints
   `https://slsa.dev/provenance/v1`, which means the release has provenance.

## What stops a release

The `verify` job stops, and nothing is published, unless all of these hold:

| Check | If it fails |
|---|---|
| The tag is `v` + the `version` in `package.json`, like `v1.2.3` | Delete the tag and push the right one. |
| The tagged commit is on `main` | Merge the work first, then tag the commit on `main`. |
| The version is not on npm yet | A version can be published only once. Bump again. |
| `npm ci` and `npm test` pass | Fix it on `main`, then tag the new commit. |

Pre-release tags like `v1.2.3-beta.1` are refused. Publish those by hand with
`npm publish --tag <name>`.

A run that stopped has published nothing, so the version number is still free.
To try again with the same version, delete the tag, fix the problem, and tag
again:

```sh
git push origin --delete v<version>
git tag -d v<version>
```

## Compare a release with a tarball you reviewed

The summary of the `verify` job lists the hashes of the tarball. To compare
with your own copy, check out the same commit with no local changes and run:

```sh
npm pack
shasum -a 256 restless-<version>.tgz
gunzip -c restless-<version>.tgz | shasum -a 256
```

The first hash is `sha256` in the summary. It matches only if your Node has the
same zlib as the one in the workflow, because zlib decides the compressed
bytes. For example, Node from Homebrew gives a different `.tgz` from the same
files. The second hash is `sha256 of the tar inside`. It does not depend on
zlib, so it is the one to trust across machines. If it matches, the files, the
file names and the file modes are the same.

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

```sh
git checkout main && git pull --ff-only
git status --short            # must print nothing
npm ci
npm publish                   # runs the tests first
```

A release made by hand has no provenance. Do not push a `v` tag for it
afterwards unless you want the tag for the record: the workflow will start,
stop at "already on npm", publish nothing, and show a failed run.

## One-time setup

These are settings, not code, so they are listed here for whoever has to set
them up again.

**npm.** On npmjs.com, open the `restless` package, then Settings, then Trusted
publishing. Add a trusted publisher for GitHub Actions:

| Field | Value |
|---|---|
| Organization or user | `restlesshq` |
| Repository | `onboarding` |
| Workflow filename | `publish.yml` |
| Environment name | `npm` |
| Allowed actions | tick `npm publish` |

Every field is case-sensitive, and npm does not check them when you save. A
new trusted publisher must make its first publish within 2 days, or npm drops
it, so add it just before a release. `package.json` must keep its `repository`
field pointing at this repo, or npm refuses the provenance.

**GitHub environment.** In the repo settings, create an environment named
`npm`. Add required reviewers, and limit "Deployment branches and tags" to the
tag pattern `v*`. The workflow would create the environment on its first run if
it did not exist, but with no protection.

**GitHub tag rule.** In the repo settings, add a tag ruleset for `v*` that
restricts creating, updating and deleting those tags, with only the repository
admins on the bypass list. Without it, anyone with write access can push a
`v*` tag.

The checks inside the workflow stop mistakes. They run from the tagged commit,
so they cannot stop a person who is allowed to push a `v*` tag from changing
them. The tag rule and the environment protection are what stop that.
