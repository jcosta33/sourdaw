# crates/sourdaw-native — Agent Guidelines

The native audio, DSP and plugin-hosting bodies, plus the Node addon that exposes them
(`crate-type = ["cdylib", "rlib"]`). Desktop shells link this crate; they never re-implement it.

The phase instruction applies only to a validated audio-only clip replacement in the same graph
fence as the map. Prove the prior loop, material owner and callback fence before pushing. A
structural exclusion keeps ordinary frame behavior; stale authority refuses and uncertain admission
requires reconciliation. Test deliberate locates and moved loops beside same-beat shortening.

## Shell independence

- Nothing here may name a shell: no Tauri or Electron types, no IPC transport type. A body that
  needs the host reaches it through a trait in `events.rs` or `host/`, and the shell supplies the
  implementation.
- Bodies take plain owned arguments and return plain owned results; byte payloads are `&[u8]` /
  `Vec<u8>`. Host seams take **owned** payloads because an implementation may hand the value to
  another thread and outlive the caller's frame. How any of it crosses a wire is the shell's
  decision.
- A shell adds a command by adding a body here and a wrapper there. The wrapper unwraps transport
  and calls the body; it never holds behaviour, and no command may exist in one shell only.
- A shell's quit path calls `shutdown::shutdown` and never reassembles the cascade. Its steps and
  their order are a contract: a shell that inlines them can silently drop one. Offline renders are
  cancelled and waited for first, because every later step tears down what a render may still be
  touching, and the sweep must follow the editor close because closing an editor is what retires
  a runtime.
- A threadsafe function registered for the life of the process must be weak. A referenced one pins
  the Node event loop, so a shell can never drain it and quit, and anything held by a thread that
  does not stop has no other release path.
- The `napi-addon` feature is off by default so a shell that links this crate as an rlib does not
  pull the Node addon registration in with it. Its one gate outside `src/addon/` is the module
  declaration in `src/lib.rs`; nothing else may be gated on it.

## Real-time invariants (hard)

- The audio path is the render callback in `crates/daw-engine/src/audio_thread/`, whichever
  platform stream the device seam (`crate::device`) drives it from: **no heap allocation, no locks,
  no IPC**, scratch buffers preallocated (`host/native_bridge.rs`).
- No host seam may be called from the audio callback. Every one allocates, serializes, or reaches
  another thread.
- Field order is drop order in `AppState` and `NativeSingletons`, and it is load bearing: the
  engine's audio stream must be released before the plugin runtimes it reads. Reordering either field
  list reorders teardown.
- Never final-drop a hosted plugin on the audio thread — removed plugin runtimes go to
  `retired_engine_plugins` (`state.rs`).
- If non-RT control owns a plugin wrapper's mutex, the RT path bypasses it rather than waiting
  (`host/native_bridge.rs`).
- A call carried to the shell's UI thread never holds the audio access seam across the hop. The
  worker holds the instance's control gate while it waits, and the call claims the seam only once
  it has landed (`ControlVisit::on_ui_thread`), for the plugin call itself: every block the seam is
  held is a block the audio thread skips, and the wait for the shell's thread is bounded by the
  shell, not by the plugin. The shell's thread does not wait for the seam on a worker's behalf: a landed call makes one
  non-blocking try and, when the audio thread holds the seam (a plugin block that hangs holds it
  indefinitely), hands the call back unrun. The worker, still holding the gate, backs off and
  hops again until its own control timeout, then refuses with `TimedOut`. A visit that is itself
  on the UI thread (an OS window close, the quit cascade) retries the try with short sleeps for at
  most `UI_THREAD_SEAM_WAIT` (50 ms, above one block's plugin processing time), then refuses. A caller
  serving every instance on a timer (the editor drains) bounds the initial dequeue by
  `EDITOR_DRAIN_HOP_DEADLINE` (50 ms). Re-hops clip that deadline to the remaining
  `ASK_CONTROL_TIMEOUT` for asks or `DRAIN_CONTROL_TIMEOUT` for resizes (both 50 ms).
  It retries an unreached instance at doubling intervals with one log line per run of failures
  (`EditorDrainRetry`), because every attempt spends the tick that carries every plugin's parameter
  events.
- A hosted plugin processes only the audio the engine renders, on the engine's own callback, and no
  command relays audio across the process boundary for it. There is one clock: never reintroduce a
  path that feeds a plugin from the app at a cadence the callback does not set.
- Recorded input is the engine's own capture tap, never render scratch. A slot that records
  registers as a capture consumer and takes its audio in `process_capture_input`
  (`host/native_bridge.rs`); the buffers every other `NativePlugin` method is handed are output,
  and feeding them to a recorder splices a device buffer of silence into every take. An unserved
  block is still recorded, because a dropout is a hole in the take's time, not a cut in it.
- A slot that records is built at the engine handle's own sample rate. The tap, the render pass and
  the take's stamped rate are all the device's, and any other number desynchronises all three. An
  instance created before the engine runs is therefore dormant rather than refused: it holds the
  panel's writes command-side and registers on the engine's first graph batch, at that engine's
  rate.
- A dormant instance a transient hold kept from a batch's attach (its lifecycle lease, a dormant
  call's clone of its runtime, the unload-all writer on the plugin-runtime gate) is attached once
  that hold is released, never left for an unrelated later batch: the refusal owes a re-attach
  against the hold (`host/dormant_attach_wake.rs`), and the release wakes a worker that runs the
  batch's own attach pass under the graph registry guard and emits `plugins-attached` for what it
  took (`commands/dormant_reattach.rs`). Every engine-lock holder may push onto the command ring,
  so the attach reserves room for a bounded chunk under one engine-lock hold (the only hold that may
  wait, boundedly, on the callback draining) and makes every push of that chunk under a second hold
  that re-checks the room and waits on nothing; room spent in between, a full ring and a stalled
  reservation leave the chunk dormant and owe a re-attach (`commands/plugins.rs`). Every dormant clone carries the release it owes
  (`RuntimeClone`, `DormantRuntimeRelease`); a call's refusal is owed to the refused runtime alone,
  and the attach's own lease and the holds a pass causes wake nothing, so a refused instance is
  retried only when its own hold changes. The quit cascade closes the re-attach before it closes
  the editors, and the worker never performs the final drop of the singletons it upgraded.
- The native chain renders hosted plugins and the timeline graph built through the graph-command
  surface (`commands/graph.rs` — tracks, clips, buses, sends, device chains), started lazily by the
  first `apply_graph_commands`. Web Audio remains the live product path until the D3.c cutover;
  nothing else may make the native chain sound.
- A device naming a hosted plugin instance the engine already owns is spliced into the strip chain
  under that instance's own engine plugin id: the chain borrows the plugin, it does not register a
  second one. The instance's lifetime stays with the load that created it, so such a device is
  _released_ from its chain, never retired — retiring it would free a plugin a panel, an editor and
  a parameter path are all still holding. Its parameters are the plugin's own and travel on the
  plugin's control path; the graph carries only its bypass and its place in the chain.
- One plugin instance is processed once per block, by the chain that holds it, whether or not the
  monitor is shadowed: the shadow decides what the device is handed, never what a strip renders. A
  hosted instance no chain holds runs nowhere — it is registered homed detached, so releasing it
  from a chain returns it there rather than onto the master mix.
- No instance can be bound where no engine holds one: a batch mapped before its own attach ran maps
  with an empty lookup and falls back on the degradation law.
- An offline render never borrows a live instance. For every engine-attached hosted effect or
  instrument on a sounding strip it builds an independent offline instance
  (`commands/offline_plugins.rs`): the live instance's state captured once at render start,
  construction on the UI thread from the file its load vetted, activation at the export rate in
  offline mode, and release on the UI thread on every path out. The live instance is touched only by
  that state read. An instrument is fed by the `schedule-midi` batch through the note store its
  offline slot owns, exactly as a built-in instrument is. That store is sized control-side from the
  events the batch sends the device, since a render holds the whole arrangement where live playback
  streams it; a device sent more than `OFFLINE_NOTE_EVENT_CEILING` events is refused by name. An
  instance the engine does not hold, an unreadable state, a failed construction, a block the
  offline instance was not served or failed to process, and a scheduled-note batch the engine
  refused on the render thread (a block's event buffer) each refuse the render, by device and plugin name where a plugin is
  involved; nothing prints dry and no note prints as a rest.
  `map_graph_batch` admits and refuses exactly that set, through the same mapping.

## Constraints

- Plugin hosting covers CLAP and VST®3. A format the host does not implement is recognised and
  refused by name, with the reason
  ([ADR 0031](../../.agents/decisions/0031-native-plugin-format-strategy.md)); it is never advertised
  and never loadable. VST is a registered trademark of Steinberg Media Technologies GmbH.
  Ableton Link is an unsupported capability surface; no native Link library is linked.
  MTS-ESP host support is absent; add no registration or publication until its ownership and
  distribution contracts are settled.
- Plugin scanning is policy-gated (`host/plugin_scan_policy.rs`): absolute paths only, symlinks
  rejected. A folder beyond the platform defaults needs a grant from a native folder pick made in
  the main process (`host/plugin_folder_grants.rs`); the grant command is never renderer-callable,
  every policy re-validates the stored grants from disk, and `PluginScanPolicy::production` is the
  only production constructor that widens past the defaults. Every read that touches a plugin's
  own code — its descriptor, its parameter contract, its capability extensions — runs only in the
  bounded `plugin_scan_worker` child-process mode; the application process may enumerate
  authorized candidates but must never load their entry points during discovery. A new question
  for a plugin goes to the instance that worker already has, never to another process.
- A scanned capability the worker did not query is published as a default carrying
  `capability_metadata_reason`. Never drop that reason while keeping the value: a default without it
  reads downstream as a measurement.
- Wire payload types are hand-maintained on both sides — no binding generator runs. A body's
  signature change must update the hand-written mirror types in the owning frontend module's
  `repositories/` bridge in the same change.
- Command naming is snake_case; multi-command domains use a prefix (`collab_*`, `crumbs_*`,
  `link_*`).
