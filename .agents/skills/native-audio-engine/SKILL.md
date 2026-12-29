---
name: native-audio-engine
description: >-
    Keep native Rust real-time audio safe and sample-accurate: the daw-engine
    render callback, the graph command ring, the offline renderer, and the
    hosted-plugin process path. ALWAYS apply when editing `crates/daw-engine`,
    the audio or host-bridge code in `crates/sourdaw-native`, or the processing
    side of `crates/daw-plugin-host` — even if it looks like a one-line change to
    a command arm, a render loop, or a test guard. Skip browser and worklet audio
    (web-audio-engine), built-in device DSP authoring (device-authoring), and
    plugin scanning or editor windows (plugin-hosting).
---

## Purpose

The native engine renders on an OS audio callback with a hard deadline. Every structure the callback touches is built on the control thread, crosses a lock-free ring, and leaves the same way. This skill covers what may run on that callback, how the graph changes under it, how its guards are written, and where its timing contract lives. The crate `AGENTS.md` files hold the full invariants; this is the working checklist.

## Core rules

### 1. The callback allocates, frees, locks, blocks and logs nothing

The RT path is `DeviceRenderer::render_with_timing` in `crates/daw-engine/src/audio_thread.rs`, which runs `AudioScheduler::update_graph` then `AudioScheduler::process_block`, and every `NativePlugin` method (`plugin_slot.rs`) they reach, including `HostedPluginSlot` and `CrumbsPluginSlot` in `crates/sourdaw-native/src/host/native_bridge.rs`. On it: no heap allocation or free, no `Mutex::lock`, no sleep or wait, no file, network or IPC call, no `eprintln!` or logging, no host seam from `events.rs` or `host/`, no serialization. Scratch is reserved at construction for the largest block the callback may be handed (`MAX_CALLBACK_FRAMES`).

**Why:** any of these can take longer than a device period, and a missed deadline is an audible dropout.

**Enforced by:** `assert_no_alloc` guards in `crates/daw-engine` (`src/scheduler/`, `src/audio_thread.rs`, `src/timeline.rs`, `src/capture.rs`, `src/retrospective.rs`) and `crates/sourdaw-native` (`CrumbsPluginSlot`); does not guard `HostedPluginSlot`, `crates/daw-plugin-host`, or locks, blocking, syscalls and logging.

### 2. Change the graph only through `GraphCommand` on the command ring

The control side is `EngineHandle` (`crates/daw-engine/src/lib.rs`). Its typed methods push one loose command each. A change that spans commands goes through `EngineHandle::send_graph_batch` (or `send_graph_batch_with_headroom`), which pushes a `GraphCommand::BeginBatch { commands }` fence before the body; `update_graph` defers a fenced batch until the whole body is visible and the retirement ring can take one retirement per command, then applies it between two blocks. A batch larger than the ring reallocates the channel control-side and hands the new ends over in `GraphCommand::SwapCommandChannel`. Admission runs before the first push, so `GraphBatchError::Refused` means nothing reached the engine.

**Why:** rtrb publishes per element; a multi-command change sent loose can render one block half-applied.

### 3. Build on the control thread, retire off the callback

Every owning payload — instance, delay line, clip buffer, note batch, tempo map — arrives built inside its command. Whatever the callback gives up leaves as `RetiredGraphObjects` over the retirement ring to the reclaimer thread ([ADR 0020](../../decisions/0020-deferred-deallocation-off-the-audio-thread.md)). A new `GraphCommand` variant must state its effect in `GraphCommand::effect_table_delta` and `GraphCommand::dirties_compensation`. Removed hosted runtimes go to `AppState::retired_engine_plugins` and leave only through `sweep_retired_engine_plugins`, once the scheduler has released its own `Arc`.

**Why:** a free is as unbounded as an allocation, and a plugin destructor runs third-party code.

**Enforced by:** exhaustive Rust `match` on `GraphCommand::effect_table_delta` and `GraphCommand::dirties_compensation` (unclassified variants fail to compile), plus `assert_no_alloc` dealloc interception in `crates/daw-engine`.

### 4. Fixed capacity: refuse and count, never grow

Callback tables are reserved once (`EFFECT_TABLE_CAPACITY` and `CRUMBS_CAPTURE_RESERVE` in `scheduler/effects/table.rs`, `MAX_TIMELINE_TRACKS` and `MAX_TIMELINE_BUSES` in `timeline.rs`). Past capacity the callback refuses, retires the payload, and counts it in `TimelineRtDiagnosticsSnapshot` or `ActiveMidiRtDiagnosticsSnapshot`. The control side admits first (`EngineHandle::ensure_effect_table_headroom`, batch admission) so the caller receives an `Err` the callback cannot return.

**Why:** a push past a reserve reallocates inside the deadline, and a silent drop plays a project the user did not make.

### 5. Never wait on a hosted plugin from the callback

`SharedHostedPlugin::with_process` claims the plugin by atomic compare-exchange and skips the block when the control path holds it, keeping undelivered MIDI for the next block. A hosted instance runs inline, once per block, in the chain that holds it; no command relays its audio across a process boundary. Only processing-state transitions run on the audio thread, through `ProcessingGate`; VST3 `setActive`, `setupProcessing`, `initialize` and `terminate` stay on the control path.

**Why:** the control path runs unbounded third-party code (`open_gui`, `set_state`), and a second cadence breaks the one clock.

### 6. Drive the engine audible, then guard it

Put allocation guards in a `#[cfg(debug_assertions)]` module: `disable_release` is on by default, so in release `assert_no_alloc(f)` is `f()`. The binary needs `#[global_allocator] static ALLOCATOR: AllocDisabler = AllocDisabler;` once; the daw-engine library tests get it from `apply_alloc_guards`, and a new file under `tests/` is its own binary and must install its own. Build instances, rings and buffers outside the closure; wrap only callback work (`renderer.render`, `update_graph`, `process_block`, a `NativePlugin` method). First drive a configured, audibly active state — transport playing, device on a chain, notes due, a parameter written mid-run — then assert non-silence, as `crates/daw-dsp/tests/device_process_rt.rs` does. Guarding `set_param` is not guarding `process`. Verify a new guard by inserting one `Vec::with_capacity(1)` inside the wrapped path and confirming `SIGABRT` with `memory allocation of N bytes failed`.

**Why:** most bodies early-return at their defaults, so a guard around an idle instance executes no DSP and passes.

### 7. Time is absolute frames, and an event lands on its sample

`AudioScheduler::playhead_frames` is the absolute frame of the next block's first sample and advances only while playing. Seconds become frames once, at the rate the stream opened at (`EngineHandle` converts against its own; `seconds_to_frames` in `sourdaw-native/src/commands/graph.rs`). A note sent with `EngineHandle::schedule_midi_notes` reaches the instrument on the sample that renders its frame; `send_midi_note` is live and lands at the next block head; a note behind the playhead is stored and counted late, never fired out of order. A device is handed events in non-decreasing time. Stop, locate, loop wrap and clear release every scheduled note the store has sounded.

**Why:** quantising to the block puts a note up to a buffer away from where it was written.

### 8. Offline renders through the same scheduler

`OfflineRenderer` (`offline.rs`) is the same `AudioScheduler` over the same command ring, drained then rendered in `OFFLINE_BLOCK_FRAMES` blocks, with no device or clock. Never add an offline branch or a second renderer: behaviour must not depend on block size or phase, because live callbacks run on the device's period. Size its ring to the whole batch, as `render_offline_ops` in `sourdaw-native/src/commands/graph.rs` does, so the graph is never rendered half-built. A hosted effect or instrument renders offline through an offline instance built for that render alone and registered before the batch, never through the live one; the render thread is its audio thread and leaves its processing state after the last block. A cancel is read before each block (`OfflineRenderControl`). A scheduled-note batch the engine refused is counted only on the render thread, so `render_offline_ops` reads `OfflineRenderer::midi_diagnostics` after the last block and refuses the print rather than print the dropped notes as rests.

**Why:** offline is the null-test oracle for live playback; one implementation means a difference is a transport defect.

The shared `fader_parity.json` cases are exercised by `crates/sourdaw-native/src/commands/graph/tests/fader_parity.rs` through the mapped live master gesture and scheduler PCM. The export parity spec exercises saved master levels through both render paths. A live gesture uses a 10 ms exponential time constant (covering about 63% of the remaining change in one time constant); export starts at the settled saved level and carries recorded automation separately.

### 9. Teardown order is field order

The stream stops and drains before DSP bodies and plugin runtimes drop. Field order is drop order in `AppState`, `NativeSingletons` and `OfflineRenderer`; reordering fields reorders teardown. A shell's quit path calls `shutdown::shutdown` and never reassembles its steps.

**Why:** a runtime dropped while the callback can still reach it is a use-after-free on the audio thread.

### 10. The engine knows no shell; the shell holds no behaviour

`daw-engine` names no shell or IPC type. `sourdaw-native` bodies take and return plain owned values and reach the host through the traits in `events.rs` and `host/`; `electron/` owns IPC and its wrapper only unwraps and calls a body (see `desktop-platform`). Telemetry leaves the callback as lock-free snapshots (`MeterReader`, `TransportPositionReader`, `GraphProgressReader`) read control-side and relayed. A payload change updates the hand-written mirror types in the owning module's `repositories/` in the same change.

**Why:** a shell type in a body ties the engine to one transport, and no binding generator catches a drifted mirror.

Pitch analysis consolidation must preserve carrier channel selection and contour
semantics: first-channel selection at the carrier, 2048-sample frames, 256-sample hops and the
existing terminal policy. Lengths at or below 2048 emit no points; a longer input emits
`(length - 2048) / 256` points and omits the final complete window. Run
`crates/sourdaw-native/tests/pitch_analysis_parity.rs` against both carriers.

**Enforced by:** `electron/__tests__/commands.spec.ts` (exposed commands and positional argument order); does not verify shell independence or DTO field parity.

### 11. Decode the complete pitch input before processing

Pitch analysis and commit must decode the complete interleaved WAV stream before processing. Validate every channel, including discarded channels, and refuse a sample read failure without emitting analysis completion or replacing the destination.

### 12. Verify focused, in debug through Nightly

Nightly runs the focused crate tests and formatting under the debug profile. Never add `--release`:
it compiles every allocation guard away. Read the `running N tests` line in the Nightly log; a filter
that matches nothing exits 0 (`test-design` rule 10). PR CI's Rust workspace gate runs
`scripts/health-gates-rust.sh`, which covers the workspace and excludes `sourdaw-native`; Nightly's
native crate jobs cover that crate.

**Why:** a green run that executed no guard proves nothing.

**Enforced by:** `scripts/health-gates-rust.sh` for the workspace and the `native-macos`, `native-linux` and `native-windows-crate` jobs in `.github/workflows/nightly.yml` (debug profile).

## References

- [crates/daw-engine/AGENTS.md](../../../crates/daw-engine/AGENTS.md) — RT invariants, note timing, plugin delay compensation.
- [crates/sourdaw-native/AGENTS.md](../../../crates/sourdaw-native/AGENTS.md) — shell independence, hosted-plugin RT rules, drop order.
- [crates/daw-plugin-host/AGENTS.md](../../../crates/daw-plugin-host/AGENTS.md) — thread-affine lifecycle calls, retirement queue.
- [crates/daw-dsp/AGENTS.md](../../../crates/daw-dsp/AGENTS.md) — how the RT guards are written and what they cannot see.
- [ADR 0020](../../decisions/0020-deferred-deallocation-off-the-audio-thread.md) — deferred deallocation off the audio thread.
