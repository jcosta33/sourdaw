# Release

## Semantic version, changelog, and GitHub Release

A version is created by an explicit operator command and by nothing else. No workflow trigger cuts
one, so a deploy — daily or otherwise — leaves the version, the tags, the releases, and
`CHANGELOG.md` exactly as it found them.

Merged pull-request titles are the only source. A squash merge carries its pull request's title onto
`main`, and both commands read the titles back from the pull requests the tag range names, never
from a commit body.

The increment comes from the strongest title in the range: a `!` on any type is breaking, `feat` is
a feature, `fix` and `perf` are fixes, and every other conventional type asks for no version at all.
A range that asks for nothing proposes nothing.

While the major is `0` the leading zero already says the surface may change, so a breaking change
and a feature both take the minor position and a fix takes the patch position. Automation never
emits `1.0.0`: declaring a stable product surface is an owner decision, so the first `1.0.0` is a
deliberate manual edit of `package.json` and the increments above resume from it under the standard
mapping.

The baseline is the latest `vX.Y.Z` tag — the last version that actually exists — and the increment
is what the range above it asks for. Until the first tag exists the baseline is whatever
`package.json` on `main` says, so the first release is that version plus its increment.

`package.json` on `main` may sit ahead of that tag: a release pull request merged and was never
tagged, which is where a refused cut leaves the repository. Proposing again from that state is the
recovery, so it is accepted and the whole tag range is recomputed — the new proposal supersedes the
bump that was never released and often lands on the same version. A manifest _below_ the latest tag
is the one disagreement nothing here produces; it means the version was moved by hand, and it is
refused outright.

Propose the release from a lane:

```sh
pnpm lane:open release --type chore --model <model>
cd <lane>
pnpm release:propose
```

It rewrites the version and the changelog entry, both from the base revision. No release gate pins
the version: the dependency-license proofs and the release inventory pin `package.json` by every key
the packaging path reads except `version`, so the bump moves no digest. Running it again rebuilds that proposal from scratch —
it drops every changelog entry above the newest released one, so a rerun after `main` moved replaces
the stale proposal rather than recording a version that was never tagged. A released entry is a fact
and is never touched. Commit it with the conventional subject it prints, then open the pull request
with `pnpm lane:publish` from the primary checkout, and deliver it the ordinary way — reviewed, then
`pnpm deliver`.

Cut the release from the primary checkout, against the squash commit that merge left on `main`:

```sh
git fetch origin main --tags
pnpm release:cut <X.Y.Z> --commit <merge-sha>
```

Nightly owns the release inventory (tracked sets, licenses, trademark, and asset digests).
Before cutting, prove the release candidate with
`pnpm release:proof:assemble` as described under Release proof below: it runs the aggregate release
inventory (`checkReleaseInventory`, invoked from
`scripts/release-proof/release-assembly.ts`) for the unchanged revision before it publishes the
candidate. `release:cut` itself does not run it.

It creates the annotated tag on that exact revision and one GitHub Release bound to it, through the
same author App the delivery scripts mint.

The release pull request's own merge sits at the end of the range being tagged, and the proposal
that wrote the changelog could not have contained it, so it is dropped from the notes — which is
what makes the notes the set the changelog recorded. It is identified by the pull-request number its
squash subject names, not by that subject's text: a recovery re-proposes the same version, so an
earlier `chore(release)` merge in the range can carry exactly the same subject. That earlier one is
an ordinary entry on both sides — the proposal keeps it, and so do the notes.

Cut refuses a tag or release that already exists, a commit `main` does not contain, a commit whose
`package.json` is a different version, a revision whose squash names no pull request, a version that
does not advance the latest tag, and a committed changelog entry that disagrees with the notes the
tag range produces. That last one means the range moved after the proposal — something merged while
the release pull request was in review. Open a fresh lane on `main` and run `pnpm release:propose`
again: it accepts the merged-but-uncut manifest, rebuilds the entry over the whole range, and the
release pull request it opens supersedes the one that was already merged. Cut that second merge.

`CHANGELOG.md` records every entry in the range. GitHub caps a release body, so a range too long to
publish whole is cut at an entry boundary and the body points at the committed changelog for the
rest — which is the shape a first release covering a long unreleased history takes.

The release carries notes and source. It ships no desktop binaries.

## Release proof

A release candidate is one external directory whose source, web, and macOS
arm64 desktop artifacts carry the same full Git revision. Assemble it from a
clean Sourdaw checkout and local Electron and FFmpeg Git checkouts at the revisions in
`public/legal/ELECTRON-SOURCES.json`:

```sh
pnpm release:proof:assemble -- \
  --output <candidate-directory> \
  --electron-source <electron-git-checkout> \
  --ffmpeg-source <ffmpeg-git-checkout>
```

The assembler clears the ignored web output, runs `pnpm build`, and snapshots
that result before clearing the ignored desktop outputs and running
`pnpm desktop:build`. It requires exactly one newly produced
`Sourdaw-<version>-arm64-mac.zip` and its canonical
`Sourdaw-<version>-arm64.dmg`, with independent container SHA-256 digests.
The strict ZIP extraction supplies the resource census, legal-file hashes,
application layout, and arm64 executable identity. Native macOS validation
verifies the DMG checksum and mounts it read-only without launching the app.
Both formats must have identical complete app trees: file bytes and executable
modes, directory entries, and contained symlink targets. The recorded census
must match both trees. It rechecks the Git revision and complete source
cleanliness after each build, validates the candidate in a temporary sibling
directory, and publishes the requested output directory only after every check
passes. Final signed or stapled candidate bytes require fresh container digests
and pair verification; this proof does not establish notarization or store admission.

The candidate includes revision-rooted Sourdaw, Electron, and FFmpeg source
archives from verified Git commits. Its adjacent FFmpeg build manifest and
Electron build-input copies are generated from the pinned Electron commit and
identify the macOS arm64 release target and `libffmpeg.dylib` output.

Validate the complete candidate from the same Sourdaw revision:

```sh
pnpm release:proof -- --candidate <candidate-directory>
```

Validation fails when any manifest is malformed or stale; an artifact,
archive, commit object, source tree, build input, notice, or legal file is
missing or changed; material is not adjacent to the desktop DMG/ZIP pair; the package
layout or architecture is wrong; or source, web, and desktop evidence does not
bind to the same revision. It also verifies the packaged Electron fuses,
`libffmpeg.dylib`, and `app.asar` renderer against Electron's non-proprietary
FFmpeg build and the renderer output used by the in-process desktop build.
Unreferenced files also fail the candidate's closed file census. Packaged
`libffmpeg` comes from Electron's standalone `ffmpeg-v<version>` archive, which
contains no AAC or H.264 software decoders. The macOS arm64 FFmpeg reference
staged by `afterExtract` is checked by SHA-256 against the pinned
`ELECTRON-SOURCES.json` `ffmpegSha256` member digest; the packaged digest is
recorded separately. If signing changes those bytes,
the proof compares the remaining complete file content and requires strict macOS
code-signature verification of both snapshots. The aggregate release inventory,
Electron provenance, LGPL provenance, and project-license gate runs for the
same unchanged revision before the candidate directory is published.

### Private Windows and Linux corresponding-source proof

From a clean Sourdaw checkout on macOS or Linux, assemble one source-only
candidate for Windows x64 and Linux x64. Use a new external output directory
and local Git checkouts at the pinned revisions: Electron and FFmpeg from
`public/legal/ELECTRON-SOURCES.json`, and Faust, Faust libraries and lamejs from
`public/legal/SOURCES.json` (component `faustwasm` sources `faust-core` and
`faust-libraries`, and component `lamejs` source `lamejs`).

```sh
node scripts/releaseProof.ts assemble-source \
  --output <private-source-candidate-directory> \
  --electron-source <electron-git-checkout> \
  --ffmpeg-source <ffmpeg-git-checkout> \
  --faust-source <faust-git-checkout> \
  --faustlibraries-source <faustlibraries-git-checkout> \
  --lamejs-source <lamejs-git-checkout>

node scripts/releaseProof.ts check-source \
  --candidate <private-source-candidate-directory>
```

Although named for the Windows and Linux FFmpeg proof, the candidate carries
six revision-rooted source archives, commit objects, and `.trees` Git tree-object
packs (Sourdaw, Electron, FFmpeg, Faust, Faust libraries and lamejs) plus the
Electron build inputs. Pins are read from `public/legal/SOURCES.json` in the exact
committed Sourdaw tree, never from working-tree edits. The verifier checks each
commit object against its pinned revision, decodes the hash-framed raw Git tree
objects starting at the commit's tree SHA-1, and compares every archive blob,
symlink, mode, and directory entry against those verified trees (gitlink submodule
placeholders included without needing submodule contents). It compares the
adjacent Electron build inputs and ordered FFmpeg patches to the verified Electron
tree. It checks both platform
recipes and `lgplRecipes` in `corresponding-source-proof.json` against the verified
build recipes. Follow the [native build prerequisites and steps](desktop-ffmpeg-source.md#prepare-the-matching-source-tree)
to produce `ffmpeg.dll` on Windows and `libffmpeg.so` on Linux, and
[RELINKING.md](../public/legal/RELINKING.md) for the Faust compiler and lamejs recipes.

These commands verify source and build inputs for a private rehearsal. Binary
rebuild equivalence, installer correspondence, legal completeness, and public
distribution acceptance require separate evidence. Use the aggregate release
proof above for release admission.

## Desktop asset verification

Check the correspondence between a desktop candidate's package bytes and its smoke receipts:

```sh
node scripts/verifyDesktopReleaseAssets.ts <candidate-directory> <X.Y.Z> <40-hex-sha>
```

Supply the expected version and full source revision from the release proposal independently of the
candidate. Keep the candidate in a private staging directory with no concurrent writers. The
directory contains exactly four package files, their four `smokeDesktopPackage.ts` receipts named
`dmg.json`, `zip.json`, `nsis.json` and `appimage.json`, and `desktop-release-assets.json`.

To assemble the manifest in a private candidate directory, start with just the four packages and
their receipts. Run the following with `candidate`, `version` and `revision` set from the release
proposal and your staging location.

```sh
manifest=$(node scripts/verifyDesktopReleaseAssets.ts --print-manifest "$candidate" "$version" "$revision") &&
    (set -C; printf '%s\n' "$manifest" > "$candidate/desktop-release-assets.json")
```

The command calculates the sizes and hashes from the package files and emits JSON only after all
four receipts match those packages and the proposed revision. On failure, the staging directory
stays available for diagnosis. Run the verification command above on the assembled directory.

The manifest has `schemaVersion` set to `1`, the release `version`, the full `sourceRevision`, and
an `assets` array. Each row contains `format`, `platform`, `arch`, the package filename `name`, a
positive byte `size` below GitHub Releases' 2 GiB per-file limit, and lowercase hexadecimal
`sha256`. Include one asset for each row below and substitute the expected release version into
each filename.

| Format     | Platform | Architecture | Filename                          |
| ---------- | -------- | ------------ | --------------------------------- |
| `dmg`      | `darwin` | `arm64`      | `Sourdaw-<version>-arm64.dmg`     |
| `zip`      | `darwin` | `arm64`      | `Sourdaw-<version>-arm64-mac.zip` |
| `nsis`     | `win32`  | `x64`        | `Sourdaw Setup <version>.exe`     |
| `appimage` | `linux`  | `x64`        | `Sourdaw-<version>.AppImage`      |

The verifier checks the package name against the expected release version and the local file's size
and SHA-256 against the manifest. Each matching receipt must record a successful launch, a bundled
sample read, native IPC and CLAP fixture discovery on the required platform. The DMG and ZIP
receipts must also report the pinned macOS minimum as the string `13.0`. Treat a pass as evidence
of consistency between the filenames, bytes, manifest, and receipts. Release admission
still requires verifying the version inside each installer, a trusted producer to authenticate
the manifest and receipts, platform signature and notarization checks, corresponding source and
notices, and workflow acceptance after downloading the exact distribution bytes. Those steps
and public publication are outside this command.

## Re-landing Dependabot security-update PRs

Dependabot cannot run `pnpm release:restamp` or pass Sourdaw's branch, commit-author, and
release-inventory gates directly. Re-land open Dependabot security-update PRs into an owned lane
instead of merging the bot's branch:

```sh
pnpm lane:reland-dependabot <pr-number> --model <model> [--type <build|fix>] [--slug <slug>] [--path <absolute-checkout-path>]
```

The command validates that `<pr-number>` is an open `dependabot[bot]` PR targeting `main`, opens
an owned lane via `lane:open`, fetches `refs/pull/<pr-number>/head` in an isolated git directory
without touching `FETCH_HEAD`, cherry-picks the non-merge dependency changes onto `origin/main`
(failing closed if any file outside dependency manifests/lockfiles was modified), installs
dependencies with `--ignore-scripts`, runs `pnpm release:restamp` and `checkReleaseInventory`, and
commits the restamped tree under the lane's author App identity.

Deliver the replacement lane through the standard route:

1. Let PR CI's typecheck and affected-unit checks cover any API changes the bump introduces.
2. Publish from the protected primary checkout with `pnpm lane:publish --lane <lane-path> --summary ... --test ...`.
3. Complete `Gate` and blind review (`pnpm review:prepare`, blind draws, `pnpm review:publish`), then merge with `pnpm deliver <new-pr>`.
4. Close the original Dependabot PR with `pnpm pr:supersede <pr-number> --head <dependabot-head-sha> --replacement <merged-pr> --lineage <lineage-json>`.
