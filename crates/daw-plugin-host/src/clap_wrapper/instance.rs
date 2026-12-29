//! One hosted CLAP instance: construction, lifetime, latency, tail and main-thread service.

#[cfg(unix)]
use super::editor::join_editor_pump;
use super::error::ClapError;
#[cfg(feature = "engine-owned-command-fixture")]
use super::fixture::EngineOwnedCommandFixture;
use super::host_events::MAX_PARAMETER_EVENTS;
use super::layout::AudioBusLayout;
use super::layout::MAX_BUFFER;
use super::layout::MIN_PROCESS_FRAMES;
use super::processing::empty_transport_event;
use super::processing::event_order_scratch;
use crate::clap_host::create_host_descriptor;
use crate::clap_host::HostCallbackState;
use crate::clap_host::LatencyChangeNotifier;
use crate::clap_midi_events::ClapInputMidiEvent;
use crate::clap_midi_events::ClapNotePort;
use crate::clap_module::ClapModule;
#[cfg(unix)]
use crate::editor_run_loop::EditorRunLoopRegistration;
use crate::held_host_writes::HeldHostWrites;
use crate::parameter_events::PluginParameterEventQueue;
use crate::scanner::category_from_clap_features;
use crate::scanner::owned_feature_list;
use crate::traits::EditorWindowResizer;
use crate::traits::ProcessMode;
use crate::traits::ProcessingGate;
use crate::traits::SharedEditorWindow;
use crate::traits::MAX_MIDI_EVENTS_PER_BLOCK;
use clap_sys::entry::clap_plugin_entry;
use clap_sys::events::clap_event_param_value;
use clap_sys::events::clap_event_transport;
use clap_sys::ext::gui::clap_plugin_gui;
use clap_sys::ext::gui::CLAP_EXT_GUI;
use clap_sys::ext::latency::clap_plugin_latency;
use clap_sys::ext::latency::CLAP_EXT_LATENCY;
use clap_sys::ext::params::clap_plugin_params;
use clap_sys::ext::params::CLAP_EXT_PARAMS;
use clap_sys::ext::render::clap_plugin_render;
use clap_sys::ext::render::CLAP_EXT_RENDER;
use clap_sys::ext::render::CLAP_RENDER_OFFLINE;
use clap_sys::ext::state::clap_plugin_state;
use clap_sys::ext::state::CLAP_EXT_STATE;
use clap_sys::ext::tail::clap_plugin_tail;
use clap_sys::ext::tail::CLAP_EXT_TAIL;
use clap_sys::factory::plugin_factory::clap_plugin_factory;
use clap_sys::factory::plugin_factory::CLAP_PLUGIN_FACTORY_ID;
use clap_sys::host::clap_host;
use clap_sys::plugin::clap_plugin;
use std::ffi::c_void;
use std::ffi::CStr;
use std::ffi::CString;
use std::path::Path;
use std::ptr;
use std::sync::Arc;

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
    /// Load a CLAP plugin from a shared library path.
    ///
    /// `plugin_path`: Path to the .clap file (shared library)
    /// `plugin_id`: The CLAP plugin ID to instantiate (from the descriptor)
    /// `sample_rate`: The rate the engine rendering this plugin's audio runs at,
    ///   supplied by the caller. It is not the output device's rate: the two can
    ///   differ, and the plugin only ever sees engine-rendered audio, so
    ///   activating on the device's clock detunes everything the plugin does.
    pub fn new(plugin_path: &str, plugin_id: &str, sample_rate: f64) -> Result<Self, ClapError> {
        Self::new_with_mode(plugin_path, plugin_id, sample_rate, ProcessMode::Realtime)
    }

    /// [`ClapWrapper::new`], with the process mode the instance renders in.
    ///
    /// `Offline` asks the plugin, through `clap.render`, to render offline
    /// before it is activated, and refuses construction when it cannot. A
    /// plugin without `clap.render` does not distinguish the two modes and is
    /// loaded as it is. `Realtime` tells the plugin nothing: it is CLAP's
    /// default.
    pub fn new_with_mode(
        plugin_path: &str,
        plugin_id: &str,
        sample_rate: f64,
        mode: ProcessMode,
    ) -> Result<Self, ClapError> {
        let module = ClapModule::open(Path::new(plugin_path))?;
        // SAFETY: `module` is an opened, initialized `ClapModule` whose entry
        // stays valid for as long as `module` is held; `load_from_module`
        // attaches `module` to the returned wrapper on success and drops it
        // (decrementing the shared refcount) on failure.
        unsafe { Self::load_from_module(module, plugin_id, sample_rate, mode) }
    }

    /// Load one plugin instance from an opened, shared [`ClapModule`].
    ///
    /// `ClapModule` owns the bundle's `clap_entry.init`/`deinit` pairing across
    /// all sibling instances. On failure, any half-built `clap_plugin` is
    /// destroyed inside `create_instance_from_entry` before `module` drops: if
    /// this call held the final `Arc<ClapModule>`, `ClapModule::drop` runs
    /// `deinit` after `plugin.destroy`; if sibling instances remain alive,
    /// `module` stays initialized for them.
    ///
    /// # Safety
    /// `module.entry()` must point to a live, initialized `clap_plugin_entry`.
    pub(super) unsafe fn load_from_module(
        module: Arc<ClapModule>,
        plugin_id: &str,
        sample_rate: f64,
        mode: ProcessMode,
    ) -> Result<Self, ClapError> {
        let entry_ptr = module.entry();
        // SAFETY: `module` stays alive across `create_instance_from_entry`, so
        // `entry_ptr` points to a live, initialized `clap_plugin_entry`.
        let mut wrapper =
            unsafe { Self::create_instance_from_entry(entry_ptr, plugin_id, sample_rate, mode) }?;
        // Attach the shared module before the wrapper escapes: declared last
        // in `ClapWrapper` so it drops strictly after `plugin.destroy()`.
        wrapper._module = Some(module);
        Ok(wrapper)
    }

    /// Test helper for loading a static fake `clap_plugin_entry` wrapped in an
    /// unshared [`ClapModule`].
    ///
    /// # Safety
    /// `entry_ptr` must point to a live, initialized `clap_plugin_entry` that
    /// outlives the returned wrapper.
    #[cfg(test)]
    pub(super) unsafe fn load_initialized_entry(
        entry_ptr: *const clap_plugin_entry,
        plugin_id: &str,
        sample_rate: f64,
        mode: ProcessMode,
    ) -> Result<Self, ClapError> {
        // SAFETY: caller's contract matches `from_initialized_entry_for_test`.
        let module = unsafe { ClapModule::from_initialized_entry_for_test(entry_ptr) };
        // SAFETY: `module` wraps the initialized `entry_ptr`.
        unsafe { Self::load_from_module(module, plugin_id, sample_rate, mode) }
    }

    /// Factory query through activation, producing a wrapper that does not yet
    /// hold its `Arc<ClapModule>` (`load_from_module` attaches it before returning).
    ///
    /// # Safety
    /// `entry_ptr` must point to a live, initialised `clap_plugin_entry`.
    pub(super) unsafe fn create_instance_from_entry(
        entry_ptr: *const clap_plugin_entry,
        plugin_id: &str,
        sample_rate: f64,
        mode: ProcessMode,
    ) -> Result<Self, ClapError> {
        // 4. Get the plugin factory
        let factory_id = CLAP_PLUGIN_FACTORY_ID.as_ptr();
        // SAFETY: `entry_ptr` points to a live, initialised entry (this fn's contract).
        let factory_ptr = if let Some(get_factory) = unsafe { (*entry_ptr).get_factory } {
            // SAFETY: `get_factory` is the initialised entry's own callback, matched
            // as `Some`, given the static NUL-terminated `CLAP_PLUGIN_FACTORY_ID`.
            unsafe { get_factory(factory_id) }
        } else {
            return Err(ClapError::NoFactoryLookup);
        };

        if factory_ptr.is_null() {
            return Err(ClapError::NullFactory);
        }

        // SAFETY: non-null (checked above), and CLAP defines the object returned for
        // `CLAP_PLUGIN_FACTORY_ID` as a `clap_plugin_factory` living as long as the entry.
        let factory = unsafe { &*(factory_ptr as *const clap_plugin_factory) };

        // 5. Create host descriptor
        // Pin per-instance host callback state into the descriptor BEFORE the
        // plugin is created, so latency-change callbacks can reach this instance.
        let host_state = Box::new(HostCallbackState::default());
        let mut host = Box::new(create_host_descriptor());
        host.host_data = (&*host_state as *const HostCallbackState) as *mut c_void;
        let host_ptr: *const clap_host = &*host;

        // 6. Create the plugin instance
        let id_c = CString::new(plugin_id).map_err(|_| ClapError::InvalidPluginId)?;

        let create_plugin = factory.create_plugin.ok_or(ClapError::NoCreatePlugin)?;

        // SAFETY: `create_plugin` is the factory's own callback, matched as `Some`;
        // `host_ptr` points into the `host` box and `id_c` is NUL-terminated, both
        // alive for the call (and `host` for the instance's life, via the wrapper).
        let plugin = unsafe { create_plugin(factory, host_ptr, id_c.as_ptr()) };
        if plugin.is_null() {
            return Err(ClapError::InstanceNotCreated {
                plugin_id: plugin_id.to_string(),
            });
        }

        // 7. Init the plugin
        // SAFETY: non-null (checked above); the factory's instance stays live until
        // `destroy`, which nothing calls before this reference's last use.
        let plugin_ref = unsafe { &*plugin };
        if let Some(init_fn) = plugin_ref.init {
            // SAFETY: `init_fn` is the instance's own `init`, matched as `Some`, called
            // once on the freshly created instance as CLAP requires before any other call.
            let ok = unsafe { init_fn(plugin) };
            if !ok {
                // SAFETY: the live, never-activated instance created above, on the
                // loading (main) thread; this error path does not use it again.
                unsafe { destroy_abandoned_instance(plugin) };
                return Err(ClapError::PluginInitFailed);
            }
        }

        // SAFETY: CLAP keeps a non-null descriptor valid for the instance's life.
        let descriptor = unsafe { plugin_ref.desc.as_ref() };
        let name = match descriptor {
            Some(desc) if !desc.name.is_null() => {
                // SAFETY: CLAP descriptor strings are NUL-terminated and live as
                // long as the descriptor. The guard checked that the name is present.
                unsafe { CStr::from_ptr(desc.name) }
                    .to_string_lossy()
                    .into_owned()
            }
            _ => plugin_id.to_string(),
        };
        let descriptor_id = descriptor.and_then(|desc| {
            if desc.id.is_null() {
                return None;
            }
            // SAFETY: the ID is a non-null CLAP descriptor string under the same
            // lifetime and NUL-termination contract as the name.
            unsafe { CStr::from_ptr(desc.id) }
                .to_str()
                .ok()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        });

        // 8. Query extensions BEFORE activation. The audio-ports read is more
        //    than a capability probe: CLAP allows the port list to be read only
        //    while the plugin is deactivated, and the buffers handed to
        //    `process()` must match it — so the layout is read now or never.
        // SAFETY: `plugin_ref` is the live instance initialised above, queried on the
        // loading (main) thread, and `T` is the struct CLAP defines for the id.
        let params_ext =
            unsafe { Self::query_extension::<clap_plugin_params>(plugin_ref, CLAP_EXT_PARAMS) };
        // SAFETY: as above — live initialised instance, main thread, matching `T`.
        let state_ext =
            unsafe { Self::query_extension::<clap_plugin_state>(plugin_ref, CLAP_EXT_STATE) };
        // SAFETY: as above — live initialised instance, main thread, matching `T`.
        let gui_ext = unsafe { Self::query_extension::<clap_plugin_gui>(plugin_ref, CLAP_EXT_GUI) };
        // SAFETY: as above — live initialised instance, main thread, matching `T`.
        let latency_ext =
            unsafe { Self::query_extension::<clap_plugin_latency>(plugin_ref, CLAP_EXT_LATENCY) };
        // SAFETY: as above — live initialised instance, main thread, matching `T`.
        let tail_ext =
            unsafe { Self::query_extension::<clap_plugin_tail>(plugin_ref, CLAP_EXT_TAIL) };
        // SAFETY: the instance is live, initialised and not yet activated (activation
        // is step 9 below), and this is the loading (main) thread.
        let mut audio = match unsafe { Self::read_audio_bus_layout(plugin_ref) } {
            Ok(audio) => audio,
            Err(error) => {
                // SAFETY: the live, initialised, never-activated instance created
                // above, on the loading (main) thread; this error path does not use
                // it again.
                unsafe { destroy_abandoned_instance(plugin) };
                return Err(error);
            }
        };
        // SAFETY: `plugin` is the live, initialised, non-null instance created above.
        let is_instrument = unsafe { descriptor_declares_instrument(plugin) };
        // SAFETY: `plugin_ref` is the live initialised instance, on the main thread.
        let note_port = unsafe { Self::read_note_input_port(plugin_ref) };

        if !params_ext.is_null() {
            eprintln!("[CLAP] Plugin '{}' supports CLAP_EXT_PARAMS", name);
        }
        if !state_ext.is_null() {
            eprintln!("[CLAP] Plugin '{}' supports CLAP_EXT_STATE", name);
        }
        if !gui_ext.is_null() {
            eprintln!("[CLAP] Plugin '{}' supports CLAP_EXT_GUI", name);
        }

        // `clap.render` is `[main-thread]` and its mode is set before
        // activation. A refusal tears the instance down as an `init` failure
        // does: the plugin was initialised and never activated.
        // SAFETY: `plugin_ref` is the live instance created and initialised above,
        // not yet active (activation is step 9 below), on the loading (main) thread.
        let render_mode = unsafe { Self::enter_render_mode(plugin_ref, &name, mode) };
        if let Err(error) = render_mode {
            // SAFETY: the live, initialised, never-activated instance created above,
            // on the loading (main) thread; this error path does not use it again.
            unsafe { destroy_abandoned_instance(plugin) };
            return Err(error);
        }

        // 9. Activate the plugin. Activation is [main-thread]; entering the
        //    processing state is [audio-thread], so it stops here and the
        //    first block picks it up through the gate.
        // SAFETY: `plugin` is the live, initialised, still-deactivated instance created
        // above, activated here on the loading (main) thread.
        let activated = unsafe { activate_plugin(plugin, sample_rate) };
        if !activated {
            eprintln!(
                "[CLAP] Warning: plugin.activate() returned false for {}",
                name
            );
        }

        let processing = Arc::new(ProcessingGate::default());
        if activated {
            processing.request_start();
            // SAFETY: the load thread still holds the newly activated instance exclusively.
            audio.aux_return_allowed =
                is_instrument && unsafe { read_latency_ext(latency_ext, plugin) } == 0;
        }

        eprintln!("[CLAP] Loaded plugin: {} (activated={})", name, activated);

        // Last, so every failure exit above leaves nothing in the pump.
        // SAFETY: `plugin` is the live instance initialised above, on the loading
        // (main) thread, and the wrapper built below gives the registration up
        // before it destroys the instance.
        #[cfg(unix)]
        let run_loop_registration = Some(unsafe { join_editor_pump(&host_state, plugin) });

        Ok(Self {
            plugin,
            _host: host,
            activated,
            name,
            descriptor_id,
            sample_rate,
            params_ext,
            state_ext,
            gui_ext,
            latency_ext,
            tail_ext,
            host_state,
            gui_open: false,
            editor_resizer: None,
            editor_window: None,
            #[cfg(unix)]
            run_loop_registration,
            processing,
            transport_scratch: Box::new(empty_transport_event()),
            has_transport: false,
            steady_time: 0,
            tail_mode_reported: false,
            process_refused: false,
            processing_start_refused: false,
            start_refusal_signalled: false,
            process_refusal_reported: false,
            published_out_of_service: None,
            audio,
            is_instrument,
            accepts_note_events: note_port.is_some(),
            note_port: note_port.unwrap_or_default(),
            withheld_midi: 0,
            withheld_midi_reported: false,
            editor_content_scale: crate::traits::DEFAULT_EDITOR_CONTENT_SCALE,
            midi_scratch: Vec::with_capacity(MAX_MIDI_EVENTS_PER_BLOCK),
            parameter_scratch: Vec::with_capacity(MAX_PARAMETER_EVENTS),
            held_host_writes: HeldHostWrites::new(MAX_PARAMETER_EVENTS),
            offline: matches!(mode, ProcessMode::Offline),
            event_order_scratch: event_order_scratch(),
            parameter_events: Arc::new(PluginParameterEventQueue::default()),
            #[cfg(feature = "engine-owned-command-fixture")]
            command_fixture: None,
            _module: None,
        })
    }
}

impl ClapWrapper {
    /// Put an initialised, inactive plugin into the requested render mode.
    ///
    /// Only `Offline` asks anything, so a realtime load makes exactly the
    /// calls it always has. A plugin that declares a hard real-time
    /// requirement, or whose `set` refuses offline rendering, cannot serve an
    /// offline render and is refused by name.
    ///
    /// # Safety
    /// `plugin_ref` must be a live, initialised, inactive `clap_plugin`.
    pub(super) unsafe fn enter_render_mode(
        plugin_ref: &clap_plugin,
        name: &str,
        mode: ProcessMode,
    ) -> Result<(), ClapError> {
        if mode == ProcessMode::Realtime {
            return Ok(());
        }
        // SAFETY: this fn's contract makes `plugin_ref` a live, initialised instance
        // on its main thread, and `clap_plugin_render` is the struct CLAP defines
        // for `CLAP_EXT_RENDER`.
        let render =
            unsafe { Self::query_extension::<clap_plugin_render>(plugin_ref, CLAP_EXT_RENDER) };
        if render.is_null() {
            return Ok(());
        }
        // SAFETY: a non-null extension pointer addresses the plugin's static
        // `clap_plugin_render`, live for the plugin's life.
        let render = unsafe { &*render };
        let plugin = plugin_ref as *const clap_plugin;
        let hard_realtime = render
            .has_hard_realtime_requirement
            .is_some_and(|requires| {
                // SAFETY: the render extension's own `[main-thread]` callback, matched as
                // `Some`, called on the live, inactive plugin it belongs to.
                unsafe { requires(plugin) }
            });
        if hard_realtime {
            return Err(ClapError::RequiresRealtime {
                name: name.to_string(),
            });
        }
        let accepted = render.set.is_some_and(|set| {
            // SAFETY: the render extension's own `[main-thread & !active]` `set`,
            // matched as `Some`, called on the live plugin before activation.
            unsafe { set(plugin, CLAP_RENDER_OFFLINE) }
        });
        if !accepted {
            return Err(ClapError::OfflineRefused {
                name: name.to_string(),
            });
        }
        Ok(())
    }

    /// Query a plugin extension by ID. Returns null if not supported.
    ///
    /// # Safety
    /// `plugin_ref` must be a live, initialised `clap_plugin` instance (or a test
    /// double whose callbacks are sound), queried on the thread that owns its
    /// main-thread calls, and `T` must be the struct type CLAP defines for `ext_id`.
    pub(super) unsafe fn query_extension<T>(plugin_ref: &clap_plugin, ext_id: &CStr) -> *const T {
        if let Some(get_ext) = plugin_ref.get_extension {
            // SAFETY: `get_ext` is the instance's own `get_extension`, matched as `Some`;
            // it is called with that live instance (this fn's contract) and a
            // NUL-terminated id `ext_id` keeps alive for the call.
            let ptr = unsafe { get_ext(plugin_ref as *const clap_plugin, ext_id.as_ptr()) };
            if ptr.is_null() {
                return ptr::null();
            }
            ptr as *const T
        } else {
            ptr::null()
        }
    }
}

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

/// Whether the plugin's descriptor calls it an instrument.
///
/// Read through the same feature mapping the scanner categorises with, so the
/// browser and the audio path cannot disagree about what a plugin is. A plugin
/// that declares no features, or none this host recognises, is not an
/// instrument — the same default the scanner falls back to.
///
/// # Safety
///
/// `plugin` is either null or a live plugin whose descriptor outlives it, which
/// CLAP requires of `clap_plugin.desc`.
pub(super) unsafe fn descriptor_declares_instrument(plugin: *const clap_plugin) -> bool {
    // SAFETY: the `||` reads `(*plugin)` only once `plugin` is known non-null, and a
    // non-null `plugin` is live (this fn's contract).
    if plugin.is_null() || unsafe { (*plugin).desc.is_null() } {
        return false;
    }
    // SAFETY: `plugin` is non-null and live (checked above, this fn's contract).
    let desc = unsafe { (*plugin).desc };
    // SAFETY: `desc` is non-null (checked above) and outlives the plugin, as CLAP
    // requires of `clap_plugin.desc`.
    let features = unsafe { (*desc).features };
    // SAFETY: CLAP defines `features` as null or a null-terminated array of
    // NUL-terminated strings owned by the descriptor, which is still alive.
    let features = unsafe { owned_feature_list(features) };
    category_from_clap_features(&features) == "instrument"
}

/// Destroy an instance a load is abandoning before the wrapper takes ownership
/// of it, so the entry's later `deinit` never runs with a live instance.
///
/// # Safety
/// `plugin` must be a live `clap_plugin` returned by `create_plugin`, never
/// activated, called on its main thread and not used again after this call.
pub(super) unsafe fn destroy_abandoned_instance(plugin: *const clap_plugin) {
    // SAFETY: `plugin` is a live instance (this fn's contract).
    if let Some(destroy) = unsafe { (*plugin).destroy } {
        // SAFETY: the instance's own `destroy`, matched as `Some`, called once on the
        // never-activated instance, which is not used again (this fn's contract).
        unsafe { destroy(plugin) };
    }
}

/// Activate a plugin at the given sample rate, and do nothing else.
///
/// Kept separate from entering the processing state on purpose: CLAP marks
/// `activate` `[main-thread]` and `start_processing` `[audio-thread]`, so a
/// loader that does both has already violated the thread model by the time the
/// plugin sees its first block. Free function so a test can prove the loader
/// path leaves `start_processing` alone.
///
/// # Safety
/// `plugin` must be a live `clap_plugin` that has not been activated.
pub(super) unsafe fn activate_plugin(plugin: *const clap_plugin, sample_rate: f64) -> bool {
    if plugin.is_null() {
        return false;
    }
    // SAFETY: non-null (checked above) and live (this fn's contract).
    match unsafe { (*plugin).activate } {
        // SAFETY: the instance's own `activate`, matched as `Some`, on a live instance
        // not yet activated (this fn's contract); `MAX_BUFFER` is the block ceiling
        // `process_audio_internal` clamps every block to.
        Some(activate) => unsafe {
            activate(plugin, sample_rate, MIN_PROCESS_FRAMES, MAX_BUFFER as u32)
        },
        None => false,
    }
}

/// Read a CLAP plugin's reported latency through its latency extension.
/// Returns 0 when the extension pointer, its `get` callback, or the plugin
/// pointer is null. Free function so it can be unit-tested against a stub
/// `clap_plugin_latency` without a live plugin.
///
/// # Safety
/// Each pointer must be null or live: `latency_ext` the latency extension struct
/// `plugin` returned (or a stub whose `get` is sound for `plugin`), and `plugin` a
/// live instance in the state CLAP requires for `get` — main thread, active.
pub(super) unsafe fn read_latency_ext(
    latency_ext: *const clap_plugin_latency,
    plugin: *const clap_plugin,
) -> u32 {
    if latency_ext.is_null() || plugin.is_null() {
        return 0;
    }
    // SAFETY: non-null (checked above) and live (this fn's contract).
    match unsafe { (*latency_ext).get } {
        // SAFETY: the extension's `get`, matched as `Some`, on the live non-null
        // instance it belongs to, in the state this fn's contract requires.
        Some(get) => unsafe { get(plugin) },
        None => 0,
    }
}

/// Read a CLAP plugin's reported processing tail through its tail extension.
///
/// Zero when the extension pointer, its `get` callback, or the plugin pointer is
/// null — CLAP's own default for a plugin that does not implement `clap.tail`,
/// which is "no tail". Free function so it can be unit-tested against a stub
/// `clap_plugin_tail` without a live plugin.
///
/// # Safety
/// Each pointer must be null or live: `tail_ext` the tail extension struct
/// `plugin` returned (or a stub whose `get` is sound for `plugin`), and `plugin` a
/// live instance, called on the main or audio thread as CLAP permits for `get`.
pub(super) unsafe fn read_tail_ext(
    tail_ext: *const clap_plugin_tail,
    plugin: *const clap_plugin,
) -> u32 {
    if tail_ext.is_null() || plugin.is_null() {
        return 0;
    }
    // SAFETY: non-null (checked above) and live (this fn's contract).
    match unsafe { (*tail_ext).get } {
        // SAFETY: the extension's `get`, matched as `Some`, on the live non-null
        // instance it belongs to (this fn's contract).
        Some(get) => unsafe { get(plugin) },
        None => 0,
    }
}

impl ClapWrapper {
    /// The plugin's current reported latency in samples. `0` when the plugin has
    /// no latency extension or is not active — CLAP defines `clap_plugin_latency.get`
    /// as `[main-thread & (being-activated | active)]`, so it is only meaningful
    /// while active. Call from the main/control thread only.
    pub fn latency_samples(&self) -> u32 {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            if !self.activated {
                return 0;
            }
            if let Some(observe) = fixture.latency_read_observer.as_ref() {
                observe();
            }
            return fixture.latency_samples;
        }

        if !self.activated {
            return 0;
        }
        // SAFETY: both pointers are null or the instance `self` owns and the latency
        // extension it returned at load; the plugin is active (checked above), and this
        // is the control path the doc above requires.
        unsafe { read_latency_ext(self.latency_ext, self.plugin) }
    }

    /// The plugin's current reported latency in **milliseconds**.
    ///
    /// CLAP reports latency as a frame count in the clock the plugin was
    /// ACTIVATED with (`self.sample_rate`, the engine rate the caller supplied).
    /// Converting here keeps the frame count and the milliseconds derived from
    /// one rate: a consumer that re-derived it against a rate of its own — a
    /// device default, a hardcoded 48 kHz — would silently mis-scale it.
    pub fn latency_ms(&self) -> f64 {
        if !self.sample_rate.is_finite() || self.sample_rate <= 0.0 {
            return 0.0;
        }
        f64::from(self.latency_samples()) / self.sample_rate * 1000.0
    }

    /// The plugin's current reported processing tail in frames of the rate it
    /// was activated with. `0` when it declares no `clap.tail`, which is the
    /// spec's own answer for a plugin without the extension.
    ///
    /// Not gated on activation: CLAP annotates `clap_plugin_tail.get`
    /// `[main-thread & audio-thread]` and states no activation precondition,
    /// unlike latency, which is only defined while active.
    pub fn tail_samples(&self) -> u32 {
        // SAFETY: both pointers are null or the instance `self` owns and the tail
        // extension it returned at load, both alive while `self` is.
        unsafe { read_tail_ext(self.tail_ext, self.plugin) }
    }

    /// Take a tail change the plugin flagged through `clap_host_tail.changed`,
    /// answering the tail it reports now. `None` when nothing was flagged.
    ///
    /// The flag is consumed whether or not the value moved, because the flag
    /// records that the plugin spoke, not that the answer differs.
    /// Main/control-thread only.
    pub fn take_tail_change(&mut self) -> Option<u32> {
        if !self.host_state.take_tail_dirty() {
            return None;
        }
        Some(self.tail_samples())
    }

    /// Whether the plugin is actively draining a tail it declared.
    ///
    /// True only while all three hold: the plugin is activated and still in the
    /// processing state, its most recent *successful* process call returned
    /// `CLAP_PROCESS_TAIL` — CLAP's "rely upon the plugin's tail to determine
    /// if the plugin should continue to process" — and the tail it reports now
    /// is non-zero. A plugin that answers `CONTINUE`, `CONTINUE_IF_NOT_QUIET`
    /// or `SLEEP` has said the tail question is settled; a tail decayed to zero
    /// is done draining; and a plugin that left the processing state has no
    /// tail at all. Main/control thread only, like the other readers of what
    /// the audio thread recorded.
    pub fn is_tail_active(&self) -> bool {
        self.activated
            && self.processing.is_processing()
            && self.tail_mode_reported
            && self.tail_samples() > 0
    }

    /// Install the wake fired when this plugin flags a runtime latency change.
    /// Call before the wrapper reaches the audio thread. First install wins; a
    /// second call changes nothing and reports `false`.
    pub fn set_latency_change_notifier(&self, notifier: LatencyChangeNotifier) -> bool {
        self.host_state.set_latency_notifier(notifier)
    }

    /// Deactivate then reactivate the plugin so a runtime latency change can be
    /// re-read, and return the freshly queried latency. CLAP forbids latency
    /// changes while active, so latency is only re-queried after this cycle.
    ///
    /// Main/control-thread only: the caller (the `SharedHostedPlugin` control seam)
    /// holds the exclusive control lock, so the RT `process` path cannot run
    /// concurrently — which is also why the audio thread cannot perform the stop
    /// this cycle needs, and why the off-audio-thread fallback is used and
    /// counted here. Restarting is left to the first block after the cycle.
    pub fn reactivate_for_latency(&mut self) -> Result<u32, ClapError> {
        // This restart keeps the old port table. It supplies no witness for
        // routing that table's auxiliary outputs in the new activation.
        self.audio.aux_return_allowed = false;
        if self.plugin.is_null() {
            return Ok(self.latency_samples());
        }

        if self.activated {
            self.force_stop_processing_off_audio_thread();
        }

        // SAFETY: non-null (checked above); the live instance owned by `self`.
        let plugin_ref = unsafe { &*self.plugin };

        if self.activated {
            if let Some(deactivate) = plugin_ref.deactivate {
                // SAFETY: the instance's own callback, matched as `Some`, on an active
                // instance whose processing was stopped above; `&mut self` under the
                // control seam excludes a concurrent `process`.
                unsafe { deactivate(self.plugin) };
            }
            self.activated = false;
        }

        if let Some(activate_fn) = plugin_ref.activate {
            // SAFETY: the instance's own callback, matched as `Some`, on an instance
            // deactivated above (or never active); `MAX_BUFFER` is the block ceiling
            // `process_audio_internal` clamps to.
            if !unsafe {
                activate_fn(
                    self.plugin,
                    self.sample_rate,
                    MIN_PROCESS_FRAMES,
                    MAX_BUFFER as u32,
                )
            } {
                return Err(ClapError::LatencyReactivationFailed {
                    name: self.name.clone(),
                });
            }
            self.activated = true;
            // A new activation is a new steady clock: the counter describes
            // one activation, and carrying the old one across would hand the
            // plugin frames it was never given.
            self.steady_time = 0;
            // The next audio block re-enters the processing state, on the
            // thread CLAP requires for it.
            self.processing.request_start();
        }

        Ok(self.latency_samples())
    }

    /// Whether the plugin has flagged a latency change not yet polled. Reads
    /// the host's flag only; the plugin is not called.
    pub fn has_pending_latency_change(&self) -> bool {
        self.host_state.is_latency_dirty()
    }

    /// If the plugin flagged a latency change (via `clap_host_latency.changed()`
    /// or `request_restart()`), reactivate and re-read latency, returning
    /// `Some(new_samples)`. Returns `Ok(None)` when nothing changed. The flag is
    /// consumed (read-and-cleared) whether or not a reactivation follows.
    /// Main/control-thread only.
    pub fn poll_latency_change(&mut self) -> Result<Option<u32>, ClapError> {
        self.report_plugin_observations();

        if !self.host_state.take_latency_dirty() {
            return Ok(None);
        }

        let mut latency = self.reactivate_for_latency()?;

        // A flag raised WHILE that cycle ran is ambiguous, and the two cases are
        // indistinguishable from here:
        //
        //   a) the plugin re-flagged from inside its own activate() — the value
        //      just read already covers it, another pass is wasted work;
        //   b) an independent `request_restart()` landed from another thread
        //      (CLAP allows it from any thread, unlike `changed()`) — CLAP cannot
        //      report that latency until a FURTHER cycle completes.
        //
        // So re-query instead of clearing. Clearing blindly would resolve (b) as
        // a lost update: the queued wake reads a false flag, no event fires, and
        // compensation stays stale until some unrelated later change happens by.
        // A wasted cycle is cheap; a dropped change is silent and long-lived.
        for _ in 1..MAX_LATENCY_REQUERY_PASSES {
            if !self.host_state.take_latency_dirty() {
                return Ok(Some(latency));
            }
            latency = self.reactivate_for_latency()?;
        }

        // Bounded so case (a) cannot spin forever: a plugin that re-flags on every
        // activate never lets the loop settle. Drop the flag and report the last
        // value read — the alternative is an unbounded reactivation loop.
        if self.host_state.take_latency_dirty() {
            eprintln!(
                "[CLAP] '{}' re-flagged a latency change on all {} re-query passes; \
                 reporting the last value read and dropping the flag",
                self.name, MAX_LATENCY_REQUERY_PASSES
            );
        }
        Ok(Some(latency))
    }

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
        if !self.host_state.take_main_thread_callback_requested() {
            return;
        }

        if self.plugin.is_null() {
            return;
        }
        // SAFETY: non-null (checked above); `plugin` is a live instance for the
        // wrapper's whole life.
        if let Some(on_main_thread) = unsafe { (*self.plugin).on_main_thread } {
            // SAFETY: the instance's own callback, matched as `Some`. CLAP marks
            // `on_main_thread` [main-thread] — the control seam's caller guarantees
            // exclusivity, and this host's control path is its main-thread service.
            unsafe { on_main_thread(self.plugin) };
        }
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
