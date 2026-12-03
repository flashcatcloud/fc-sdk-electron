# Agent guide

Notes for anyone (human or coding agent) changing or releasing this repository.

## Branches

`publish` is the release branch. Pull requests target `publish`, and releases are tagged on it.

## Release notes

Every release publishes this version's section of `CHANGELOG.md` as the GitHub Release body. The release workflow cuts that section out with `.github/scripts/extract-release-notes.sh` **before anything is published**, and the run fails when the section is missing, empty, or present more than once. There is no fallback text, so a release without notes does not go out.

- Write the section before you tag the release.
- Write user-facing changes only: what someone using the SDK will notice (new features, fixes, behaviour changes, required migrations). Leave out CI, refactoring and test-only changes.
- Use exactly the heading format below. The version in the heading must equal the version being released.
- `.github/scripts/extract-release-notes.sh` is shared by all Flashcat SDK repositories. Keep it byte-identical to the other copies; change it everywhere or not at all.

Heading: `## [X.Y.Z]`.

## Releasing

`.github/workflows/publish.yml`, run manually:

1. Bump `version` in `package.json` through a pull request into `publish`.
2. Tag the merge commit `vX.Y.Z` (it must equal the `package.json` version) and push the tag.
3. Actions → Publish → run it from the tag. Run it with `dry_run` first.

The `CHANGELOG.md` section is checked right after the tag is validated, before dependencies are installed — dry runs included, so a dry run already tells you when the notes are missing. Publishing with `npm_tag: next` creates a GitHub Release marked as a prerelease and not as the latest release.
