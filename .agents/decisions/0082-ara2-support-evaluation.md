---
type: adr
id: 0082
title: Support VST3 ARA 2 after helper-process isolation and archive storage
status: accepted
date: 2027-01-01
accepted: 2027-01-01
owner: The Sourdaw team
sources:
    - https://github.com/Celemony/ARA_SDK
    - https://github.com/Celemony/ARA_API
    - https://github.com/Celemony/ARA_Library
    - https://github.com/Celemony/ARA_Examples
    - https://github.com/free-audio/clap
    - https://github.com/free-audio/clap-wrapper
    - https://github.com/steinbergmedia/vst3_pluginterfaces
    - .agents/decisions/0003-engine-owned-plugin-runtime-owner.md
    - .agents/decisions/0004-plugin-hosting-security-policy.md
    - .agents/decisions/0021-plugin-isolation-by-binary-with-per-plugin-override.md
    - .agents/decisions/0031-native-plugin-format-strategy.md
    - public/legal/PLUGIN-INTERFACE-NOTICES.txt
    - release/open-source-inventory.json
    - LICENSE
    - NOTICE
    - SECURITY.md
---

# 0082 — Support VST3 ARA 2 after helper-process isolation and archive storage

**Accepted 2027-01-01 (owner decision for #11022).** The owner accepted **Build VST3 ARA 2 in
sequence** behind concrete prerequisites (superseding the earlier proposed deferral draft), rather
than deferring ARA 2 or pursuing CLAP/multi-format ARA 2. No runtime or host code, dependencies, or
legal notice files change in this decision commit itself; implementation is split across the
sequenced issues listed below.

## Context

Issue #11022 asks whether Sourdaw should support ARA 2 for clip-integrated pitch, timing, and
spectral editors — such as Melodyne, SpectraLayers, Revoice Pro, VocAlign, Auto-Tune Graph Mode,
and Synthesizer V — given that Sourdaw already ships built-in Knead for part of that workflow.

Codebase findings in this record are evaluated against `origin/main` at
`14e5fed0c373cb6130f38b78f7bfcc50b06b022d`. No device measurement or runtime prototype was
performed.

## SDK licensing and legal interaction

- **Celemony ARA SDK (`Celemony/ARA_SDK`).** The upstream umbrella repository holds submodules
  `ARA_API` (core C specification headers including `ARAInterface.h`, `ARAConfig.h`, `ARAVST3.h`,
  and `ARACLAP.h`), `ARA_Library` (C++ helper wrappers), and `ARA_Examples` (`ARAMiniHost` in pure
  C and the `ARATestHost` validation tool). Public release `2.3.0` was published on 2025-11-06
  (prior tagged releases: `2.2.0` on 2022-11-07, `2.1.0` on 2022-01-06, and the initial open-source
  `2.0.0` in May 2021).
- **License terms.** `Celemony/ARA_SDK` is distributed under the **Apache License, Version 2.0**
  (`Copyright (c) 2012-2025, Celemony Software GmbH`). There are no direct licensing fees and no
  mandatory host certification or qualification program. Because Sourdaw's own `LICENSE` is
  Apache-2.0, the license is compatible with Sourdaw's codebase and distribution. Adoption requires
  retaining copyright/attribution notices and `NOTICE.txt` contents under Apache-2.0
  Sections 4(c)–4(d), mirroring Sourdaw's existing `NOTICE` and
  `public/legal/PLUGIN-INTERFACE-NOTICES.txt` pattern.
- **Trademarks.** Apache-2.0 Section 6 grants no trademark rights. "ARA", "Audio Random Access",
  "Celemony", and "Melodyne" are trademarks of Celemony Software GmbH. Any future UI or
  documentation naming ARA must attribute Celemony without implying endorsement or certification and
  must not ship Celemony logos without permission.
- **Secondary Rust binding caution.** Third-party crate `ara2-bridge-sys` (`MIT OR Apache-2.0`
  wrapper code) carries documentation referencing legacy Celemony ARA 2 terms. Before any future
  integration lands, Sourdaw must inspect the exact upstream `LICENSE` and `NOTICE.txt` at the
  tagged `Celemony/ARA_SDK` commit it adopts, matching the byte-pinning precedent in
  `public/legal/PLUGIN-INTERFACE-NOTICES.txt` and
  [ADR 0031](0031-native-plugin-format-strategy.md).
- **Steinberg VST3 interaction.** Per [ADR 0031](0031-native-plugin-format-strategy.md), Sourdaw
  hosts VST3 under the MIT-licensed VST SDK 3.8.0 (tag `v3.8.0_build_66`, commit
  `31d6eeba6daaa3e2a8bfbe3e7a90ca0b7fbfbc1c`, released 2025-10-20) via pure-Rust `vst3` `0.3.0`
  (sole dependency `com-scrape-types` `0.1.1`) with zero C/C++ compilation units. `vst3` `0.3.0`
  does not include ARA headers (`ARAVST3.h`). Taking `ARA_API` would require either generating
  pure-Rust C-vtable bindings (preserving Sourdaw's zero C/C++ build edge) or adding a C/C++ shim
  (especially if using `ARA_Library`, which is C++). Steinberg's MIT notice and VST® trademark
  obligations from [ADR 0031](0031-native-plugin-format-strategy.md),
  `public/legal/PLUGIN-INTERFACE-NOTICES.txt`, and `release/open-source-inventory.json` remain
  unchanged. Because [ADR 0031](0031-native-plugin-format-strategy.md) permanently excludes VST2 and
  Audio Units (AU), AU-based ARA 2 is out of scope.

## Plugin format support

- **VST3 ARA 2.** Established cross-platform host path on Windows, macOS, and Linux. Defined in
  `Celemony/ARA_API`'s `ARAVST3.h` via `ARA::IPlugInEntryPoint` / `ARA::IPlugInEntryPoint2`,
  exposing `ARAFactory` through `getFactory()` and binding plugin instances with
  `bindToDocumentController()`.
- **CLAP ARA 2.** Split ecosystem status. The core `free-audio/clap` repository
  (`include/clap/ext/` and `draft/`) does **not** include a ratified core ARA extension. Companion
  CLAP headers live in Celemony's `ARA_API` (`ARACLAP.h`, `CLAP_EXT_ARA_FACTORY`,
  `CLAP_EXT_ARA_PLUGINEXTENSION`), and `free-audio/clap-wrapper` bridges CLAP-ARA plugins into VST3
  and AUv2 (`kAudioUnitProperty_ARAFactory` / `kAudioUnitProperty_ARAPlugInExtensionBindingWithRoles`).

| Editor | Plugin formats | ARA 2 support | CLAP status |
| --- | --- | --- | --- |
| Melodyne (Celemony) | VST3, AU, AAX | Yes | No |
| SpectraLayers (Steinberg) | VST3, AU, AAX | Yes | No |
| Revoice Pro / VocAlign (Synchro Arts) | VST3, AU, AAX | Yes | No |
| Auto-Tune (Antares) | VST3, AU, AAX | Yes | No |
| Synthesizer V (Dreamtonics) | VST3, AU, AAX | Yes | Not documented as shipping CLAP |

Under [ADR 0031](0031-native-plugin-format-strategy.md), VST3 is the only practical format for
reaching the major commercial ARA 2 editors today.

## Architectural impact on Sourdaw

- **Clips, audio sources, and `daw-engine` playback.** ARA 2 operates on a hierarchical model
  (`DocumentController`, random-access `AudioSource`, non-destructive `AudioModification`,
  timeline-placed `PlaybackRegion`, plus tempo and musical context via `ARAContentAccess`). In
  Sourdaw, `Arrangement`'s `Clip` (`src/modules/Arrangement/models/Track.ts`) tracks buffer and file
  references (`audioBufferId`, optional `fileId`, `assetHash`), offsets, loops, fades,
  `stretchMode`/`stretchRatio`, and `kneadState`. In Rust, `daw-engine`'s `TimelineClip`
  (`crates/daw-engine/src/timeline/clips/mod.rs`) holds
  `ClipMaterial::Resident { left: Arc<[f32]>, right: Arc<[f32]> }` or
  `ClipMaterial::Windowed(Box<PlaybackWindowSource>)` alongside placement, playback, window, and
  fade metadata (`MAX_TRACK_CLIPS = 1024`), not random-access source-file descriptors or
  plugin-driven region renderers. Supporting ARA 2 would require a persistent audio-source identity
  registry wired to tempo/time-signature maps (`crates/daw-engine/src/transport_map.rs`), clip
  splits, trims, loops, alternatives, and both live and offline schedulers.
- **Plugin-host trait boundary and non-RT ownership ([ADR 0003](0003-engine-owned-plugin-runtime-owner.md)).**
  `AudioPlugin` (`crates/daw-plugin-host/src/traits/audio_plugin.rs`) and `HostedRuntime`
  (`crates/daw-plugin-host/src/runtime.rs`) model per-instance block processing (`process`),
  parameters, GUI lifecycle, and opaque `get_state`/`set_state` blobs
  (`MAX_STREAM_BYTES = 256 * 1024 * 1024`, `SDV3` container magic in
  `crates/daw-plugin-host/src/vst3_wrapper.rs`). They have no `DocumentController`, multi-clip
  region binding, random-access audio-source callbacks, or archive streaming. Per
  [ADR 0003](0003-engine-owned-plugin-runtime-owner.md), any `DocumentController` would have to
  live under the non-RT runtime owner, never inside `AudioScheduler` or behind a mutex shared with
  the audio thread.
- **Undo, persistence, and CRDT collaboration.** ARA 2 plugins keep opaque mutable document state
  across multiple regions and tracks and rely on the host to drive undo/redo and serialization via
  `storeObjectsToArchive` and `restoreObjectsFromArchive` (`ARAArchivingController`). Sourdaw's
  project truth is an Automerge CRDT (`CrdtDocument`, `.sdaw`), mutated through `executeAppAction`
  with synchronous `describe()` inverses (or callback-based `pushUndoEntry` entries). Today,
  built-in `DeviceStateChunk` uses structured mergeable JSON, while external plugin state uses
  opaque base64 `Device.externalStateChunk`, which
  `src/modules/PluginHost/useCases/pluginLifecycle/reconcileExternalPluginState.ts` cannot merge
  concurrently (emitting `"Collaborator update not applied — local edits in this plugin differ."`).
  Multi-clip opaque ARA archives magnify both problems: concurrent edits cannot merge
  field-by-field in Automerge, storing large binary archives inline would bloat CRDT history and
  sync traffic (external content-addressed assets cap at `MAX_ASSET_SIZE = 512 * 1024 * 1024` in
  `src/modules/Collaboration/models/CollaborationTypes.ts`), and plugin-editor edits happen
  asynchronously outside `executeAppAction`, so undo needs explicit archive snapshot or delta hooks
  rather than synchronous `describe()` inverses.
- **Freeze, offline bounce, and process isolation ([ADR 0021](0021-plugin-isolation-by-binary-with-per-plugin-override.md), `SECURITY.md`).**
  `freezeTrack` (`src/modules/Arrangement/useCases/freezeBounce/freezeTrack.ts`) captures the track
  synchronously before the first `await`, refreshes hosted plugin tails, renders deterministically
  via `OfflineRenderer` (`crates/daw-engine/src/offline.rs`, reusing `AudioScheduler` at
  `OFFLINE_BLOCK_FRAMES = 512`), validates against silent bakes, and re-checks the source signature and `documentHeads` before committing inside a captured Automerge storage transaction scope. ARA 2 introduces
  asynchronous analysis and rendering readiness alongside archive-backed state that would need to
  enter staleness digests (`sourceContentHash`, computed via `digestFreezePrintInput` in `src/modules/Arrangement/useCases/freezeBounce/initStalenessDetection.ts`), offline readiness gating, and
  tail handling. On safety: `SECURITY.md` records that scan isolation is not hosting isolation —
  loaded CLAP and VST3 plugins currently run in-process inside the native application process,
  while helper-per-binary isolation
  ([ADR 0021](0021-plugin-isolation-by-binary-with-per-plugin-override.md)) is not yet implemented.
  Celemony also pruned experimental ARA IPC drafts during the 2.3 cycle, so shipping out-of-process
  ARA 2 IPC before baseline plugin-hosting isolation would compound risk and complexity.

## Overlap with built-in Knead

Sourdaw's built-in `Knead` module (`src/modules/Knead/`) already provides core monophonic pitch
editing:

- **Analysis (`dspAnalysis.ts`).** Monophonic pitch analysis detects voiced F0 frames with
  `periodicity > 0.6`, segments note blobs splitting at `>= 100` cents, computes a
  confidence-weighted pitch center, and keeps transient/contour analysis out of the CRDT until
  edited.
- **Per-clip tuning model (`Track.ts`, `KneadClipDefaults.ts`, `kneadStore.ts`).** Persisted
  `ClipKneadState` (`src/modules/Arrangement/models/Track.ts`) stores `blobs`, `retuneSpeedMs`,
  `humanizePercent`, and `formantPreserve`. `projectClipKneadState.ts` strips Knead-owned
  tolerances and per-blob tuning extras — defined by `DEFAULT_KNEAD_CLIP_SETTINGS` and
  `DEFAULT_NOTE_BLOB_TUNING` in `src/modules/Knead/models/KneadClipDefaults.ts` (`toleranceCents`,
  `toleranceTimeMs`, `driftPercent`, `vibratoDepthPercent`, `vibratoRateHz`, `formantShiftCents`,
  `gainDb`, `muted`) — which hydrate `KneadClipState` and `NoteBlob` in
  `src/modules/Knead/stores/kneadStore.ts`.
- **Undoable commit flow (`commitPitchEdit.ts`).** Renders deterministic app-relative
  `pitch-edits/v2/<digest>.wav` outputs, swaps source pointers inside a captured transaction, clears
  analysis to prevent double-shifting, refuses locked clips and frozen tracks, and restores exact
  pointers and `assetHash` on undo.

What ARA 2 uniquely adds beyond Knead:

- Polyphonic pitch and time editing (Melodyne).
- Full spectral editing, unmixing, and repair (SpectraLayers).
- Multi-track vocal guide/dub timing and pitch alignment (Revoice Pro, VocAlign).
- Commercial Graph Mode tuning workflows (Auto-Tune).
- Timeline-coupled vocal synthesis workflows (Synthesizer V).

## Options considered

- **Option A — Build VST3 ARA 2 in sequence (accepted).** Commit to VST3 ARA 2 behind concrete
  prerequisites: helper-process isolation (`#590` /
  [ADR 0021](0021-plugin-isolation-by-binary-with-per-plugin-override.md); broader hosting
  correctness tracked in `#6576`), out-of-band
  content-addressed archive storage (`#11343`), `Celemony/ARA_SDK` `2.3.0` Apache-2.0
  notice/trademark byte-pinning plus pure-Rust `ARA_API` (`ARAVST3.h`) C-vtable bindings
  (`#11344`), and a first single-clip working case (`#11347`). This accepted Option A replaces the
  earlier proposed deferral draft (from PR `#11305`).
  - *Tradeoffs and risks:* Avoids a C/C++ toolchain and inline CRDT bloat, and avoids compounding
    risk on an in-process plugin runtime, at the cost of a longer sequenced runway before ARA 2
    workflows ship.
- **Option B — Defer ARA 2 (not selected).** Keep hosting isolation and Knead focus without
  committing a VST3 ARA 2 build sequence or splitting implementation issues. Rejected by the owner in
  favor of a concrete sequenced build plan.
- **Option C — Full multi-format ARA 2 host (VST3 + CLAP) (not selected).** Implement both
  `ARAVST3.h` and `ARACLAP.h`, multi-track guide/region binding, collaborative archive UX,
  offline/freeze readiness, and custom out-of-process ARA IPC.
  - *Tradeoffs and risks:* Highest cost and premature today: flagship ARA editors do not ship CLAP
    builds, `free-audio/clap` lacks a ratified core ARA extension, baseline hosting isolation is
    unshipped, and Celemony pruned draft ARA IPC in the 2.3 cycle.

## Decision & sequenced build plan

**Accepted decision: Option A — Build VST3 ARA 2 in sequence behind concrete prerequisites.**

Implementation follows this dependency chain:

0. **Prerequisite 0 — Helper-process plugin hosting isolation (`#590`, [ADR 0021](0021-plugin-isolation-by-binary-with-per-plugin-override.md); broader plugin-hosting correctness tracked in `#6576`, which lists out-of-process containment as a non-goal pointing to `#590`).**
   Baseline hosting isolation must exist before ARA 2 plugin code runs; `SECURITY.md` notes scan
   isolation is not hosting isolation.
1. **Step 1 — Out-of-band content-addressed binary archive store (`#11343`).**
   Store opaque multi-clip plugin archives outside inline Automerge CRDT history (aligned with
   [ADR 0014](0014-project-persistence-architecture.md) and collaboration asset bounds), with
   bounded undo/redo archive-pointer swaps, explicit collaboration conflict outcomes (no silent
   merge), and freeze staleness digest integration (`digestFreezePrintInput`).
2. **Step 2 — Pin `Celemony/ARA_SDK` `2.3.0` Apache-2.0 notices and add pure-Rust `ARA_API` (`ARAVST3.h`) C-vtable bindings (`#11344`).**
   Explicit **first ARA gate** before any ARA runtime code lands: byte-pin upstream `LICENSE` and
   `NOTICE.txt` at tagged `Celemony/ARA_SDK` `2.3.0` under Apache-2.0 Sections 4(c)–4(d) in
   `public/legal/PLUGIN-INTERFACE-NOTICES.txt` and `release/open-source-inventory.json` (plus
   `public/legal/DEPENDENCY-LICENSES.txt` if a crate dependency is added), enforce Section 6
   trademark non-endorsement for "ARA", "Audio Random Access", "Celemony", and "Melodyne" (no
   Celemony logos), and declare pure-Rust `#[repr(C)]` vtable bindings preserving the zero C/C++
   build edge per [ADR 0031](0031-native-plugin-format-strategy.md) (no C++ `ARA_Library`).
3. **Step 3 — First working single-clip VST3 ARA 2 host case (`#11347`).**
   Single audio clip on one audio track bound to a VST3 ARA 2 plugin inside helper-process
   isolation ([ADR 0021](0021-plugin-isolation-by-binary-with-per-plugin-override.md)), non-RT
   `DocumentController` / `AudioSource` / `AudioModification` / `PlaybackRegion` lifecycle
   ([ADR 0003](0003-engine-owned-plugin-runtime-owner.md)), archive persistence via `#11343` with
   save/reopen/undo/redo and explicit collaboration conflict handling, and freeze/offline export
   readiness (`freezeTrack.ts`, `offline.rs`, `initStalenessDetection.ts`).

**Explicit scope exclusions:**

- CLAP ARA 2 (`ARACLAP.h`).
- Multi-track guide/dub alignment beyond the first working case.
- AU and VST2 (permanently excluded per [ADR 0031](0031-native-plugin-format-strategy.md)).
- Field-level CRDT merging of opaque ARA archives.

## Consequences

- Accepting this ADR resolves `#11022` (closed when this change merges) and transfers
  implementation tracking to `#590`, `#6576`, `#11343`, `#11344`, and `#11347`.
- No runtime or host code, dependencies, or legal notice files change in this commit; `#11344` gates
  any ARA runtime code behind byte-pinned Apache-2.0 notices and trademark attribution.
- Built-in Knead remains Sourdaw's monophonic pitch-editing surface while VST3 ARA 2 prerequisites
  advance.
- Standard insert-mode VST3 and CLAP hosting continues under
  [ADR 0031](0031-native-plugin-format-strategy.md); VST2 and AU remain permanently excluded.
- Until `#11347` lands, clip-integrated ARA workflows for Melodyne, SpectraLayers, Revoice Pro,
  VocAlign, Auto-Tune Graph Mode, and Synthesizer V are not yet available.
