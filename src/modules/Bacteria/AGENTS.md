# Bacteria module — Agent Guidelines

Multiband creative multi-effects framework (crossover filtering, multi-model distortion, dynamic filtering, granular synthesis, spectral processing, Lorenz chaotic modulation, LFOs, and XY morph pad); does not own audio track routing or playback scheduling (AudioEngine/Arrangement).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`. Factory preset selection and the parameter bridge are module-local. App composition registers the Bacteria handler map through the use-case barrel.

## Key Subsystems

- **Patch Model** (`models/BacteriaPatch.ts`): Up to 6 processing bands with crossover configurations (`lr4` or `linear-phase`), distortion engines (`soft-clip`, `hard-clip`, `foldback`, `wavefold`, `bitcrush`, `tube`, `breakdown`, `smudge`), granular windows (`hann`, `gaussian`), spectral blur/freeze, and Lorenz modulation (`sigma`, `rho`, `beta`, `speed`).
- **Parameter Bridge** (`useCases/bacteriaParamBridge/`): Bridges UI and project patch parameters to AudioEngine. `selectBacteriaFactoryPreset` captures one undoable patch, including its modulation table, before publishing it through Command. Preview and meter state remain in the session.
- **Preset Catalog** (`useCases/bacteriaPresets.ts`): Factory presets and patch templates.
- **Meters & Telemetry** (`stores/bacteriaStore.ts`): Real-time input, band, and output level meter subscriptions.

## Invariants & Traps

- `modAssignments` are structured routing rows. The whole table reaches the engine as one replacement through `updateDevicePatch` → the worklet's `set-mod-assignments`. Factory patches replay the committed table with the native scalar batch. Routing gestures and ordinary hydration use `pushBacteriaModAssignmentsToEngine`. Removal, undo, and reload clear and re-add the rows. `snapshots` remain non-engine UI/morph metadata (interpolated to scalars on XY pad moves), persisted in project truth alongside `modAssignments` via `deviceState`.
- Factory selection owns the active numeric leaves and modulation chunk it changes. Undo restores whether a leaf or chunk was present. The live replay resolves an absent prefixed value from its captured bare value or the canonical default. Preset names are session metadata captured for Undo and Redo.
- Both `modAssignments` and `snapshots` persist in project truth: `initBacteriaModAssignmentsPersistence` mirrors session-store edits for each field independently into the device's `deviceState` chunk (`BacteriaModAssignmentsState.ts`, `BacteriaSnapshotsState.ts`) through `commitBacteriaDeviceState`, preserving sibling `deviceState.data` keys (`exportMetadata`, the other field) and skipping the write when the store already matches what the document holds. `bacteriaSubscriber.ts` re-applies `modAssignments` through `setBacteriaModAssignmentsWithAudio` once a freshly built live worklet emits `audioDevice.loaded` — construction alone never reads the document. `BacteriaPanel`'s own mount/`deviceState`-change hydration (`hydrateBacteriaPatchFromProject`) projects both `modAssignments` and `snapshots` into the session patch too, so an edit made before the worklet loads — or one made in a session with no live worklet at all — still builds on the saved rows/corners instead of computing against an empty baseline and overwriting them. `captureBacteriaSnapshot` and `applyBacteriaMorphWithAudio` also hydrate on demand when `!isBacteriaPatchHydratedFromCurrentProject(deviceId)` — no hydration baseline yet (covering both an absent `bacteriaStore` entry and pre-mount meter or UI-level store entries), or project truth's `deviceState` changed or vanished since that baseline — so first-sight baseline protection holds and a change made while no panel is mounted is reconciled before capture or morph. A routing chunk the projection actually changes is also pushed to the live engine through `pushBacteriaModAssignmentsToEngine` (#4756), so a collaborator's write reaches a mounted panel's node too; a foreign change with no panel mounted still reaches nothing live, which issue #4764 owns. The Web Audio offline export posts `modAssignments` from `prepareOfflineBacteria`, mapped through `mapBacteriaModAssignments` and refused above the live node's own 64-row limit; `captureOfflineBacteria` detaches it from `deviceState` up front for callers that need the value before graph construction can yield.
- The table reaches the native engine too, at every route the Web Audio one does (#4685 slice 2). At build — live session start and native offline export alike — `projectDeviceForNativeBody` asks the composition root's `nativeModAssignments` sink hook (`resolveNativeBacteriaModAssignments`), which decodes `deviceState` and applies the same shared refusal rules as `prepareOfflineBacteria` (`resolveMappedBacteriaModAssignments` in `models/BacteriaModulationIds.ts` — one helper, so the two carriers cannot drift on which tables they refuse), and folds the rows into the device the native body receives. On every live edit, `updateDevicePatch` sends a natively carried device's `modAssignments` in the same batch as its parameter write, so the native engine never lags the Web Audio worklet by a render.
- Crossover slope is index-encoded (0=12 dB/oct, 1=24 dB/oct, 2=36 dB/oct, 3=48 dB/oct).
- DSP engine lives in `crates/daw-dsp/src/bacteria/` compiled to WASM; render path is strictly non-allocating.

## Verification

Locally run only the exact changed spec or filtered Rust test.

- `pnpm guard --profile focused -- pnpm test:run <changed-spec>`
- `pnpm guard --profile focused -- pnpm cargo:test --package daw-dsp bacteria`
- PR CI checks module boundaries; inspect that result after cross-module changes.
