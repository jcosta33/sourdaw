//! CLAP wrapper construction and plugin loading from a CLAP module entry.

#[cfg(unix)]
use super::super::editor::join_editor_pump;
use super::super::error::ClapError;
use super::super::host_events::MAX_PARAMETER_EVENTS;
use super::super::instance::ClapWrapper;
use super::super::processing::empty_transport_event;
use super::super::processing::event_order_scratch;
use super::activate_plugin;
use super::descriptor_declares_instrument;
use super::destroy_abandoned_instance;
use super::read_latency_ext;
use crate::clap_host::create_host_descriptor;
use crate::clap_host::HostCallbackState;
use crate::clap_module::ClapModule;
use crate::held_host_writes::HeldHostWrites;
use crate::parameter_events::PluginParameterEventQueue;
use crate::traits::ProcessMode;
use crate::traits::ProcessingGate;
use crate::traits::MAX_MIDI_EVENTS_PER_BLOCK;
use clap_sys::entry::clap_plugin_entry;
use clap_sys::ext::gui::clap_plugin_gui;
use clap_sys::ext::gui::CLAP_EXT_GUI;
use clap_sys::ext::latency::clap_plugin_latency;
use clap_sys::ext::latency::CLAP_EXT_LATENCY;
use clap_sys::ext::params::clap_plugin_params;
use clap_sys::ext::params::CLAP_EXT_PARAMS;
use clap_sys::ext::state::clap_plugin_state;
use clap_sys::ext::state::CLAP_EXT_STATE;
use clap_sys::ext::tail::clap_plugin_tail;
use clap_sys::ext::tail::CLAP_EXT_TAIL;
use clap_sys::factory::plugin_factory::clap_plugin_factory;
use clap_sys::factory::plugin_factory::CLAP_PLUGIN_FACTORY_ID;
use clap_sys::host::clap_host;
use std::ffi::c_void;
use std::ffi::CStr;
use std::ffi::CString;
use std::path::Path;
use std::sync::Arc;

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
    pub(in crate::clap_wrapper) unsafe fn load_from_module(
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
    pub(in crate::clap_wrapper) unsafe fn load_initialized_entry(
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
    pub(in crate::clap_wrapper) unsafe fn create_instance_from_entry(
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
