---
name: web-audio-engine
description: >-
    Architect browser-side audio as a real-time-safe runtime executor over one
    AudioContext. ALWAYS apply when touching transport timing, clip scheduling,
    routing or buses, automation, worklet processors, metering taps, offline
    rendering, or any low-latency audio path — even if it looks like a small
    parameter tweak or a UI hook reading a meter. Skip non-audio UI, project-state
    and persistence design, AI intent parsing, and native and desktop-shell concerns.
---

## Purpose

The engine executes playback and processing — live timing, graph topology, worklet lifecycle — as a derived projection of project truth. It is never a second source of truth.

## Rules

### 1. One live `AudioContext`

Root sources, worklets, buses, automation targets, metering, and monitor output in a single `AudioContext`. Never open a second live context for mixer, transport, preview, or meters. `OfflineAudioContext` is for offline render, export, and analysis only.

**Why:** separate live contexts cannot share a clock or graph; they drift and double-allocate hardware buffers.

**Enforced by:** review only.

### 2. Custom real-time DSP runs in `AudioWorklet`

Never `ScriptProcessorNode`. Worklet code stays isolated from app modules, helpers, and the desktop bridge. The depcruise `worklets-*` rules cover `src/modules/<M>/worklets/**`. The dedicated `public/audio/worklets/` tree admits only portable `.js` and `.mjs` files and directories. The release inventory validates every file there, allowing only static relative imports of files in that tree and rejecting dynamic imports.

**Why:** `ScriptProcessorNode` runs on the main thread; worklets run on the audio render thread and must stay isolated.

**Enforced by:** dependency-cruiser `worklets-no-module-runtime-imports` and `worklets-no-app-helper-or-desktop-ipc` for `src/modules/<M>/worklets/**`; `audioWorkletReleaseInventoryContract` checks the public worklet tree. `ScriptProcessorNode` is review only.

### 3. Continuous control uses `AudioParam`

Where an `AudioParam` can drive the value, use it. Never simulate sample-accurate control with React state, UI timers, or polling loops.

**Why:** `AudioParam` is scheduled on the audio thread with sample accuracy; main-thread timers cannot be.

**Enforced by:** review only (probes 5 to 7: `review-stances/audio-timing-format-laws.md`).

### 4. Parameter changes are not topology changes

- **Fast path** — fader, pan, mute, bypass, automation values, meter reads, transport nudges: no graph rebuild, minimal alloc.
- **Slow path** — add/remove track, bus, or device, rewire routing, structure-changing clip replace: explicit orchestration, never on a hot gesture.

**Why:** routing a hot parameter gesture through a graph rebuild is the most common engine performance bug.

**Enforced by:** review only.

### 5. Reconcile, never recreate

Update the changed parameter, the changed routing edge, the affected nodes. Never "something changed → rebuild the engine".

**Why:** a blanket rebuild tears down live nodes mid-playback and drops expensive runtime state.

**Enforced by:** review only.

### 6. Offline export is a separate deterministic path

Rebuild the graph from project truth. Never piggyback on live playback state or UI timing.

Own and release offline graph and resampling resources at their operation boundaries. Use `AudioBuffer` for PCM allocation. Follow the [offline ownership contract](../../../docs/architecture/01-system.md#74-runtime-state-is-runtime-owned) for cancellation, settlement and adapter-specific rules.

**Why:** the live engine carries transient runtime state; reusing it makes exports non-deterministic.

**Enforced by:** review only.

### 7. RT-adjacent paths forbid the slow world

Never on an RT-adjacent path: unbounded allocation, locks, DOM/React updates, filesystem/network I/O, desktop bridge calls, JSON parse, noisy logging, create/destroy churn in hot loops. Schedule with look-ahead or equivalent. Never bind audio correctness to React render, mount order, rAF, or visibility.

**Why:** a missed audio deadline is an audible dropout; UI timing is best-effort and pausable.

**Enforced by:** review only.

Built-in worklets with terminal render-fault handling use one per-instance preallocated record with fixed text and code and the corrected quantum frame. Latch before posting once. The browser serializes that bounded record, and later quanta do not allocate fault data or flood messages. Effects use their existing dry fallback on the faulting quantum. Instruments silence partial output. Offline-only timing faults, such as a missed Faust render quantum, retain their explicit exceptions.

### 8. Engine executes; project truth decides

- **Engine owns:** live graph, schedule windows, playhead execution, meter accumulators.
- **Project truth owns:** tracks, clips, routing defs, saved params, tempo map, markers.

Latency-compensation values come from project, plugin, or routing truth; applying them to live playback is engine work.

UI displays summaries and requests changes via commands. It never owns playback phase, playhead progression, loop execution, or scheduling boundaries.

**Why:** conflating runtime handles with project meaning makes save/load and collaboration impossible.

**Enforced by:** dependency-cruiser `presentation-no-engine-runtime-imports` and `react-only-in-presentation`.

The playhead scheduler owns its timer worker and its generation. Restart advances the generation and retires queued messages and in-flight work, including when it reuses the worker. Stop and disposal send the stop command and terminate the worker. Awaited tick continuations check their generation before touching the live session, so a retired tick cannot release a successor's in-flight latch or schedule after an await. `src/modules/Transport/useCases/__tests__/playheadScheduler.spec.ts` exercises the scheduler through a worker double. `src/modules/Transport/workers/__tests__/schedulerWorker.spec.ts` exercises the timer entry point and its generation protocol.

### 9. Recording rings publish a cumulative, versioned position

A recording worklet must never publish a signed 32-bit cursor as the history contract. Publish an odd sequence before overwriting ring data, then the full nonnegative cumulative sample count, then an even sequence. A worker copies only an interval bracketed by the same stable sequence and cumulative count; it retries an in-progress or changed copy and abandons a lapped interval rather than writing substituted PCM.

Worker-owned recording storage stays in the recording worker's realm. A denied storage acquisition reports an error without declaring the take ready or finalized; successful stop waits for pending writes and the final drain.

Stopping has the same ownership fence: accept only the captured session's producer-stop acknowledgment, make one final worker drain against that count, and keep the original flush deadline armed through acknowledgment. A missing acknowledgment or flush cleans that exact captured session without touching a successor for the same track.

Recording artifacts need identity independent of wall-clock time: generate one cryptographically unique temp-file name at worker initialization.

**Why:** a pre-copy cursor check can admit mixed PCM, and a signed or low-word rollover can make a full ring turn look empty. Clearing the stop deadline on the producer acknowledgment allows a stalled final drain to retain the input session indefinitely.

**Enforced by:** `src/modules/AudioEngine/worklets/__tests__/recordingProcessor.spec.ts` (signed and unsigned boundary publication); the worker copy, stop fence, and artifact identity are review only (probes 11 to 13: `review-stances/input-monitoring-ownership.md`).

### 10. wasm-bindgen DSP uses a pointer and frame-count ABI

For wasm-bindgen DSP, slice arguments allocate and copy in generated glue even when the TypeScript call site creates no arrays. Expose fixed input pointers and a numeric frame-count process ABI, validate every channel span before touching linear memory, cache typed views by memory-buffer identity, and refresh them both before input copy and after processing can grow memory. Rust write-pointer exports must take exclusive access and derive `*mut T` from `as_mut_ptr`; native parity code must never cast an `as_ptr`-derived `*const T` to mutable. Prove shipped steady state by wrapping the allocator export of the actual committed WASM module; a mock cannot observe generated marshalling.

**Why:** generated glue allocates on the audio thread (rule 7) where the call site looks allocation-free, and a stale typed view reads detached memory after growth.

**Enforced by:** review only.

### 11. Derived PCM needs an owner-scoped identity

When publishing derived PCM to shared storage, bind its identity to the project owner, full source
references, and effective edit inputs. Equivalent replay must derive the same identity. A different
owner or edit must not overwrite an earlier render needed by Undo or a saved project. See the
[bounce identity probe](../review-stances/asset-cache-publication.md) for executable evidence.

**Why:** cache and durable storage outlive individual project and history transitions.

**Enforced by:** review only.

## Out of scope

Native plugin host isolation beyond the shared RT rules — see `plugin-hosting`.

## References

- [docs/architecture/03-typescript-module.md](../../../docs/architecture/03-typescript-module.md) — where `engine/` sits in a module.
- [docs/architecture/01-system.md](../../../docs/architecture/01-system.md) — channels and engine/executor model.
- [src/modules/AudioEngine/AGENTS.md](../../../src/modules/AudioEngine/AGENTS.md) — WASM pipeline and worklet wiring.
- `.dependency-cruiser.cjs` — `worklets-*`, `presentation-no-engine-runtime-imports`, `react-only-in-presentation`.
- Review probes for recording rings, stop fence, and artifact identity: `../review-stances/input-monitoring-ownership.md` (probes 11 to 13).
