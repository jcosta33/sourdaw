# crates/daw-wasm-decoder — Agent Guidelines

WebAssembly-compiled audio decoder wrapping `daw-io` Symphonia codecs for browser environments (`public/wasm/daw-wasm-decoder`).

## Domain Ownership

- Owns in-browser decoding of compressed and uncompressed audio containers (`WAV`, `FLAC`, `MP3`, `OGG`, `AAC`, `AIFF`) into planar `f32` sample buffers.
- Compiles via `wasm-pack` (`pnpm wasm:decoder`).
- Does not own browser audio buffer caching (`AudioEngine/stores/audioBufferCache`) or native disk streaming.

## Invariants & Traps

- **Panic Hooks**: Uses `console_error_panic_hook` in WASM targets to surface readable diagnostic traces rather than opaque unreachable traps.
- **Memory Management**: Decoded output buffers passed across the WASM boundary to JavaScript must release heap memory cleanly to prevent browser tab leaks during heavy sample importing.
- **WASM Freshness**: Any change to `daw-wasm-decoder` or its `daw-io` dependency is selected by the required PR rebuild gate, which rebuilds it on Ubuntu and proves source freshness. The Hosted WASM artifacts workflow now builds this package too; its verified Ubuntu artifact is the canonical build. A local macOS rebuild alone cannot prove byte freshness. For local diagnosis, rebuild with `pnpm guard --profile broad -- pnpm wasm:decoder` and update the manifest. `pnpm wasm:verify` checks artifact/schema/toolchain integrity, not source freshness.

## Verification

```bash
pnpm guard --profile broad -- pnpm wasm:decoder
pnpm wasm:verify
```
