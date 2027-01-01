//! One hosted CLAP instance: construction, lifetime, latency, tail and main-thread service.

mod extensions;
mod latency;
mod loading;

#[cfg(feature = "engine-owned-command-fixture")]
use super::fixture::EngineOwnedCommandFixture;
use super::layout::AudioBusLayout;
use crate::clap_host::HostCallbackState;
use crate::clap_midi_events::ClapInputMidiEvent;
use crate::clap_midi_events::ClapNotePort;
use crate::clap_module::ClapModule;
#[cfg(unix)]
use crate::editor_run_loop::EditorRunLoopRegistration;
use crate::held_host_writes::HeldHostWrites;
use crate::parameter_events::PluginParameterEventQueue;
use crate::traits::EditorWindowResizer;
use crate::traits::ProcessingGate;
use crate::traits::SharedEditorWindow;
use clap_sys::events::clap_event_param_value;
use clap_sys::events::clap_event_transport;
use clap_sys::ext::gui::clap_plugin_gui;
use clap_sys::ext::latency::clap_plugin_latency;
use clap_sys::ext::params::clap_plugin_params;
use clap_sys::ext::state::clap_plugin_state;
use clap_sys::ext::tail::clap_plugin_tail;
use clap_sys::host::clap_host;
use clap_sys::plugin::clap_plugin;
use std::sync::Arc;

pub(super) use extensions::{
    activate_plugin, descriptor_declares_instrument, destroy_abandoned_instance, read_latency_ext,
    read_tail_ext,
};

/// How many deactivate/reactivate/re-query passes one `poll_latency_change` will
/// make before giving up on settling. Each extra pass exists to catch a
/// `request_restart()` that landed during the previous one; the cap keeps a
/// plugin that re-flags from inside every `activate()` from spinning forever.
pub(super) const MAX_LATENCY_REQUERY_PASSES: u32 = 4;

/// Holds a loaded CLAP plugin instance and its associated resources.
///
/// **Field order is drop order and it is load bearing.** `Drop::drop` tears
/// down the editor, stops processing, deactivates, and calls `plugin.destroy()`
/// before any field drops. Fields then drop top-to-bottom, ending with
/// `_module` last — so the shared DSO (`clap_entry.deinit()` + `Library`
/// unload) can only release after `plugin.destroy()`, `_host`, and `host_state`
/// have all finished tearing down.
pub struct ClapWrapper {
    /// Pointer to the clap_plugin struct.
    pub(super) plugin: *const clap_plugin,
    /// Host descriptor — the plugin holds a pointer to it, so it must outlive
    /// the plugin. Never read after construction; held for its lifetime.
    pub(super) _host: Box<clap_host>,
    /// Whether the plugin has been activated.
    pub(super) activated: bool,
    /// Plugin name for logging.
    pub(super) name: String,
    /// The initialized instance's own CLAP class ID.
    pub(super) descriptor_id: Option<String>,
    /// Sample rate the plugin was activated with.
    pub(super) sample_rate: f64,
    /// Cached pointer to the plugin's params extension (may be null).
    pub(super) params_ext: *const clap_plugin_params,
    /// Cached pointer to the plugin's state extension (may be null).
    pub(super) state_ext: *const clap_plugin_state,
    /// Cached pointer to the plugin's GUI extension (may be null).
    pub(super) gui_ext: *const clap_plugin_gui,
    /// Cached pointer to the plugin's latency extension (may be null).
    pub(super) latency_ext: *const clap_plugin_latency,
    /// Cached pointer to the plugin's tail extension (may be null).
    pub(super) tail_ext: *const clap_plugin_tail,
    /// Per-instance host callback state, pinned into `host.host_data`. Owns the
    /// latency-dirty flag the plugin sets via `clap_host_latency.changed()` /
    /// `request_restart()`. Must outlive the plugin (dropped after it in field order).
    pub(super) host_state: Box<HostCallbackState>,
    /// Whether the GUI is currently open.
    pub(super) gui_open: bool,
    /// How the host resizes the window this plugin's editor is drawn into.
    /// Installed before the editor opens, because the request it answers arrives
    /// from inside the plugin after the open has returned. Dropped on close: a
    /// window that has gone away is not one to resize.
    pub(super) editor_resizer: Option<EditorWindowResizer>,
    /// The window this plugin's editor is drawn into, for answering what the
    /// plugin asks of it. Installed and released with the resizer.
    pub(super) editor_window: Option<SharedEditorWindow>,
    /// This instance's place in the shared editor pump, which services the
    /// timers and descriptors it registered through `clap.timer-support` and
    /// `clap.posix-fd-support`. Taken only once construction has succeeded, so a
    /// failed load leaves nothing behind in the pump, and given up first in
    /// `Drop`, so no pass can call into the instance while it is torn down.
    /// The shell pumps only on Linux, and only while an editor is open.
    #[cfg(unix)]
    pub(super) run_loop_registration: Option<EditorRunLoopRegistration>,
    /// Split ownership of the CLAP processing state. Shared with the runtime
    /// owner so an unload can request a stop without touching the wrapper.
    pub(super) processing: Arc<ProcessingGate>,
    /// Preallocated transport event refilled in place each block — the audio
    /// thread never allocates one.
    pub(super) transport_scratch: Box<clap_event_transport>,
    /// Whether the host has supplied a timeline yet. Until it has, the plugin
    /// gets a null transport, which CLAP defines as "no timeline available".
    pub(super) has_transport: bool,
    /// Frames handed to the plugin since this activation began, which is what
    /// CLAP's `steady_time` is: "a steady sample time counter … not counting the
    /// steady time of the transport", monotonic and coherent with the block
    /// sizes. Reset by every activation, because the counter describes one
    /// activation and a plugin taken through a deactivate/reactivate cycle is
    /// entitled to start again from zero. Written on the audio thread only, and
    /// a plain field because that thread is the only one that touches it.
    pub(super) steady_time: i64,
    /// Whether the plugin's most recent *successful* process call returned
    /// `CLAP_PROCESS_TAIL` — the plugin's own word that the host should now
    /// "rely upon the plugin's tail to determine if the plugin should continue
    /// to process". Written by the audio thread from the status each block
    /// answers with; read by [`Self::is_tail_active`] from the control path,
    /// the same split the process-failure latch uses.
    pub(super) tail_mode_reported: bool,
    /// Whether the plugin has returned `CLAP_PROCESS_ERROR`. Raised by the audio
    /// thread, which may not allocate or take the I/O lock, and read by the
    /// control path, which is the only thread that may report it.
    pub(super) process_refused: bool,
    /// Whether a block passed through untouched because the plugin was not in
    /// the processing state while the host wanted it there — its start was
    /// refused. A requested stop is not this. Raised by the audio thread, read
    /// by the control path, like the process-failure latch above. The block is
    /// still passed through: only a caller that needs every block processed
    /// (an offline print) refuses on it. Never cleared: it records that a block
    /// was passed, not that a refusal stands now.
    pub(super) processing_start_refused: bool,
    /// Whether a block has found a refusal that still stands, which raised the
    /// service hint once. Cleared when the start succeeds, or when a block or a
    /// service check finds the host no longer wants processing: the block raises
    /// the hint so the control path retracts the refusal, and the check is that
    /// retraction. The control path reads it to say whether the slot is out of
    /// service now. A plain bool: the service check holds the wrapper
    /// exclusively, so no block runs beside it.
    pub(super) start_refusal_signalled: bool,
    /// Whether that refusal has already been reported. A plugin that fails every
    /// block would otherwise print once per control visit for the rest of the
    /// session.
    pub(super) process_refusal_reported: bool,
    /// The out-of-service reason this wrapper last answered `take_service_change`
    /// with, so a state it already published is not published again.
    pub(super) published_out_of_service: Option<String>,
    /// The plugin's declared audio port layout and the preallocated buffers
    /// that honour it. Replaces a hardcoded stereo pair that ignored the
    /// declaration entirely.
    pub(super) audio: AudioBusLayout,
    /// Whether the plugin's own descriptor calls it an instrument. Read once at
    /// load, because the descriptor is fixed for the instance's life and the
    /// audio thread may not walk the C strings it is written in.
    pub(super) is_instrument: bool,
    /// Whether the plugin declared at least one note input port speaking the
    /// dialect this host's note events are in. Read once at load; a plugin
    /// that declares none never gains one while it lives.
    pub(super) accepts_note_events: bool,
    /// The port events are addressed to, read with `accepts_note_events`.
    pub(super) note_port: ClapNotePort,
    /// Channel messages left out because the note port declares no MIDI
    /// dialect. Audio thread plain write; the control path reads it under
    /// exclusive access.
    pub(super) withheld_midi: u32,
    /// Whether the withheld messages have already been reported.
    pub(super) withheld_midi_reported: bool,
    /// The display scale the host stated for this plugin's editor, or the
    /// default when none was stated before the editor opened.
    pub(super) editor_content_scale: f64,
    /// Preallocated MIDI event scratch list. Cleared + refilled each block, never reallocated.
    pub(super) midi_scratch: Vec<ClapInputMidiEvent>,
    /// Preallocated parameter event scratch list. Cleared + refilled each block, never reallocated.
    pub(super) parameter_scratch: Vec<clap_event_param_value>,
    /// Host writes from blocks the plugin was not handed or failed to process,
    /// carried to the head of a later block: the next one, or for a failed
    /// call's writes the first after a success. A write is not held, or is let
    /// go, once the plugin states a newer value for its parameter: one of its
    /// own during a failed call, any in a successful call or through `flush`.
    /// Notes are not held: one that sounds blocks after it was played is wrong,
    /// not late. The writes of a block that arrives while the wrapper is not
    /// activated are held too, and `Drop` counts them as lost if the instance
    /// never comes back.
    ///
    /// Holds at most `MAX_PARAMETER_EVENTS` distinct parameters; the ones past
    /// that are counted as lost.
    pub(super) held_host_writes: HeldHostWrites,
    /// Whether this instance renders offline, where no block follows the last.
    pub(super) offline: bool,
    /// The block's input list in time order, as indexes into the two scratch
    /// lists above (see [`merge_event_order`]). Preallocated at both lists'
    /// capacities together; cleared and refilled each block, never reallocated.
    pub(super) event_order_scratch: Vec<u32>,
    /// Where the plugin's *own* parameter events land — the mirror of
    /// `parameter_scratch`, which carries host writes the other way.
    ///
    /// Allocated once at load and shared with the drain, so the audio thread
    /// only ever writes into memory that already exists.
    pub(super) parameter_events: Arc<PluginParameterEventQueue>,
    #[cfg(feature = "engine-owned-command-fixture")]
    pub(super) command_fixture: Option<EngineOwnedCommandFixture>,
    /// Shared, ref-counted CLAP module owning `clap_entry.init`/`deinit` and
    /// the mapped DSO. Declared **last** so `Drop::drop` (which calls
    /// `plugin.destroy()`) and every per-instance host field finish dropping
    /// before this `Arc` is released. `None` only for in-memory fixtures.
    pub(super) _module: Option<Arc<ClapModule>>,
}

// SAFETY: the only non-`Send` fields are raw pointers: into this struct's own
// boxed scratch and host descriptor (heap addresses that move with it), and to
// the instance and extension structs the plugin owns, which are not tied to the
// creating thread. CLAP binds each *call* to a thread, not the objects; this
// type does not enforce that — the embedding host does, by constructing and
// dropping on its UI thread and reaching the wrapper only through its exclusive
// access seam (`SharedHostedPlugin` in `sourdaw-native`).
unsafe impl Send for ClapWrapper {}
// SAFETY: `&self` methods call into the plugin (`get_parameters`, `get_state`,
// `latency_samples`, `tail_samples`, `get_gui_size`, `editor_can_resize`), so
// shared access from two threads at once is not sound from this type alone. It
// holds because the embedding host's access seam serialises every reference,
// shared or exclusive, to one holder at a time.
unsafe impl Sync for ClapWrapper {}

impl ClapWrapper {
    /// Get the plugin descriptor info for scanning.
    pub fn get_name(&self) -> &str {
        &self.name
    }

    /// Returns true if the plugin was successfully activated.
    pub fn is_activated(&self) -> bool {
        self.activated
    }

    /// The rate this instance was activated at.
    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }
}

impl ClapWrapper {
    /// Answer a `clap_host::request_callback` ask: one pending request becomes
    /// one `clap_plugin::on_main_thread` call. Main/control thread only.
    ///
    /// The call is the ask's whole point — the plugin parked a worker result or
    /// an editor update on it — so a flag drained without the call would be
    /// the old no-op with extra steps. Coalescing is the read-and-clear flag's
    /// own doing: a burst of asks before this visit is one call, which
    /// completes the parked work either way. A wrapper whose plugin is absent
    /// (the fixture) or whose descriptor declares no `on_main_thread` consumes
    /// the ask without the call: there is nothing to re-enter, and re-arming
    /// would spin the carrier against a plugin that can never answer.
    pub(super) fn service_main_thread_callback(&mut self) {
        if let Some(callback) = self.claim_main_thread_callback() {
            callback();
        }
    }

    pub(crate) fn claim_main_thread_callback(&mut self) -> Option<impl FnOnce() + '_> {
        if !self.host_state.take_main_thread_callback_requested() || self.plugin.is_null() {
            return None;
        }

        // SAFETY: a non-null plugin lives for the life of the wrapper.
        let on_main_thread = unsafe { (*self.plugin).on_main_thread }?;
        Some(move || {
            // SAFETY: the closure borrows the live wrapper. The caller must
            // run it on the host UI thread under exclusive access.
            unsafe { on_main_thread(self.plugin) };
        })
    }

    /// Expose the per-instance host callback state for tests and control-path
    /// callers that need to arm the latency-dirty flag directly.
    #[cfg(test)]
    pub(super) fn host_callback_state(&self) -> &HostCallbackState {
        &self.host_state
    }
}

impl Drop for ClapWrapper {
    fn drop(&mut self) {
        // First, so the observer sees what the dropping thread holds before any
        // of the teardown below has run.
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(observe) = self
            .command_fixture
            .as_ref()
            .and_then(|fixture| fixture.teardown_observer.as_ref())
        {
            observe();
        }

        // Out of the editor pump before any teardown, and waiting out a pass
        // already inside this instance: a pass calls `on_timer` and `on_fd`,
        // which must not overlap `destroy`. The run loop itself lives on in
        // `host_state` until the fields drop, after `destroy`.
        #[cfg(unix)]
        drop(self.run_loop_registration.take());

        // Close GUI if it's still open
        if self.gui_open {
            self.close_gui();
        }

        // Last resort: a dropped instance is already out of the graph, so no
        // block is coming to perform the stop that `deactivate` requires. If the
        // audio thread already stopped it — the normal case once the runtime
        // owner requests the stop first — this does nothing and counts nothing.
        self.force_stop_processing_off_audio_thread();
        // An offline render has no block after its last one, and an inactive
        // instance has no call left to take a value, so what still waits is lost.
        // An earlier loss line does not include it, so the total is said again.
        if (self.offline || !self.activated) && !self.held_host_writes.is_empty() {
            let waiting = u32::try_from(self.held_host_writes.len()).unwrap_or(u32::MAX);
            self.held_host_writes.dropped = self.held_host_writes.dropped.saturating_add(waiting);
            self.held_host_writes.dropped_reported = false;
        }
        self.report_dropped_values();

        if !self.plugin.is_null() {
            // SAFETY: non-null (checked above); the instance `self` owns is still live,
            // since only the `destroy` below ends it.
            let plugin_ref = unsafe { &*self.plugin };

            if self.activated {
                if let Some(deactivate) = plugin_ref.deactivate {
                    // SAFETY: the instance's own callback, matched as `Some`, on an
                    // active instance whose processing was stopped just above.
                    unsafe { deactivate(self.plugin) };
                }
            }

            if let Some(destroy) = plugin_ref.destroy {
                // SAFETY: the instance's own callback, matched as `Some`, called once;
                // `plugin_ref` is not read after it, and drop never touches the
                // instance again.
                unsafe { destroy(self.plugin) };
            }
            eprintln!("[CLAP] Unloaded plugin: {}", self.name);
        }

        // `self._module` is declared last among `ClapWrapper`'s fields, so Rust
        // drops it strictly after this `Drop` body (and `plugin.destroy()` above)
        // and after `_host` / `host_state` drop. `ClapModule::drop` runs
        // `clap_entry.deinit()` and unloads the DSO only when the final
        // `Arc<ClapModule>` across all sibling instances is released.
    }
}
