# Proof module — Agent Guidelines

Mastering and spectral shaping suite (parametric EQ, dynamic EQ, multiband dynamics, harmonic exciter, stereo imager, true-peak limiter, and tonal balance/loudness metering); does not own track mixer channel strips or master fader hardware routing (MixerConsole/AudioEngine).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`.

## Key Subsystems

- **Patch Model** (`models/ProofPatch.ts`): Modular processing chain definitions (EQ, Dynamic EQ, Exciter, Imager, Limiter), module reordering, filter band specifications, and target curve presets.
- **Param Bridge** (`useCases/proofParamBridge/`): Fine-grained DSP parameter synchronization (`syncEqBands`, `syncDynBands`, `syncExciter`, `syncImager`, `syncFullPatch`) and offline rendering preparation (`prepareOfflineProof`).
- **Chain & Target Validation** (`services/`): Module chain ordering rules (`isValidProofChainOrder`), dynamic crossover frequency constraints (`isValidDynCrossoverFreqs`), and dither conversions (`ditherModeToInt`).
- **Loudness & Metering** (`stores/proofLoudnessHistory.ts`, `stores/proofStore.ts`): Short-term/integrated LUFS, true peak, and spectral balance history ring buffers.

## Invariants & Traps

- **A/B comparison is runtime-only.** `setProofAbCompare` sends the listening switch (`ab_bypass`) to the engine without writing project truth; never persist `ab_bypass`, as saving it could reopen the project with a dry chain. Committed patch edits use Arrangement `persistDevicePatch`. Limiter ceiling gestures use the `setDeviceParameter` action.

- Modular chain reordering must be verified by `isValidProofChainOrder` before pushing to the audio DSP node to prevent invalid processing graphs.
- Dynamic EQ crossover frequencies must maintain strictly ascending frequency values (`isValidDynCrossoverFreqs`).
- High-rate loudness and spectral metering write to dedicated history stores to avoid triggering full UI panel re-renders.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

- `pnpm guard --profile focused -- pnpm test:run <changed-spec>`
- `pnpm guard --profile focused -- pnpm cargo:test --package daw-dsp proof`
- PR CI checks module boundaries; inspect that result after cross-module changes.
