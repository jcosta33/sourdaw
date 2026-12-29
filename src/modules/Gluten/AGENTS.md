# Gluten module — Agent Guidelines

Multi-topology compressor audio effect (VCA, Opto, FET, Diode models with Thrust frequency weighting, auto-makeup, auto-release, sidechain HPF, and saturation); does not own track strip mixer routing or gain automation (MixerConsole/Arrangement).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `events/index.ts`, and `presentations/views/index.ts`. The composition root registers `resetGlutenForProject` with Project's lifecycle and `getGlutenHandlers` with Command. The param bridge and preset picker stay local to Gluten.

## Key Subsystems

- **Patch Model** (`models/GlutenPatch.ts`): Compressor patch definitions, topology models (`vca`, `opto`, `fet`, `diode`), styles (`glue`, `punch`, `smooth`, `pump`), and oversampling enforcement (`clampOversampling`).
- **Topology Gating** (`models/GlutenTopologyGating.ts`): UI and DSP parameter availability rules per active topology (e.g., Diode recovery hints, fixed FET ratio steps).
- **Param Bridge** (`useCases/glutenParamBridge/`): Streams audio parameter updates to AudioEngine and hydrates patch states from project data.
- **Meters & Telemetry** (`stores/glutenStore.ts`): Decoupled gain reduction history and peak meters (`glutenMeterStore`).

## Invariants & Traps

- Factory presets commit through `setGlutenFactoryPreset` as one history entry. Undo restores the prior numeric footprint and preset metadata on the original device while preserving other device state fields such as disclosure. Factory preset display name (`presetName`) lives in the version-1 device state chunk; legacy chunks without it display `Init` rather than guessing from values (Bus Glue shares Init's values).
- Oversampling factor is strictly limited to 1×, 2×, or 4× (`clampOversampling` floors 3 to 2); the engine and Arrangement descriptor (`GlutenDescriptor.ts`) mirror this law and are validated by `DeviceLegalParameterValues.json`.
- Gain reduction telemetry uses a decoupled store to avoid triggering React component re-renders during high-rate audio metering updates.
- Audio DSP in `crates/daw-dsp/src/gluten/` executes with zero allocations and zero locks on the real-time render thread.

## Verification

- Nightly checks module boundaries; inspect that result after cross-module changes.
