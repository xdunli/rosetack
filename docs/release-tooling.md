# Release tooling

Two zero-dependency scripts keep patch releases and history bundles mechanical.

## `scripts/version-tick.mjs`

Counts the commits since the last tag (`git describe --tags --abbrev=0` +
`git rev-list --count`) and releases once the count reaches this cycle's target.
The cycle is 35 commits (`ROSETACK_RELEASE_EVERY` overrides it); the target is
still derived from the tag name, so repeated runs on the same range agree.

When due, it bumps only the patch number (`0.2.6` -> `0.2.7`, never the minor),
updates `package.json`, the two root entries of `package-lock.json` and
`src/FRAMEWORK_VERSION`, folds the bump into the last commit with
`git commit --amend --no-edit`, and makes an annotated `vX.Y.Z` tag. It never
pushes.

A version already stamped ahead of the last tag (the files were updated while
the commits piled up) is released as-is: the script tags that stamped version
and leaves the commit alone instead of bumping again and skipping it.

```sh
node scripts/version-tick.mjs           # check, and release when due
node scripts/version-tick.mjs --check   # only report; writes nothing
```

The worktree must be clean for a real run.

## `scripts/release-zip.mjs`

Two shapes of release archive, same version source (the latest tag):

**Bundle (default).** `git bundle create` packs the full history of `main` into
`F:\BaiduSyncdisk\iots-work\rosetack-<version>.zip`. The zip holds exactly one
file, `rosetack.bundle`; restore it with `git clone rosetack.bundle rosetack`.

**Tree (`--tree`).** Writes `rosetack-<version>-tree.zip`: every tracked file
plus the complete `.git` directory under one `rosetack/` folder. Unzip it and
the checkout is already there — `git describe` says `vX.Y.Z`, `git status` is
clean, no clone step. It refuses a dirty worktree or a HEAD that is not the
release tag, so the archive cannot claim a version its files are not.

```sh
node scripts/release-zip.mjs                 # bundle zip
node scripts/release-zip.mjs --tree          # ready-to-run tree zip
node scripts/release-zip.mjs --force         # overwrite an existing one
node scripts/release-zip.mjs --out <dir>     # write somewhere else
```

An existing zip is refused unless `--force` is passed.

## Tests

`npm run test:release` (`tests/test-release.mjs`) drives both scripts in
throwaway clones under the system temp directory: below the target nothing
changes; at the target the patch rises, the bump lives inside the last commit
and an annotated tag appears; the bundle zip restores the same `main` history;
the tree zip extracts to a clean checkout that describes as the tag; and
`0.2.99` releases as `0.2.100`, never `0.3.0`.
