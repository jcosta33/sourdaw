# crates/scoring — Agent Guidelines

Reference-grade chromatic tuner and pitch detection DSP engine compiling to WebAssembly (`public/wasm/scoring/scoring.wasm`).

## Domain Ownership

- Owns tuner preprocessing, candidate/fallback integration, cents offset calculation, concert-A
  calibration, stabilization and polyphonic scheduling.
- Reuses `daw_dsp::primitives::pitch` for YIN/MPM detection. The shared primitive owns difference
  producers, CMND, candidate policies, interpolation and detector scratch; `scoring::yin` and
  `scoring::mpm` retain compatibility exports. Mono analysis uses `YinDetector::detect_with_mpm` to
  share exactly one autocorrelation without exposing mutable scratch.
- WASM builds disable `daw-dsp`'s default `wasm-runtime` feature so shared primitives do not add
  device bindings or a second startup hook to Scoring. Native runtime APIs remain available.
- Compiles via `wasm-pack` (`pnpm wasm:scoring`) and generates worklet glue via `scripts/gen-scoring-worklet.ts`.
- Does not own tuner UI presentation (`src/modules/Tuner`) or WebAudio node graph lifecycle (`AudioEngine`).

## Invariants & Traps

- **Zero Allocation**: Real-time pitch analysis frame processing must execute with zero heap allocations on the audio thread (`assert_no_alloc` in tests).
- **Concert-A Calibration**: Frequency reference tuning (A4 = 415Hz to 466Hz, default 440Hz) must interpolate smoothly without triggering buffer resets.
- **WASM Freshness**: Rust source changes are rebuilt by the required PR freshness gate on Ubuntu, and the Hosted WASM artifacts workflow now includes this package. The verified Ubuntu-hosted artifact is canonical; a local macOS rebuild alone cannot prove byte freshness. For local diagnosis, run `pnpm guard --profile broad -- pnpm wasm:scoring`; `pnpm wasm:verify` checks artifact/schema/toolchain integrity only.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm cargo:test --package scoring <filter>
pnpm guard --profile broad -- pnpm wasm:scoring
pnpm wasm:verify
```
