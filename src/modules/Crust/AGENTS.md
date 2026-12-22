# Crust module — Agent Guidelines

Mastering limiter, saturator, and multiband dynamic peak controller (brickwall limiting, multi-algorithm saturation, true-peak inter-sample detection, stereo/mid-side processing, and dither); does not own track mixing or master bus routing (MixerConsole/Arrangement).

## Public Contract Surface

Public surface: `events/index.ts`, `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`. The composition root registers `getCrustHandlers` with Command and `resetCrustForProject` with Project's lifecycle. Other parameter bridge, preset and metering use cases are internal.

## Key Subsystems

- **Patch Model** (`models/CrustPatch.ts`): Patch definitions covering limiter algorithms (`transparent`, `punchy`, `dynamic`, `allround`, `aggressive`, `bus`, `safe`, `wall`), saturation modes (`soft`, `hard`, `tape`, `tube`, `fold`), multiband crossovers, dither (`tpdf16`, `tpdf24`, `powr1..3`), and oversampling factors (`CRUST_OVERSAMPLE_FACTORS`: `[1, 2, 4, 8, 16, 32]`).
- **Parameter Bridge** (`useCases/crustParamBridge/`): Streams audio parameter updates to the AudioEngine node and synchronizes patch changes.
- **Meters & True Peak** (`stores/crustStore.ts`): High-frequency telemetry for gain reduction, RMS/peak, and true-peak clipping indicators.

## Invariants & Traps

- Factory presets commit through `setCrustFactoryPreset` as one history entry. Undo restores the exact sparse numeric footprint and prior preset/target metadata on the original device while preserving other device state fields such as disclosure, and committed runtime replay sends style before algorithm so an explicit algorithm wins. Disclosure, factory preset display name (`presetName`), and loudness target (`streamingPreset`) live in the existing version-1 device state chunk.
- Oversampling factor is strictly limited to `[1, 2, 4, 8, 16, 32]`; `asCrustOversampleFactor` narrows values without silent fallbacks. The Arrangement descriptor (`PluginDescriptors/CrustDescriptor.ts`) declares the same legal set, guarded by `CrustPatch.spec.ts`.
- Real-time gain reduction and true-peak telemetry update store state directly without triggering expensive component tree re-renders.
- Audio DSP in `crates/daw-dsp/src/crust/` executes with zero allocations and zero locks on the render thread.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

- `pnpm guard --profile focused -- pnpm test:run <changed-spec>`
- `pnpm guard --profile focused -- pnpm cargo:test --package daw-dsp crust`
- PR CI checks module boundaries; inspect that result after cross-module changes.
