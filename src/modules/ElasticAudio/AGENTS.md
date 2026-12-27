# ElasticAudio module — Agent Guidelines

Transient and warp marker orchestration: manages transient detection, warp marker editing/quantization, warp algorithm selection, and the elastic audio editor panel.

## Domain Ownership

Owns transient marker detection, warp marker editing/quantization, warp algorithm selection (`repitch`, `phase-vocoder`, `wsola` — the canonical ADR 0024 surface over the three executors), and elastic audio editor panel state. Does not own low-level DSP time-stretch rendering kernels (AudioEngine/WASM) or audio clip timeline arrangements (Arrangement).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`. Elastic marker project handlers live in Arrangement; other elastic audio/warping handlers live in `AudioEngine/handlers/finalFeature`. `quantizeTransients` is Arrangement's executable command (it cuts and moves clips); `useCases/quantizeTransients.ts` only dispatches it with the editor's snap grid and sensitivity.

## Key Subsystems

- **`stores/elasticAudio.ts`**: Open clip, detection lifecycle state, marker selection, and active editor tool. Last-used detection sensitivity belongs to the client-local Preferences store, not this session store.
- **`stores/audioWarp.ts`**: Per-clip warp settings (algorithm, pitch shift semitones/cents, warp enabled, transient sensitivity).
- **`presentations/views/`**: `ElasticEditorPanel.tsx` interactive transient visualizer and marker manipulation surface. Its marker edits (add, remove, lock, drag commit, stretch mode) go through Arrangement's warp use cases, which dispatch the undoable `setClipWarpState` action; a marker drag previews in view state and writes the document once on release, and a cancelled drag writes nothing.
- **`useCases/`**: Transient detection (`detectTransients.ts`, `detectTransientsForClip.ts`), the transient quantize dispatcher (`quantizeTransients.ts`), and warp configuration (`enableWarping.ts`, `setWarpAlgorithm.ts`, `setPitchShift.ts`).

## Invariants & Traps

- **Non-destructive transient metadata**: Transient markers and warp points are metadata projections on audio clips; original PCM audio in `audioBufferCache` is never mutated.
- **Locked marker protection**: Locked warp markers cannot be moved or auto-quantized by marker edits.
- **The onset detector is shared**: `#/utils/transientOnsetDetection` is the one detector the onset worker, marker detection and Arrangement's transient quantize all run, so a marker the editor shows and a cut the quantize makes come from the same analysis.
- **Sensitivity re-detection**: Changing sensitivity writes the canonical user preference and re-runs transient detection for the displayed audio clip after a 150 ms debounce. The open clip takes precedence over selection, and an open editor moves to the primary selected clip whenever that changes (`initElasticEditorSelectionFollow`), so an explicit open of another clip lasts until the next change and clearing the selection moves nothing. A pending gesture cannot mutate a changed clip, source, or project root; selecting a clip alone does not detect.
- **One notice per failed detection**: Arrangement's Detect handler is the only reporter of a detector failure, in words this module owns (`describeTransientDetectionFailure`); it refuses the command with the same sentence. A caller reads that reason back and adds no notice of its own. A source over the limit is not retryable, and a bounce is offered only when it would print the clip (clip not muted or covered by a comp, track fader above zero) into a file, tail included, under the limit at the rate and channel count it renders. An abandoned run is quiet.
- **Arrangement Owns Clip Warp Writes:** Arrangement owns clip warp writes, including Elastic marker commands and their undo/redo. `src/modules/ElasticAudio/useCases/elasticAudio/__tests__/warpWriterBoundary.spec.ts` guards against named imports and namespace/destructured access to Arrangement warp writers in ElasticAudio production code.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

- **Focused unit tests**: `pnpm guard --profile focused -- pnpm test:run <changed-spec>`
- PR CI checks module boundaries; inspect that result after cross-module changes.
