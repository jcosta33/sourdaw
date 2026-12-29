# Desktop Packaging

Desktop packaging is an Electron shell around the browser build and the Rust
native addon. The package layout must leave the renderer in the archive and the
native addon and sample library as real files beside it.

## Native artifact production

`scripts/buildNativeAddon.ts` queries the selected PATH Cargo with `cargo -Vv`
from the repository root and requires one reported host target. That Cargo host,
rather than Node's architecture or a physical CPU inference, selects the native
Darwin, Linux or Windows artifact names. Unsupported or malformed hosts fail
before compilation. This producer builds for Cargo's reported host only;
cross-compilation is outside its contract.

Both Cargo builds explicitly pass that concrete host through `--target` and an
absolute output root through `--target-dir`. The root is `CARGO_TARGET_DIR`,
resolved against the repository root when relative, or `<repo>/target` when unset.
Empty or invalid roots are refused. The addon is read only from
`<root>/<host>/release/<cdylib>`; the scanner is read only from
`<root>/scan-helper/<host>/release/<helper>`. They are staged beside the native
crate as `sourdaw-native.node` and `sourdaw-plugin-scan-helper[.exe]`, preserving
the helper's mode. Only the helper build overrides `CARGO_PROFILE_RELEASE_LTO=false`.

An explicitly set `CARGO_BUILD_TARGET` must equal the reported host or Cargo's
`host-tuple` spelling; empty, custom and conflicting targets are refused before
either build. Cargo configuration defaults such as `build.target` and
`build.target-dir` are instead deliberately overridden by the command's explicit
target and directories, so personal configuration cannot redirect the outputs
away from the paths this script reads. See Cargo's
[build options](https://doc.rust-lang.org/cargo/commands/cargo-build.html) and
[verbose version query](https://doc.rust-lang.org/cargo/commands/cargo-version.html).

To check the producer on a native runner as optional diagnostics, never a required
PR or delivery gate, invoke it from the repository root with `CARGO_TARGET_DIR`
set to a path containing spaces, then inspect the two staged files. For example, in a POSIX shell:

```sh
CARGO_TARGET_DIR="target/native desktop" node scripts/buildNativeAddon.ts
```

Setting `CARGO_BUILD_TARGET=wasm32-unknown-unknown` on that invocation must exit
nonzero with `CARGO_BUILD_TARGET must be the native Cargo host ... or host-tuple`
before compilation. Process-boundary doubles cover output routing and staging;
they do not establish actual Windows or Linux compilation, loadability, or package
acceptance. The Nightly `native-parity` job invokes this same CLI and requires the staged
addon before loading it for parity checks. The `Desktop package smoke` workflow
exercises `desktop:build` on native runners and verifies the finished packages.

## Native artifact admission

The electron-builder `afterPack` hook validates the files the shell actually loads:
`Resources/sourdaw-native.node` and `Resources/sourdaw-plugin-scan-helper`
(`.exe` on Windows). Other platforms use the package's `resources` directory.
The expected OS and CPU come from electron-builder's target, never the build host
or the fixed artifact filenames. A host-native Cargo build alone cannot satisfy
a different packaging target.

Before mutating Electron fuses or signing, the hook requires matching thin arm64
macOS Mach-O, x64 Windows PE32+, or x64/arm64 Linux ELF64 artifacts. It checks the
addon/shared-library and helper/executable kinds, inspected header and table bounds,
file-backed extents, and Unix helper execute permissions when the packaging host
exposes Unix mode bits. ELF System V ABI is
accepted for Linux, including position-independent executable helpers. Fat/universal
Mach-O and targets outside the pinned Electron runtime contract are refused.
The subsequent legal-file digest checks, fuse mutation, and fuse readback remain
mandatory. Header reads have a bounded metadata budget; the complete binaries are
not materialized in memory.

This guard establishes target identity and inspected structure. It does not prove
loadability, native ABI compatibility, linked-library availability, complete binary
integrity, signing, installation, or runtime behavior. Its fixture coverage does not
establish that Windows or Linux packages have been built or tested, and admitting
Linux arm64 identity does not add a distribution target.

## Distribution prerequisites

Each offered platform needs native addon and helper builds from the same source
revision on its corresponding native runner, followed by packaging and verification
of the final artifacts. The package smoke workflow mounts the macOS ARM64 DMG,
extracts the macOS ARM64 ZIP, silently installs the Windows x64 NSIS installer,
and extracts and runs the Linux x64 AppImage under Xvfb. Each launch uses a fresh
profile and checks the packaged `app://` renderer, a bundled sample, native IPC and
CLAP discovery through the shipped scanner. Receipts bind those observations to
the source revision and package checksum.
Each receipt records the digest of the installed FFmpeg library and every packaged legal file.
Before launch, the installed legal directory must match the checked-out legal files and the
pinned Electron license and Chromium notices for that target.

The macOS packages declare macOS 13.0 (Ventura) as the minimum, following the
[Electron runtime requirement](https://www.electronjs.org/docs/latest/breaking-changes#removed-macos-12-support).
Before each launch, the smoke workflow checks `LSMinimumSystemVersion` in the
packaged app's `Contents/Info.plist` and records it in the successful DMG and ZIP
receipts. The native launch runs on `macos-15`. Runtime acceptance on macOS 13
requires a separate run on that OS.

- macOS distribution requires a Developer ID signing setup, notarization and
  verification of the downloaded app. `identity: '-'` provides ad-hoc signing only.
  Public macOS release assets are tracked in
  [#2854](https://github.com/jcosta33/sourdaw/issues/2854) and
  [#2860](https://github.com/jcosta33/sourdaw/issues/2860).
- Windows requires its signing setup and an installed-package smoke test on the
  supported Windows baseline. ASIO is not supported by this configuration.
- Linux requires a declared dependency baseline and actual package/install smoke
  testing on the offered distributions.

Release proof must bind the exact final artifacts and checksums to their source
revision, native build evidence, legal material, and runtime verification. On every
offered platform, exercise record → edit → undo/redo → save → reopen → export,
audible output, and native plugin loading/scanning, including failure recovery.
Packaging configuration and header fixtures cannot substitute for those observations.
Signing accounts or services must be chosen separately; this contract chooses or
purchases none. Initial manual downloads are valid; an updater is optional.

## Runtime boundaries

The renderer is packaged in `app.asar`. Native `.node` and linked library files
are unpacked because they must be loaded from the filesystem. Samples are shipped
as resources outside the archive for the same reason.

The decoder glue is imported from a computed renderer URL and loads its WASM
sibling relative to the glue. The production Vite build verifies both copied
files against the declared pair’s manifest digests in its output directory. Desktop build
archives that same output, and release proof checks the archive against it. The
generated decoder glue requires a byte-preserving checkout on every platform.
The shared E2E build (`scripts/sharedE2eBuild.ts`) omits public assets from its artifact and verifies the pair
after each worker restores them. No CI workflow builds it now that pull requests run no end-to-end tests; the script
remains pending its removal or reuse in #8657.

The macOS entitlement set enables hardened-runtime JIT and third-party native
library loading, and disables the App Sandbox for the current plugin-capable
build. Those settings describe this local package; they are not a claim of
distribution hardening.
