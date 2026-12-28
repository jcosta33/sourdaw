# Modern JS & Rust primitives

A reference for the current-edition language primitives worth reaching for in
sourdaw's hot, real-time, and interop-heavy code. The intent is simple: prefer
current-edition JS and Rust (edition 2021) primitives over verbose polyfills,
manual synchronization, or allocation-heavy idioms on hot and RT-audio paths. The
failure mode this guards against is defaulting to older, training-data-shaped
patterns — manual `Float32Array` doubling, hand-rolled cleanup, busy-wait
spin-loops, lifetime gymnastics — and silently leaving a slower, allocation-heavy,
or thermally wasteful implementation on the audio thread or interop boundary.

Use these to improve performance, memory safety, and ergonomics in audio DSP,
AudioWorklet/Worker code, WASM memory handling, native addon interop, and
memory-efficient DAW state.

Each primitive that needs a different TypeScript `lib` entry or a nightly Rust
toolchain is marked below. This checkout does not configure those changes:
`tsconfig.json` uses `"lib": ["ES2024", "DOM", "DOM.Iterable"]` and
`rust-toolchain.toml` pins stable Rust 1.99.1.

## Toolchain pins and lib configuration

This checkout pins **TypeScript 6.0.x** (`typescript` is
`npm:@typescript/typescript6`) with `tsconfig.json`
`"lib": ["ES2024", "DOM", "DOM.Iterable"]`, and **Rust 1.99.1** stable with
workspace crates on edition 2021. Primitives that need a newer TypeScript `lib`
entry or a nightly Rust toolchain are marked as such below; this checkout does
not configure those changes, so those primitives are not currently available
here. If the pinned configuration does not cover a primitive, treat it as out of
scope rather than introducing a build break; adding the named lib entry or
changing the toolchain pin is a separate, deliberate change.

Run a focused local test (`pnpm guard --profile focused -- pnpm test:run <path>`)
before relying on any swap — a standardized primitive on paper is still a build
break if the configured lib or toolchain does not cover it.

These are performance and ergonomics swaps, not behavior changes. A SIMD or
`const`-block rewrite can compile and still change numeric output, so verify
behavior with affected tests rather than assuming it. If behavior shifts on purpose,
that is a different kind of change.

---

## JavaScript / TypeScript primitives

### `Float16Array` — halve buffer memory

Use `Float16Array` for large sample libraries or wavetables to halve memory usage vs
`Float32Array`; it has native WebGPU support.

**Configuration caveat:** the configured `ES2024` lib does not declare
`Float16Array`. Using it requires adding `ES2025.Float16` to `tsconfig.json`
`"lib"` (the `lib.es2025.float16.d.ts` declarations) and verifying runtime
support. This checkout does not make that change.

_Why:_ doubling a `Float32Array` is the lazy default, and for read-mostly
sample/wavetable data the precision loss is inaudible while the memory saving is real
— large libraries are where DAW memory pressure actually bites.

**Caveat:** do not introduce `Float16Array` on write-heavy or precision-sensitive
accumulation buffers, where the reduced mantissa actually matters.

### `Atomics.pause` — back off in shared-memory spin-loops

Use `Atomics.pause` (standardized at TC39 Stage 4 on 19 May 2026) in
AudioWorklet/Worker spin-loops (e.g. ring buffers) to improve CPU efficiency and
reduce thermal throttling. Reach for it in shared-memory spin-locks to prevent
unnecessary CPU waste.

_Why:_ a bare busy-wait pins a core at 100% and throttles the whole machine; the
pause hint lets the CPU back off without giving up the low-latency hand-off a ring
buffer needs.

**Configuration caveat:** `Atomics.pause` is standardized, but the configured
`ES2024` lib still does not declare it. Using it requires adding
`ESNext.SharedMemory` to `tsconfig.json` `"lib"` (the
`lib.esnext.sharedmemory.d.ts` declarations) and verifying runtime support on the
targets you ship. This checkout does not make that change.

### Explicit Resource Management (`using`) — long-lived assets

`using` calls `[Symbol.dispose]()` on a value when its block scope ends. Use it
for long-lived assets whose owner implements that protocol. It requires the
`ESNext.Disposable` lib (`Disposable` / `Symbol.dispose`), which the configured
`ES2024` lib does not include; using it requires adding `ESNext.Disposable` to
`tsconfig.json` `"lib"` and verifying runtime support.

`AudioBuffer`, `Worker` and `WebAssembly.Memory` do not implement
`Symbol.dispose`: `AudioBuffer` and `WebAssembly.Memory` have no `Symbol.dispose`,
and `Worker` exposes `terminate()`. `using` cannot clean them up directly; wrap
the resource in an object that implements the protocol. With `ESNext.Disposable`
added to `tsconfig.json` `"lib"`, a wrapper such as `TerminatingWorker` makes the
protocol real:

```typescript
class TerminatingWorker implements Disposable {
    constructor(readonly worker: Worker) {}

    [Symbol.dispose](): void {
        this.worker.terminate();
    }
}

{
    using scopedWorker = new TerminatingWorker(
        new Worker(new URL('./processor.js', import.meta.url), { type: 'module' })
    );
    // the worker is terminated at the end of the block
}
```

_Why:_ hand-rolled `try/finally` cleanup is where leaks hide — `using` ties the
lifetime to the block scope so terminating a worker (or releasing any resource
whose owner implements `[Symbol.dispose]()`) can't be forgotten on an early return
or throw.

### Native decorators, `withResolvers`, and group-by helpers

- **Standardized decorators (TS 6.0):** usable for event metadata. Prefer native
  `@decorator` syntax over legacy experimental modes. (DI in this repo is `inject()`/`Container` — see `docs/01-dependency-injection.md` — not decorators.)
- **`Promise.withResolvers()`:** cleaner "one-shot" async events (e.g. waiting for a
  sample to load).
- **`Object.groupBy` / `Map.groupBy`:** the standard way to group tracks, plugins, or
  MIDI events.

_Why:_ each replaces a verbose, error-prone hand-roll (experimental-decorator config,
the deferred-promise dance, a manual reduce-into-a-map) with a stabilized one-liner
that the next reader recognizes immediately.

---

## Rust primitives

### Compile-time tables and math in DSP

- **`inline_const` (stable 1.79):** define lookup tables (LFOs, curves) exactly where
  they are used: `let table = const { generate_lookup() };`.
- **`const_mut_refs` (stable 1.83):** perform complex compile-time math (e.g. FFT
  bit-reversal indexing) using mutable logic inside `const` blocks.

_Why:_ moving table generation and index math to compile time keeps the audio thread
allocation-free — the work happens once at build, not per-callback.

**Caveat:** `const_mut_refs` is a compile-time-math escape hatch, not a default —
reach for it only for the genuine compile-time math case, not ordinary code.

### Portable SIMD and zero-overhead kernels

- **Portable SIMD (`std::simd`, nightly-only — `portable_simd` feature):** unified DSP code that auto-optimizes for AVX-512
  (PC) and NEON (Apple Silicon). This checkout pins stable Rust 1.99.1, so `std::simd`
  is not available here; using it would require changing `rust-toolchain.toml` to a
  nightly toolchain, a toolchain change this checkout does not make.
- **`naked_functions` (stable since 1.88; available on the pinned 1.99.1 stable
  toolchain):** for ultra-critical DSP kernels requiring zero-overhead assembly
  interop. No nightly gate is needed; the current stable syntax is
  `#[unsafe(naked)]` with a single `naked_asm!` body.

_Why:_ one `std::simd` body replaces two hand-written intrinsic paths and stays
correct on both target architectures sourdaw ships to; `naked_functions` is the
escape hatch for the rare kernel where even the prologue/epilogue is too much.

**Caveat:** `naked_functions` is the ultra-critical escape hatch, not a default. A
SIMD rewrite can compile and still change numeric output — verify with the test
suite.

### Async ergonomics for native addon interop

- **Async closures (`async || {}`):** simplified callbacks for UI-to-Engine events
  without lifetime "gymnastics."
- **Async functions in traits (AFIT):** native `async` definitions for plugin or
  module interfaces.

_Why:_ both remove the boxed-future / lifetime-workaround boilerplate that used to
clutter the interop boundary, so the callback or trait reads as plain async.

### Hold the no-alloc invariant on the audio thread

Use GATs, const generics, and `inline_const` in Rust to maintain "no-alloc" status on
the audio thread. No primitive here is licensed to break it.

_Why:_ an allocation on the audio callback path is a glitch waiting to happen; the
modern primitives are chosen precisely because they let you express the fast path
without allocating.

---

## Quick reference

| Reach for…                                                                  | Instead of…                                                                   | Configuration                                                        |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `Float16Array` — half the memory, native WebGPU                             | a `Float32Array` for a large read-mostly sample bank                          | Add `ES2025.Float16` to `tsconfig.json` `lib`                        |
| `Atomics.pause` hint inside the spin-loop                                   | a bare `while (!ready) {}` busy-wait in an AudioWorklet / ring buffer         | Add `ESNext.SharedMemory` to `tsconfig.json` `lib`                   |
| `using` with a `[Symbol.dispose]` wrapper so cleanup ties to block scope    | hand-rolled `try/finally` to terminate a `Worker` or release a resource       | Add `ESNext.Disposable` to `tsconfig.json` `lib` and wrap the object |
| native `@decorator` (TS 6.0) / `Promise.withResolvers()` / `Object.groupBy` | legacy experimental decorators / deferred-promise dance / manual group reduce | Pinned configuration                                                 |
| `inline_const` `const { generate_lookup() }` at compile time                | generating an LFO/curve table at runtime on the audio thread                  | Pinned 1.99.1 toolchain                                              |
| one `std::simd` body that targets both                                      | two hand-written AVX-512 + NEON intrinsic paths                               | Nightly Rust (`portable_simd`); not the pinned stable 1.99.1         |
| async closure `async \|\| {}` or AFIT trait method                          | a boxed-future / lifetime workaround for a UI-to-Engine callback              | Pinned 1.99.1 toolchain                                              |
| GATs / const generics / `inline_const` to stay no-alloc                     | any allocation on the audio callback path                                     | Pinned 1.99.1 toolchain                                              |

## What does not live here

- Project-wide stack conventions, the DDD module-boundary rules, and the full
  RT-safety policy live in `AGENTS.md` and the rest of `docs/`, not here. This doc
  names primitives; the architecture rules constrain where they go.
- Adopting a primitive that the pinned configuration does not cover. `Atomics.pause`
  is standardized at TC39 Stage 4 (May 2026), but the configured `ES2024` lib still
  does not declare it; like any primitive needing a newer lib entry or a nightly
  toolchain, it stays out of scope unless that configuration change is deliberately
  made and the runtime verified.
- Using a primitive as cover for a behavior change. These are
  performance/ergonomics swaps; if behavior shifts, that is a different kind of work.
