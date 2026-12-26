# Crumbs module — Agent Guidelines

Multi-mode creative sampler and granular instrument (Classic, Granular, Slicer, Looper, 16-pad Multi-sample), including transient slice detection, smart looping, and sample buffer transfer; does not own DAW track sequencing, MIDI recording, or global sample asset storage (Arrangement/SampleLibrary).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `events/index.ts`, `presentations/views/index.ts`.

## Key Subsystems

- **Repositories & Bridge** (`repositories/crumbsBridge/`): Worklet and engine node communication (`loadSample`, `setCrumbsMode`, `setCrumbsParam`, `crumbsNoteOn`, `crumbsNoteOff`, `crumbsAllSoundOff`, `detectOnsets`, `detectSmartLoopPoints`, `getWaveformPeaks`, `getCrumbsPosition`).
- **Sample Decoding** (`repositories/sampleTransfer/`): Audio file decoding via AudioContext (`decodeCrumbsSampleFile`).
- **Lifecycle & Persistence** (`useCases/crumbsLifecycle/`, `useCases/commitCrumbsDeviceState.ts`): Instance lifecycle and Automerge CRDT state synchronization.
- **Param Bridge** (`useCases/crumbsParamBridge/`): Throttled real-time parameter streaming during UI interaction, committed on gesture completion.

## Invariants & Traps

- Disk streaming mode is native-only (`crates/daw-dsp/src/crumbs/`). In browser / WebAudio WASM, audio renders exclusively from an in-memory sample pool populated by decoded PCM pushed over the worklet port (`add_sample`).
- Real-time parameter preview is throttled to prevent message flooding; persistence to project CRDT occurs on commit (`commitCrumbsDeviceState`).
- Slice markers and pad regions must stay clamped within the bounds of the active decoded sample buffer.
- The native instance's lifetime is the device's presence on the project, never a panel's mount: `syncCrumbsNativeInstances` creates and destroys it, because the mapper splices a Crumbs device onto its strip by the instance the engine holds. Restoring the saved sample on that appearance must not change the device's `playbackKey` — `load_sample` already selects the sample inside the instance, and a store write would commit a document chunk and dirty a just-opened project.
- Native instance attachment is evidence that the engine has a carrier. The lifecycle keeps the panel loading and refuses pad audition while native creation, mode restore, or the saved sample load is pending. A refused mode leaves the sampler unavailable and the saved project intact. A missing asset can be replaced on a correctly configured sampler. A duplicate confirms an existing native instance. Reapply the current mode and preserve its resident sample pool.
- A pad trigger sounds both carriers (`triggerPadOn` and its owned release callback). Exactly one is audible — a natively carried strip has its Web Audio twin gated out of the mix, and an uncarried one has no native chain entry for the device — and neither side is knowable from the use case.
- The engine-attachment mirror is read-only outside the module: its writes are use cases, never store mutators, because a foreign module mutates through this module's use cases.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

- `pnpm guard --profile focused -- pnpm test:run <changed-spec>`
- `pnpm guard --profile focused -- pnpm cargo:test --package daw-dsp crumbs`
- PR CI checks module boundaries; inspect that result after cross-module changes.
