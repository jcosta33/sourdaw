# Fermenter module — Agent Guidelines

Flagship multi-engine synthesizer instrument (wavetable, virtual analog, FM, Karplus-Strong, granular, additive, and sample oscillators with multi-model filters, modulation matrix, unison, and macro morphing); does not own track sequencing or MIDI routing (Arrangement/MIDI).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`.

## Key Subsystems

- **Patch Model** (`models/FermenterPatch.ts`): Patch state spanning 7 oscillator engines, 6 filter models (SVF, Moog, Diode, Formant, MS-20, SEM), modulation matrix routings, envelopes, LFOs, and per-voice FX.
- **Param Bridge** (`useCases/fermenterParamBridge/`): Descriptor-to-DSP parameter name mapping (`mapFermenterParamToDspParam`) and audio engine patch push (`loadFermenterPatchWithAudio`).
- **Preset Morphing** (`useCases/presetMorph/`): Bilinear and linear interpolation (`lerpPatch`, `bilinearPatch`) for XY morph pads.
- **User Patches** (`useCases/user-patches/`, `repositories/user-patches/`): Local storage persistence for user-defined sound designs.

## Invariants & Traps

- `mapFermenterParamToDspParam` is the single source of truth for translating TypeScript parameter descriptors to Rust DSP engine wire names; never hardcode divergent names on the call site.
- Continuous patch controls commit through the `setFermenterPatch` Command handler and Arrangement-owned `applyDevicePatchState`; discrete selectors use the `setDeviceParameter` Command and history. Runtime-only automation uses the injected engine writer. Keep the dependency contract limited to ports the bridge consumes.
- Parameter automation ordinals must align exactly with the Rust `daw-dsp::fermenter` parameter map.
- Meter telemetry has a module-private read-only subscription surface separate from patch state; worklet frames must not write or notify the patch store.
- Real-time safety: wavetables, impulse responses, and PCM samples must be fully loaded before voice allocation.

## Verification

- XY regressions must exercise a normal gesture through both persisted axes and one undo unit.
  Asserting separate axis callbacks missed a whole-patch overwrite on main. Keep frame previews
  out of saved project state and history.

PR CI owns broader unit and crate suites. Locally run only the exact changed spec or filtered Rust test.

- `pnpm guard --profile focused -- pnpm test:run <changed-spec>`
- `pnpm guard --profile focused -- pnpm cargo:test --package daw-dsp fermenter`
- PR CI checks module boundaries; inspect that result after cross-module changes.
