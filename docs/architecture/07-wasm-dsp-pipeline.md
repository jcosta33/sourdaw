# WASM DSP Pipeline

This document covers the two compiled DSP paths by which Sourdaw's built-in device DSP reaches the
browser: Rust DSP crates compiled to WebAssembly — the build, codegen, and loading path described
here — and built-in Faust DSP registered through `registerFaustDSP` and compiled in the browser with
`@grame/faustwasm`. Standard Web Audio-node built-in effects are a separate built-in path outside
this pipeline: `BUILTIN_DEVICE_NODE_FACTORIES` in
`src/modules/AudioEngine/repositories/deviceNodeFactory.ts` lists their factories (for example
`builtin-eq`, `builtin-filter`, `builtin-gain`, and `builtin-lufs-meter`). The live Faust
registration sites are
`src/modules/PluginHost/useCases/faustEngine/builtinDSP.ts` (which calls `registerSupersawUnison.ts`),
`src/modules/PluginHost/useCases/faustEngine/registerSupersawUnison.ts`, and
`src/modules/Synth/useCases/proSynthInstruments.ts`. The built-in Faust device descriptors
(`FAUST_EFFECT_DESCRIPTORS` and `FAUST_INSTRUMENT_DESCRIPTORS`) are in
`src/modules/Arrangement/models/PluginDescriptors/` and aggregate into `BUILTIN_PLUGINS`.

It complements:

- `Rust Backend Architecture` — crate topology and the native side
- `src/modules/AudioEngine/AGENTS.md` — the engine's operational rules
- `crates/daw-dsp/AGENTS.md` — DSP crate conventions

---

## 1. Build pipeline

```text
crates/daw-dsp, proof-chamber, scoring, daw-wasm-decoder
        │  pnpm wasm:all  (wasm-pack build --target web)
        ▼
public/wasm/<crate>/            wasm-bindgen JS glue + *_bg.wasm
        │  scripts/gen-*-worklet.ts
        ▼
src/modules/AudioEngine/wasm/   worklet-loadable glue (committed)
        │  initSync({ module }) with a precompiled module
        ▼
AudioWorklet processors         worklets/*Processor.ts, workers/*EngineWorker.ts
```

The `wasm:*` scripts (`package.json`) run `wasm-pack` per crate into `public/wasm/`, then a generator script rewrites the glue for the worklet environment:

- Prepends AudioWorklet-scope polyfills (`TextDecoder`/`TextEncoder` are absent in worklet scope; `FinalizationRegistry` is present in Chromium's worklet scope, so its block is only a guarded fallback).
- Replaces `new URL('*_bg.wasm', import.meta.url)` with a static path so Vite does not try to bundle the `.wasm` out of `src/`.

Never hand-edit files under `src/modules/AudioEngine/wasm/` — regenerate via the matching `wasm:*` script. `wasm:all` builds all four crates.

### Canonical artifact generation

The canonical WASM artifacts are the Ubuntu-hosted build. Binaryen `wasm-opt` output is
host-dependent (function and data ordering can differ), so a local macOS rebuild alone cannot prove
byte freshness and must not replace the canonical artifacts when it differs. The package build
remaps source roots and refuses declared public outputs containing personal paths. It refuses
ambient Cargo and Rust flag overrides so they cannot replace the remapping flags.

### Required rebuild-and-compare freshness gate

The required **WASM artifact freshness** validation job runs on Ubuntu and selects packages with
the same Git input-closure comparison and shared-generation-input, generator, declared-output and
shared-manifest triggers, and covers all four packages, including `daw-wasm-decoder`. It checks out
the exact pull request head, installs the pinned Rust and wasm-pack toolchain, rebuilds the selected
packages with their `wasm:*` scripts, regenerates the manifest and runs `wasm:verify`. It then fails
unless the working tree is unchanged, naming the stale artifact paths and packages. Its refusal
names an Ubuntu rebuild with the matching `wasm:*` script plus `pnpm wasm:manifest`; a local macOS
rebuild alone cannot prove byte freshness. The check is scope-selected (its `wasm` flag comes from
the shared generation-input path set plus the helper and pinned-toolchain installer) and is
required by the validation result only when that flag is true.

`pnpm wasm:verify` itself is an integrity check: it resolves schema pairing, artifact digest
integrity, toolchain pins, stray binaries and package metadata, and never reads crate source. A pure
crate-source edit that compiles to identical artifacts therefore keeps `wasm:verify` green and
leaves the manifest and declarations unchanged; the required rebuild gate still runs for that
changed closure and compares the rebuilt output.

## 2. Loading at runtime

Worklets cannot fetch asynchronously at construction time, so the main thread fetches and
asynchronously compiles each URL once through `fetchWasmModule`. Public WASM assets have stable
filenames, so the first request revalidates the HTTP cache (`cache: 'no-cache'`) to prevent fresh
generated glue from loading a stale binary; the in-memory promise still performs only one request
and compilation per runtime URL. Each acquisition holds a short-lived version lease: aborting the
request or failing host construction releases it, while a successful handoff to an
`AudioWorkletNode` or Worker commits one URL for each generated-glue bundle (`daw-dsp`,
`proof-chamber`, `scoring`) to the `AudioContext`.

wasm-bindgen initialization is a realm singleton, so attempting to mix bundle versions fails
explicitly and a version change requires a fresh context. Each admitted `AudioWorkletNode` supplies
the resulting structured-cloneable `WebAssembly.Module` in `processorOptions`; processors call
`initSync({ module: wasmModule })` without synchronous compilation on their real-time-adjacent
threads. Sourdaw targets current Chrome, where compiled modules cross these same-agent-cluster
boundaries. The shared handshake lives in `src/infra/audioWorklet/workletInitShared.ts`.

`daw-dsp` exports every release-admitted instance in its `wasm32` crate graph, including Grand
Boule. Grand Boule's live engine runs in a Worker behind a SharedArrayBuffer ring; its worklet pays
only the ring-consumer cost. Offline render runs the engine inline because an
`OfflineAudioContext` has no live deadline.

Release validation treats `scripts/wasm-artifacts.ts` as the package and path authority. It rejects
unexpected manifest packages, crate roots, artifact paths, and recursively discovered sidecars
across the complete `public/wasm` tree and every declared AudioEngine mirror. `manifest.json` is the
only public non-artifact control file. Every declared text artifact is scanned and every declared
`.wasm` export table is inspected before a release inventory can pass.

## 3. What runs where

| Crate                  | WASM | Native | Notes                                                                                                       |
| ---------------------- | ---- | ------ | ----------------------------------------------------------------------------------------------------------- |
| daw-dsp                | ✓    | ✓      | Grand Boule uses Worker/live and inline/offline hosts; Crumbs WASM uses an in-memory sample pool            |
| proof-chamber (reverb) | ✓    | ✓      | Dual-target `cdylib` + `rlib`; `daw-engine` links it natively and its WASM build is the "Dutch Oven" device |
| scoring (tuner)        | ✓    | ✓      | Dual-target `cdylib` + `rlib`; `daw-engine` links it natively and its WASM build is the tuner worklet       |
| daw-wasm-decoder       | ✓    | —      | main-thread decode for codecs `decodeAudioData` can't handle (ALAC, m4a, FLAC/OGG edge cases)               |

`daw-wasm-decoder` has no worklet generator — it is used on the main thread where async fetch is fine.

## 4. Traps

- **Worklet isolation.** Worklet code may not import app/helpers/desktop IPC (`worklets-no-*` depcruise rules cover `src/modules/<M>/worklets/**`; the dedicated `public/audio/worklets/` tree admits only portable `.js` and `.mjs` files and directories, and the release inventory checks static imports and rejects dynamic imports there).
- **`worker.format: 'iife'`** in `vite.config.ts` exists so worklet blob URLs can load bundles. Changing it breaks worklet loading in non-obvious ways.
- **Two Faust integration points** — AudioEngine and PluginHost both use `@grame/faustwasm` (`public/faust/`). Check both before touching Faust wiring.
- **Allocation.** The Rust side of this pipeline is held to an alloc-free audio path, test-proven via `assert_no_alloc` in daw-dsp. The WASM target is not an exemption.

## References

- `src/modules/AudioEngine/AGENTS.md` — operational rules and node wiring
- `crates/daw-dsp/AGENTS.md` — engine authoring rules
- `.agents/skills/web-audio-engine/SKILL.md` — RT safety and graph discipline
