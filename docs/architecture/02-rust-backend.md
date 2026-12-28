# Rust Backend Architecture

This document defines the **Rust-side architecture** for the DAW backend.

It explains:

- how the Rust backend maps to the overall system architecture
- which crates should exist
- what belongs in each crate
- how DDD modules map to Rust modules
- how the real-time boundary is enforced
- what belongs in `sourdaw-native` and what absolutely does not
- how commands, relays, plugin hosting, and I/O should be structured

This document is the source of truth for **Rust backend topology and runtime/backend responsibility boundaries**.

It complements:

- `DAW System Architecture` — system-level invariants and runtime model
- `TypeScript Module Architecture` — TypeScript bounded-context anatomy

---

## 1. Core principle

The backend exists to provide **native/runtime capabilities** without becoming the business core.

The most important rule is:

```text
the audio engine knows nothing about the desktop shell
and the shell knows nothing about DSP
```

`sourdaw-native` is a bridge.
The audio engine is a runtime executor.
The Rust backend should mirror the system architecture, not replace it.

---

## 2. Backend in one picture

```text
┌────────────────────────── TypeScript UI ──────────────────────────┐
│ views, hooks, actions, stores, projections                        │
└──────────────────────────────┬────────────────────────────────────┘
                               │ typed commands / streams / events
                               ▼
┌───────────────────── electron/ desktop shell ─────────────────────┐
│ IPC router, preload bridge, event path, window lifecycle          │
└──────────────────────────────┬────────────────────────────────────┘
                               │ Node addon calls
                               ▼
┌────────────────────── crates/sourdaw-native ──────────────────────┐
│ thin bridge                                                       │
│ - command bodies                                                  │
│ - singleton wiring and teardown order                             │
│ - payload translation                                             │
│ - host seams for events, streams, and plugin windows              │
└──────────────────────────────┬────────────────────────────────────┘
                               │ workspace path dependencies
```

The UI, shell, and bridge layers are conceptual; they show how the desktop reaches the backend, not
the Cargo dependency graph. The Cargo workspace graph is the table below, which lists all 12
workspace members and their path dependencies, read from the manifests.

| Crate                    | Depends on (workspace path dependencies)                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `daw-core`               | — (leaf)                                                                                                                    |
| `daw-collab`             | `daw-core`                                                                                                                  |
| `daw-engine`             | `daw-dsp`, `proof-chamber`, `scoring`                                                                                       |
| `daw-dsp`                | — (leaf)                                                                                                                    |
| `daw-io`                 | — (leaf)                                                                                                                    |
| `daw-wasm-decoder`       | `daw-io`                                                                                                                    |
| `daw-plugin-host`        | — (leaf)                                                                                                                    |
| `proof-chamber`          | — (leaf)                                                                                                                    |
| `scoring`                | `daw-dsp`                                                                                                                   |
| `sourdaw-harness-fx`     | `daw-plugin-host` (dev)                                                                                                     |
| `sourdaw-harness-tone`   | `daw-plugin-host` (dev)                                                                                                     |
| `sourdaw-native`         | `daw-core`, `daw-collab`, `daw-engine`, `daw-dsp`, `daw-plugin-host`, `daw-io`; `sourdaw-harness-fx` (dev)                  |

Leaves: `daw-core`, `daw-dsp`, `daw-io`, `daw-plugin-host`, `proof-chamber`. The three `(dev)` edges
exist only in `[dev-dependencies]`: the two harness crates are built as real plugin files for
tests, and `sourdaw-native` builds `sourdaw-harness-fx` for its offline-render tests.
`sourdaw-native` also repeats `daw-engine` and `daw-plugin-host` under dev-dependencies with
test-only features, but both are normal dependencies too.

---

## 3. What the backend is responsible for

The Rust backend is the natural home for capabilities that are weak, missing, or fundamentally unsuitable in the browser runtime.

Typical Rust-side responsibilities include:

- native plugin hosting
- MIDI I/O
- native file dialogs and filesystem workflows
- codec decoding/encoding beyond browser reliability
- microphone/dictation pipelines when native support is better
- long-running native tasks
- native device/platform integration
- the desktop bridge
- any real-time engine that is actually running in Rust

The backend is **not** automatically the home of:

- business rules
- project ownership semantics
- arbitrary feature logic
- UI orchestration
- mutable project truth as a shell-owned singleton

---

## 4. Crate topology

For a professional DAW backend, the sweet spot is usually **4–6 crates**.

Not one monolith.
Not 20 tiny crates.

> **Sourdaw today:** a 12-member workspace — the five core crates below plus the shell-facing
> `sourdaw-native` and other members that isolate the collaboration stack, WASM or dual-target
> device packages, the browser decoder, and test harnesses. None is a place for business rules or
> project truth to leak into. See §2's workspace table for the current dependency authority and
> `crates/sourdaw-native/AGENTS.md` for its boundary rules.

A practical default is:

```text
my-daw/
├── Cargo.toml                 # workspace root
├── crates/
│   ├── daw-core/
│   ├── daw-engine/
│   ├── daw-dsp/
│   ├── daw-plugin-host/
│   ├── daw-io/
│   └── sourdaw-native/        # command bodies + Node addon
└── electron/                  # desktop shell
```

## 4.1 Why this is the right size

Too few crates causes:

- giant compile units
- poor dependency hygiene
- shell concerns creeping into core logic
- harder subsystem ownership

Too many crates causes:

- maintenance overhead
- artificial fragmentation
- noisy dependency management
- architecture theater

The goal is to create crate boundaries only where dependency/runtime differences justify them.

---

## 5. Crate responsibilities

## 5.1 `daw-core`

This is the foundation crate.

It currently exposes two modules, `ids` and `tuning` (`crates/daw-core/src/lib.rs`):

- ID newtypes: `TrackId`, `ClipId`, `PluginId`, `PluginInstanceId`, and `BusId` — serde-transparent
  string newtypes.
- Tuning primitives: the A4 anchor and 12-TET constants, `TuningTable`, and the Scala scale
  types/parser in `tuning::scala`.

It does not hold project, transport, routing, or automation models. Project truth is the TypeScript
Automerge document; the native timeline and transport maps live in `daw-engine`.

It should contain **only data types and light supporting logic**.

### Good contents

The current module tree:

```text
src/
  lib.rs
  ids.rs
  tuning.rs
  tuning/scala.rs
```

### Bad contents

- shell/IPC APIs
- CPAL stream setup
- plugin scanning
- filesystem access
- command handlers
- RT callback logic

### Rule

`daw-core` should be lightweight, serializable, and widely depended on.

---

## 5.2 `daw-engine`

This crate owns the engine runtime.

It contains:

- engine handle API
- audio-thread callback
- schedule execution
- graph topology structures
- engine command protocol
- meter capture
- transport execution
- RT/non-RT boundary logic
- graph reconciliation / compiled schedule preparation

### Typical contents

```text
src/
  lib.rs
  audio_thread/        # RT callback and stream, control-side handle, liveness, capture
  scheduler.rs         # lock-free command ring, graph commands, schedule execution
  timeline/            # tracks, clips, buses, automation, routing and PDC
  transport_map.rs     # tempo/time-signature maps and loop region for the audio thread
  plugin_slot.rs       # NativePlugin seam for hosted plugins on the RT thread
  midi/                # note store, live controllers, MIDI clock, MPE
  midi_fx/             # arpeggiator, probability, MIDI effect chain
  offline.rs           # deterministic offline rendering over the same scheduler
  pdc.rs               # plugin delay compensation
  device/              # CPAL / WASAPI device seam
```

### Rule

This is where the hard RT boundary is enforced.

The engine crate must not depend on the desktop shell or its IPC.

---

## 5.3 `daw-dsp`

This crate contains the Rust-built device DSP engines and the pure DSP algorithms they build on.

Examples from the current module tree:

- Rust-built device engines: `fermenter/` (synth), `toaster/` (drum machine), `grand_boule/`
  (piano), `levain/` (sampler), `knead/` (real-time pitch manipulation), `grinder/`
  (amp/cabinet/neural capture), `crumbs/` (sample playback suite), and `bacteria/`
  (multi-effects).
- Dynamics, limiting, and mastering: `crust/` (true-peak limiter, bands, oversampling,
  saturator), `gluten/` (bus compressor), and `proof/` (mastering chain and metering, including
  `proof/true_peak.rs` and `proof/metering/`).
- Shared primitives and parameter laws: `primitives/` and `params/`.

### Rule

`daw-dsp` should be as pure and portable as possible.

It should not know about:

- the desktop shell
- commands
- UI
- file dialogs
- plugin windows
- business workflows

It may depend on math and DSP libraries, but not on shell/runtime integration layers.

---

## 5.4 `daw-plugin-host`

This crate owns native plugin hosting: scanning and metadata extraction, per-format integration,
instance lifecycle, the parameter access surface, editor window lifecycle support, and host/plugin
state bridging.

### Which formats it hosts

CLAP and VST® 3 are both hosted, behind the one `HostedRuntime` seam. VST2 and Audio Units are
permanently excluded. [ADR 0031](../../.agents/decisions/0031-native-plugin-format-strategy.md)
is the record, including the licensing basis for each and the obligations VST3 carries.

A format this crate does not load is still recognised, and the refusal names the format and the
reason — during a scan and again at activation, from one set of constants. Silently passing a file
over leaves a user with an empty plugin list and nothing to act on, and "unsupported" sends them
looking for a setting to turn on. A refusal for a format that will never arrive says so; one for a
format that is coming says that instead.

A refusal is only ever attached to a file the refusal is true of. Recognising an extension a scan
cannot legitimately meet does not add information — it manufactures a claim about whatever else
happens to carry that extension inside the roots the scan does walk.

A scan reports refusals separately from failures. A refused format is the expected outcome of a
healthy scan, and putting it on the channel that means "this scan went wrong" makes success
unreachable for any user who owns a plugin in a format Sourdaw does not load — which is most of
them — and trains them to ignore the failures that matter.

### What a scan may claim

Discovery reports what it read from the plugin and nothing else. A capability the scan did not query
— because the plugin does not implement the extension that answers it, or because the bounded worker
did not run — is published as a default _with the reason recorded beside it_. A default that reaches
a consumer without its reason is indistinguishable from a measurement, and the browse list, the
device factory manifest, and the persisted registry all read those fields.

Plugin entry points are loaded only inside the bounded scan worker
([ADR 0004](../../.agents/decisions/0004-plugin-hosting-security-policy.md)). Extending what
discovery asks a plugin does not extend where it asks: a new query goes to the instance the worker
already created, never to a new process and never to the application process. That worker runs in a
dedicated native helper executable the application ships and names through the launch-command
environment variable, never by re-entering the application runtime.

### Rule

Plugin hosting is a subsystem.
Do not smear it across `sourdaw-native`, `daw-engine`, and random helpers.

It deserves its own crate because:

- dependency tree is different
- platform behavior is different
- lifecycle complexity is high
- failure semantics are special

---

## 5.5 `daw-io`

This crate currently exposes only `audio_decode` (`crates/daw-io/src/lib.rs`): symphonia-backed
audio file decoding into `DecodedAudio` or interleaved PCM, plus its decode error type.

It does not own project file read/write, MIDI I/O, or dictation:

- `.sdaw` bundle persistence is in `daw-collab` (`crates/daw-collab/src/persistence.rs`).
- MIDI command bodies are in `sourdaw-native/src/commands/midi.rs`.
- Dictation/speech command bodies are under `sourdaw-native/src/commands/speech/`.

### Rule

This is not a “misc” crate.
It is specifically for native audio codec decoding that does not belong in the engine or bridge.
The other external I/O above lives with its current owner.

---

## 5.6 `sourdaw-native`

This is the shell-facing crate: the command bodies, plus the Node addon — behind the off-by-default
`napi-addon` feature — that the Electron main process loads.

It contains:

- command bodies, taking plain owned arguments and returning plain owned results
- app state and singleton wiring, whose field order is the teardown order
- host seams for events, streams, and plugin windows, implemented by the shell
- API error translation
- the addon registration that exposes the bodies to a shell

It should not contain:

- DSP
- domain ownership logic
- plugin-host internals
- engine internals
- large business workflows
- the name of any shell — no IPC transport type reaches this crate

`sourdaw-native` is where the backend meets a product shell, not where core backend logic should
live. The shell unwraps transport and calls a body; wire payload types are hand-maintained on both
sides, because no binding generator runs.

---

## 6. DDD modules vs Rust crates

A critical distinction:

- **TypeScript modules** are bounded contexts / ownership boundaries
- **Rust crates** are compilation and dependency boundaries

These are not the same thing.

### Correct mapping

The DAW’s DDD modules usually map to **Rust modules inside crates**, not one crate per domain.

Example:

```text
daw-engine/
  src/
    scheduler.rs
    timeline/
    transport_map.rs
```

not:

```text
bad-idea/
  daw-project/
  daw-transport/
  daw-routing/
  daw-automation/
  daw-midi/
```

### Why

If every bounded context becomes its own Rust crate, you usually get:

- too many crates
- too much ceremony
- dependency pain
- weak justification for the split

Use crates for **runtime/dependency boundaries**.
Use Rust modules and visibility for **domain boundaries**.

---

## 7. Visibility and public API discipline

Rust’s visibility system is how you enforce internal boundaries.

Use:

- `pub` for real public API
- `pub(crate)` for crate-internal sharing
- private modules/items by default

### Example

```rust
// daw-engine/src/lib.rs (abridged to a representative subset)
pub mod audio_thread;
pub mod scheduler;
pub mod timeline;
pub mod transport_map;
mod meter; // internal peak-hold state

pub struct EngineHandle {
    // ...
}

impl EngineHandle {
    pub fn new() -> Result<Self, EngineBootError> { /* ... */ }
    pub fn send_graph_batch(&mut self, ops: Vec<GraphCommand>) -> Result<(), GraphBatchError> { /* ... */ }
    pub fn set_effect_param(&mut self, id: usize, param: &str, value: f32) -> Result<(), CommandError> { /* ... */ }
    pub fn meter_snapshot(&mut self) -> MeterSnapshot { /* ... */ }
    pub fn transport_position_snapshot(&mut self) -> TransportPositionSnapshot { /* ... */ }
}
```

### Rule

Expose the smallest stable surface possible.

Other crates should interact with `daw-engine` through its stable integration API (for example
`EngineHandle` and the public scheduler and plugin traits), not through its private graph or
audio-thread internals.

---

## 8. The real-time boundary

This is the most important backend boundary.

## 8.1 RT vs non-RT in one picture

```text
NON-RT SIDE
- graph ownership
- schedule compilation
- command preparation
- plugin/editor management
- file I/O
- shell bridging
- background tasks

            │ lock-free commands / snapshots / atomics │

RT SIDE
- callback execution
- process DSP
- apply parameter changes
- consume compiled schedule
- produce telemetry
```

## 8.2 RT rules

Owned objects the callback gives up, including swapped command-ring consumers,
leave through the retirement path and are destroyed off the callback; see
[ADR 0020](../../.agents/decisions/0020-deferred-deallocation-off-the-audio-thread.md).

On the RT path, never:

- allocate unpredictably
- block
- lock mutexes
- perform filesystem/network I/O
- call into the shell or its IPC
- call UI code
- parse/serialize data
- open plugin windows
- scan plugins
- log excessively
- do dynamic graph traversal if a compiled representation is intended

## 8.3 What the RT side should consume

The RT side should consume:

- immutable compiled schedules
- lock-free command queues
- atomics/triple-buffer snapshots
- preallocated buffers
- prevalidated runtime-ready structures

It should not be asked to “figure out” project semantics in the callback.

---

## 9. Engine architecture

## 9.1 The engine owns runtime execution, not business meaning

The engine should know how to:

- play
- stop
- seek
- process
- apply parameter changes
- execute schedules
- update meters
- manage runtime graph objects

It should not define:

- what a track means
- what a bus means semantically
- project save semantics
- UI state semantics

## 9.2 The engine handle pattern

A good backend engine usually exposes a non-RT-facing handle such as:

```text
EngineHandle
  - new() -> Result<Self, EngineBootError>
  - send_graph_batch(Vec<GraphCommand>) -> Result<(), GraphBatchError>
  - set_effect_param(id, param, value) -> Result<(), CommandError>
  - meter_snapshot() -> MeterSnapshot
  - transport_position_snapshot() -> TransportPositionSnapshot
```

This handle:

- lives on the non-RT side
- owns command queues/shared state for RT communication
- is the stable integration API for the shell/bridge

## 9.3 Compiled schedule pattern

The recommended pattern is:

```text
project/runtime graph (non-RT)
  -> topological analysis / compilation
  -> flat compiled schedule
  -> RT thread consumes schedule
```

Why:

- avoids graph traversal on the RT path
- improves cache locality
- makes structural changes occur on the non-RT side
- cleanly separates topology changes from runtime execution

---

## 10. Commands, streams, and relays

## 10.1 Commands

Use commands for explicit request/response operations.

Examples:

- `play`
- `stop`
- `seek`
- `open_project`
- `save_project`
- `scan_plugins`
- `list_midi_ports`

### Command rules

Command bodies should:

- extract typed input
- access app state
- delegate to backend/core logic
- translate errors cleanly

They should not become the business layer.

## 10.2 Streams and relays

Use streams/relays for streamed feedback.

Examples:

- meter snapshots
- transport updates
- waveform generation progress
- token streaming
- plugin scan progress

### Relay role

A relay exists to:

- drain backend/runtime feedback
- reshape it into frontend-safe payloads
- push it outward over a shell-friendly mechanism

A relay is not the source of truth.

---

## 10.3 Offline pitch analysis

Pitch analysis currently has separate native-command and DSP export loops. A future
shared pure contour routine must preserve first-channel selection at the carrier,
2048-sample frames, 256-sample hops, and the existing terminal policy. Lengths at
or below 2048 emit no points. For greater lengths it emits `(length - 2048) / 256`
points, omitting the final complete window. Including that window is a separate
behavior change. The native parity test `crates/sourdaw-native/tests/pitch_analysis_parity.rs` pins boundary
counts, timestamps, voicing, and channel selection by calling the native command and
the Rust function behind the WASM export. Browser channel selection is covered at
the WASM call seam in `analyzePitchForClip.spec.ts`.

---

## 11. Plugin host integration

## 11.1 Project plugin state vs runtime plugin state

Project/plugin truth may store:

- plugin identity
- slot placement
- saved parameter values
- preset references
- automation targets

Runtime/plugin-host state may store:

- live instance
- native handle
- editor window
- host communication state
- processing buffers

These are different things and must stay different.

## 11.2 Editor windows are runtime/UI concerns

Opening a plugin editor is not a project-truth write by default.

The plugin host must support:

- instance lifecycle
- parameter access
- state save/restore
- editor lifecycle
- failure handling

without forcing the vendor GUI to be the only way to interact with the plugin.

## 11.3 Fast path vs slow path

Fast path:

- parameter updates
- RT-safe plugin processing

Slow path:

- scan/discovery
- instantiate/unload
- editor windows
- metadata reads
- failure recovery

Keep these separate.

---

## 12. Persistence and I/O

## 12.1 Persistence belongs in explicit I/O layers

Project save/load, import/export, codec work, and filesystem integration should live in dedicated I/O crates/modules.

Do not bury them inside:

- command bodies
- engine code
- UI bridge glue

Pitch analysis and commit decode the complete interleaved WAV stream before processing. Sample read errors in any channel refuse the operation. A read failure leaves an existing commit destination intact.

## 12.2 Caches are not truth

Waveform caches, plugin scan caches, previews, thumbnails, and similar artifacts are not authoritative truth.

They should be:

- regenerable
- separately invalidatable
- clearly distinguished from project data

---

## 13. App state in `sourdaw-native`

The bridge usually needs one application state object.

Good example:

```text
NativeSingletons
  - AppState
      - engine handle (starts lazily; owns the audio thread)
      - active plugin instances
      - engine-owned plugin instances
      - plugin registry
      - open plugin editor-window records and their teardown handshake
      - decoded timeline sample pool (and Levain sample banks)
      - retired engine-owned runtimes awaiting off-callback release
  - collaboration state
  - LAN link state
  - MIDI state
  - push state
  - dictation state
  - Crumbs state
  - provider gateway state
  - event sink
```

`AppState` is in `crates/sourdaw-native/src/state/app.rs`; `NativeSingletons` groups it with the
other native states in `crates/sourdaw-native/src/lib.rs`.

### Rule

App state should store handles/managers for native capabilities.
It should not become a giant business-domain state object duplicating the frontend’s project truth.
Project truth stays in the TypeScript/CRDT document; the decoded sample pool and registries are
runtime resources keyed from it, not a second project model.

---

## 14. Typed boundaries

Typed boundaries are strongly preferred.

The frontend/backend boundary should use:

- explicit DTOs
- serializable types
- generated bindings where possible
- stable error shapes

### Good backend boundary principles

- IDs are newtypes internally, clean scalar shapes externally
- enums are explicit
- errors are structured
- commands are typed
- channels stream explicit payloads

---

## 15. Error handling

Backend errors should be translated at the bridge boundary.

### Good error categories

- not found
- invalid input
- engine/runtime failure
- I/O failure
- plugin-host failure
- unsupported capability

### Rule

A fallible function returns a typed error enum, one per module boundary, never `Result<_, String>`.
The enum is hand-written with `Display` and `std::error::Error`, not derived with `thiserror`: a
derive crate is a new proc-macro dependency in crates that sit in wasm package closures, and it
changes nothing a caller can observe. Its `Display` is the message the frontend receives,
byte-identical to the text it replaced, and classification is a variant match or a method on the
enum, never a prefix match on text. A variant carries a data field only where its message
interpolates a value, and wraps a source error where the message prints one.

Do not leak raw internal error chains directly to the frontend as your API contract. `String`
survives only at the edges where an error leaves Rust: a napi command body or a wasm-bindgen
`JsError` converts the typed error with `to_string()` there, and nowhere else. Real-time paths never
build an owned error. The workspace lint table denies `clippy::all` for every crate, which enforces
`clippy::result_large_err` and `clippy::result_unit_err`: box a large error rather than suppress
either lint. See
[ADR 0059](../../.agents/decisions/0059-type-rust-errors-where-callers-distinguish-them.md).

---

## 16. Testing strategy

## 16.1 Test core logic outside the shell

The majority of correctness should be testable without booting a desktop shell.

Test directly in:

- `daw-core`
- `daw-dsp`
- `daw-engine`
- `daw-plugin-host`
- `daw-io`

## 16.2 Test RT-sensitive behavior explicitly

Where relevant, include tests/safeguards for:

- allocation discipline
- lock avoidance
- schedule swapping
- command queue correctness
- parameter update correctness
- graph compilation validity

## 16.3 Thin shell, thick core

The closer code is to the shell boundary, the less core correctness should depend on it.

Shell wrapper tests should mostly verify:

- wiring
- translation
- error mapping
- state access
  not DSP/business correctness.

---

## 17. Canonical backend layout

## 17.1 Workspace layout

```text
sourdaw/
├── Cargo.toml                  # workspace root
├── crates/
│   ├── daw-core/               # ID newtypes and tuning primitives (ids + tuning)
│   ├── daw-collab/             # Automerge document store, .sdaw bundle persistence, LAN discovery
│   ├── daw-engine/             # RT audio thread, lock-free scheduler, timeline graph, transport map, plugin slot
│   ├── daw-dsp/                # Rust-built device DSP engines and shared DSP primitives
│   ├── daw-io/                 # audio codec decode only
│   ├── daw-wasm-decoder/       # WASM wrapper over daw-io decoding for the browser
│   ├── daw-plugin-host/        # CLAP/VST3 discovery, hosting, parameter access, editor lifecycle
│   ├── proof-chamber/          # Dutch Oven reverb engine (dual-target)
│   ├── scoring/                # chromatic tuner (dual-target)
│   ├── sourdaw-harness-fx/     # deterministic CLAP/VST3 test effect (test fixture)
│   ├── sourdaw-harness-tone/   # self-sounding CLAP test plugin (test fixture)
│   └── sourdaw-native/         # shell-facing command bodies, state/singletons, Node addon
└── electron/                   # desktop shell (main, preload, IPC router)
```

Each crate's public surface is its `src/lib.rs`; the one-line responsibilities above are the
contract, not a file inventory.

---

## 18. What belongs where: quick lookup table

| Problem                                                                          | Put it in                                                                                                                                                    |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TrackId, ClipId, PluginId, PluginInstanceId, BusId, tuning primitives            | `daw-core`                                                                                                                                                   |
| Project truth / project state shape                                              | TypeScript `CrdtDocument` (Automerge); native DTOs cross command boundaries                                                                                  |
| Engine handle and RT command protocol                                            | `daw-engine`                                                                                                                                                 |
| Audio-thread callback                                                            | `daw-engine`                                                                                                                                                 |
| Rust-built device DSP                                                            | `daw-dsp`; `proof-chamber` and `scoring` for those devices                                                                                                   |
| Faust-compiled built-in effects and instruments                                  | `registerFaustDSP` in `PluginHost/useCases/faustEngine/` and `Synth/useCases/proSynthInstruments.ts`; descriptors in `Arrangement/models/PluginDescriptors/` |
| Pure filter/dynamics math and metering                                           | `daw-dsp`                                                                                                                                                    |
| Plugin scanning/instantiation/editor lifecycle                                   | `daw-plugin-host`                                                                                                                                            |
| Audio codec decode                                                               | `daw-io`                                                                                                                                                     |
| Browser audio decode wrapper                                                     | `daw-wasm-decoder`                                                                                                                                           |
| `.sdaw` bundle persistence                                                       | `daw-collab`                                                                                                                                                 |
| MIDI / dictation command bodies                                                  | `sourdaw-native/commands` (`midi.rs`, `speech/`)                                                                                                             |
| native command bodies                                                            | `sourdaw-native/commands`                                                                                                                                    |
| frontend-safe meter snapshot (transport-position payload)                        | `sourdaw-native/commands/engine_transport.rs`                                                                                                                |
| host-agnostic event push and response streams                                    | `sourdaw-native/events`                                                                                                                                      |
| app-wide native handles/managers                                                 | `sourdaw-native/state`                                                                                                                                       |

---

## 19. Anti-patterns

| Anti-pattern                                         | Why it is bad                             | Preferred replacement                   |
| ---------------------------------------------------- | ----------------------------------------- | --------------------------------------- |
| command body owns business workflow                  | shell becomes domain layer                | thin command, delegate inward           |
| engine depends on the shell                          | shell/runtime coupling                    | engine crate stays shell-free           |
| one crate per DDD module                             | over-fragmentation                        | DDD modules as Rust modules, not crates |
| RT callback allocates/locks/does I/O                 | violates RT boundary                      | precompute and use lock-free paths      |
| plugin host logic scattered through shell and engine | weak subsystem ownership                  | dedicated plugin-host crate             |
| app state duplicates project truth                   | backend becomes competing source of truth | store native handles/managers only      |
| raw internal errors leaked directly                  | unstable API contract                     | translate at bridge boundary            |
| relay becomes business logic owner                   | read path becomes write path              | relay only forwards/reshapes feedback   |
| `daw-io` becomes a generic junk drawer               | loss of architectural clarity             | keep it focused on native I/O concerns  |

---

## 20. Review checklist

Before accepting Rust backend architecture work, verify:

1. Is the crate split justified by runtime/dependency boundaries rather than aesthetics?
2. Is `sourdaw-native` staying thin?
3. Does the engine remain shell-free?
4. Are DDD modules represented as Rust modules rather than too many crates?
5. Is the RT boundary explicit and respected?
6. Are commands/channels/relays used for the right kinds of communication?
7. Are plugin hosting and I/O treated as proper subsystems?
8. Is app state holding native handles/managers rather than duplicating project truth?
9. Are typed boundaries and translated errors preserved?
10. Did the change reduce or increase shell leakage into the core?

---

## 21. Summary

The Rust backend should be shaped around a few core truths:

- crates exist for runtime/dependency boundaries, not for every domain concept
- DDD modules usually map to Rust modules, not separate crates
- `sourdaw-native` is a bridge, not the business core
- the engine is RT-sensitive and must stay isolated from shell concerns
- plugin hosting and native I/O are subsystems, not random helpers
- typed boundaries and narrow public APIs matter
- the shell should stay thin and the core should stay testable

The backend is successful when it gives the DAW strong native capabilities **without stealing ownership from the real architecture**.
