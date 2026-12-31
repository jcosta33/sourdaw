//! The engine-owned command fixture behind the `engine-owned-command-fixture` feature.

use super::host_events::MAX_PARAMETER_EVENTS;
use super::instance::ClapWrapper;
use super::layout::AudioBusLayout;
use super::processing::empty_transport_event;
use super::processing::event_order_scratch;
use crate::clap_host::create_host_descriptor;
use crate::clap_host::HostCallbackState;
use crate::clap_midi_events::ClapNotePort;
use crate::held_host_writes::HeldHostWrites;
use crate::parameter_events::PluginParameterEventQueue;
use crate::params::PluginParameter;
use crate::traits::signal_pending_service_change;
use crate::traits::ProcessingGate;
use crate::traits::MAX_MIDI_EVENTS_PER_BLOCK;
use std::ptr;
use std::sync::Arc;
#[cfg(feature = "engine-owned-command-fixture")]
use std::sync::Mutex;

#[cfg(feature = "engine-owned-command-fixture")]
pub(super) struct EngineOwnedCommandFixture {
    pub(super) state: Vec<u8>,
    pub(super) has_gui: bool,
    /// The answer the fixture's open editor gives to "do you accept a size the
    /// host chose".
    ///
    /// Separate from `has_gui` because the two are independent in every real
    /// plugin — a fixed-layout editor has a GUI and refuses host sizing — and a
    /// fixture that derived one from the other could only ever be driven through
    /// the arm that says yes. Defaults to `has_gui`, so a fixture nobody
    /// configures answers exactly as it did before this knob existed.
    pub(super) editor_resizable: bool,
    /// Values the fixture answers `get_parameters` with. Writable so a test can
    /// stage a change the host never made — the plugin-side edit a user performs
    /// in the plugin's own editor.
    pub(super) parameters: Vec<PluginParameter>,
    /// Frames the fixture declares as its own latency, standing in for a
    /// plugin's `clap.latency` reading.
    pub(super) latency_samples: u32,
    /// Every thread the fixture's editor lifecycle was called on, in order.
    ///
    /// The `gui` extension is `[main-thread]`, so which thread reached the
    /// plugin is the contract — not an implementation detail — and a host that
    /// gets it wrong is unobservable from anything else the fixture answers.
    pub(super) gui_lifecycle_threads: Arc<Mutex<Vec<std::thread::ThreadId>>>,
    /// Every thread the fixture's editor support was asked on, in order.
    ///
    /// A separate log rather than the lifecycle one because the two questions
    /// draw different crowds: support is asked by the load path and the
    /// capability commands, the lifecycle only by the open/close path, and a
    /// host may be wrong about one and right about the other.
    pub(super) editor_support_threads: Arc<Mutex<Vec<std::thread::ThreadId>>>,
    /// Run at the top of this wrapper's teardown, standing in for the plugin
    /// calls a real drop makes — `deactivate`, `destroy`, the entry point's
    /// `deinit`.
    ///
    /// Which is third-party code of unbounded duration, so *when* a host drops a
    /// runtime is a contract and not an implementation detail: dropping one
    /// inside a lock the rest of the app takes stalls everything behind it. A
    /// fixture has no plugin to be slow, so the only way a host can prove it
    /// drops in the clear is to be told the moment it does.
    pub(super) teardown_observer: Option<Box<dyn Fn() + Send + Sync>>,
    /// Run as this fixture's host-request wake is installed.
    ///
    /// Installing one reaches the runtime through the host's own access seam,
    /// which waits on whatever holds the instance — so *where* a host installs
    /// is a contract for the same reason teardown is, and the only way to prove
    /// it is to be told what the installing thread was holding at the time.
    pub(super) notifier_install_observer: Option<Box<dyn Fn() + Send + Sync>>,
    /// Run when this fixture's `latency_samples()` is read while active.
    ///
    /// Querying latency calls into the plugin (`clap_plugin_latency.get`), so a
    /// host that reads it under a lock stalls everything behind that lock for
    /// as long as the plugin takes. An observer that waits on a channel lets a
    /// test hold the call inside the getter and check what else still runs.
    pub(super) latency_read_observer: Option<Box<dyn Fn() + Send + Sync>>,
    /// Run at the top of `set_parameter`, `get_parameters`, `get_state`,
    /// `set_state`, `open_gui` and `close_gui`, standing in for the vendor code
    /// each of them reaches.
    ///
    /// Third-party code of unbounded duration again, so a host's lock
    /// discipline around these calls is a contract: an observer that blocks is
    /// how a test holds a call inside the plugin and reads what that holds up.
    pub(super) vendor_call_observer: Option<Box<dyn Fn() + Send + Sync>>,
}

#[cfg(feature = "engine-owned-command-fixture")]
pub(super) fn observe_vendor_call(fixture: &EngineOwnedCommandFixture) {
    if let Some(observe) = fixture.vendor_call_observer.as_ref() {
        observe();
    }
}

#[cfg(feature = "engine-owned-command-fixture")]
pub(super) fn record_gui_lifecycle_thread(fixture: &EngineOwnedCommandFixture) {
    fixture
        .gui_lifecycle_threads
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push(std::thread::current().id());
}

#[cfg(feature = "engine-owned-command-fixture")]
mod callback_witness {
    use clap_sys::plugin::clap_plugin;
    use std::sync::{Arc, Mutex};
    use std::thread::{self, ThreadId};

    type CallbackThreads = Arc<Mutex<Vec<ThreadId>>>;

    unsafe extern "C" fn record_on_main_thread(plugin: *const clap_plugin) {
        // SAFETY: the host passed the live fixture plugin pointer to its callback.
        let data = unsafe { (*plugin).plugin_data };
        // SAFETY: the live fixture plugin owns this box until its destroy callback.
        let threads = unsafe { &*data.cast::<CallbackThreads>() };
        threads
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(thread::current().id());
    }

    unsafe extern "C" fn destroy(plugin: *const clap_plugin) {
        // SAFETY: install boxed this plugin and the wrapper calls destroy once.
        let plugin = unsafe { Box::from_raw(plugin.cast_mut()) };
        // SAFETY: install transferred the boxed observations to this plugin.
        drop(unsafe { Box::from_raw(plugin.plugin_data.cast::<CallbackThreads>()) });
    }

    pub(super) fn install(wrapper: &mut super::ClapWrapper) -> CallbackThreads {
        assert!(wrapper.command_fixture.is_some() && wrapper.plugin.is_null());
        let threads = Arc::new(Mutex::new(Vec::new()));

        // SAFETY: all-zero pointers and optional callbacks are null / None.
        let mut plugin: clap_plugin = unsafe { std::mem::zeroed() };
        plugin.plugin_data = Box::into_raw(Box::new(Arc::clone(&threads))).cast();
        plugin.destroy = Some(destroy);
        plugin.on_main_thread = Some(record_on_main_thread);
        wrapper.plugin = Box::into_raw(Box::new(plugin));
        wrapper._host.host_data =
            (&mut *wrapper.host_state as *mut super::HostCallbackState).cast();
        threads
    }
}

#[cfg(feature = "engine-owned-command-fixture")]
mod flush_witness {
    use clap_sys::events::{
        clap_event_header, clap_event_param_value, clap_input_events, clap_output_events,
        CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_PARAM_VALUE,
    };
    use clap_sys::ext::params::{clap_host_params, clap_plugin_params, CLAP_EXT_PARAMS};
    use clap_sys::plugin::clap_plugin;
    use clap_sys::process::{clap_process, CLAP_PROCESS_CONTINUE};
    use std::cell::Cell;
    use std::ptr;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    thread_local! { static THREAD: Cell<usize> = const { Cell::new(0) }; }
    pub(super) type Observations = Arc<[AtomicUsize; 7]>;
    pub(super) fn mark_thread(label: usize) {
        THREAD.with(|thread| thread.set(label));
    }
    fn label() -> usize {
        THREAD.with(Cell::get)
    }
    unsafe fn observations<'a>(plugin: *const clap_plugin) -> &'a Observations {
        // SAFETY: the fixture owns plugin_data until destroy and each callback
        // receives the live plugin pointer.
        let data = unsafe { (*plugin).plugin_data } as *const Observations;
        // SAFETY: install stored a live boxed Observations at this pointer.
        unsafe { &*data }
    }
    unsafe fn emit(plugin: *const clap_plugin, output: *const clap_output_events) {
        // SAFETY: observations belongs to this live fixture instance.
        let observations = unsafe { observations(plugin) };
        let pending = observations[4].swap(0, Ordering::AcqRel);
        if pending == 0 {
            return;
        }
        let event = clap_event_param_value {
            header: clap_event_header {
                size: std::mem::size_of::<clap_event_param_value>() as u32,
                time: 0,
                space_id: CLAP_CORE_EVENT_SPACE_ID,
                type_: CLAP_EVENT_PARAM_VALUE,
                flags: 0,
            },
            param_id: 5,
            cookie: ptr::null_mut(),
            note_id: -1,
            port_index: -1,
            channel: -1,
            key: -1,
            value: if pending == 1 { 0.75 } else { 0.25 },
        };
        // SAFETY: the host lends this event list for the duration of the callback.
        let push = unsafe { (*output).try_push };
        assert!(push.is_some(), "host output list has no push callback");
        let Some(push) = push else { return };
        // SAFETY: the callback belongs to this live list and the event outlives the call.
        let accepted = unsafe { push(output, &event.header) };
        if !accepted {
            observations[4].store(pending, Ordering::Release);
        }
    }
    unsafe extern "C" fn flush(
        plugin: *const clap_plugin,
        _: *const clap_input_events,
        output: *const clap_output_events,
    ) {
        // SAFETY: CLAP supplies the live fixture pointer and output list.
        let observations = unsafe { observations(plugin) };
        observations[0].fetch_add(1, Ordering::Relaxed);
        observations[1].store(label(), Ordering::Relaxed);
        // SAFETY: CLAP supplied the live plugin and output list for this call.
        unsafe { emit(plugin, output) };
    }
    unsafe extern "C" fn activate(plugin: *const clap_plugin, _: f64, _: u32, _: u32) -> bool {
        // SAFETY: the host calls this with its live fixture instance.
        let observations = unsafe { observations(plugin) };
        observations[6].store(label(), Ordering::Relaxed);
        observations[5].fetch_add(1, Ordering::AcqRel) == 0
    }
    unsafe extern "C" fn start(plugin: *const clap_plugin) -> bool {
        // SAFETY: CLAP supplies the live fixture pointer.
        (unsafe { observations(plugin) })[2].fetch_add(1, Ordering::Relaxed);
        true
    }
    unsafe extern "C" fn process(plugin: *const clap_plugin, data: *const clap_process) -> i32 {
        // SAFETY: CLAP supplies the live fixture pointer and process list.
        let observations = unsafe { observations(plugin) };
        observations[3].fetch_add(1, Ordering::Relaxed);
        // SAFETY: the host lends the process data for this callback.
        let output = unsafe { (*data).out_events };
        // SAFETY: the process output list and fixture plugin are live for this call.
        unsafe { emit(plugin, output) };
        CLAP_PROCESS_CONTINUE
    }
    unsafe extern "C" fn destroy(plugin: *const clap_plugin) {
        // SAFETY: this callback receives the live fixture plugin.
        let data = unsafe { (*plugin).plugin_data } as *mut Observations;
        // SAFETY: install allocated this data and destroy runs once.
        drop(unsafe { Box::from_raw(data) });
        // SAFETY: install allocated this plugin and destroy runs once.
        drop(unsafe { Box::from_raw(plugin as *mut clap_plugin) });
    }
    static PARAMS: clap_plugin_params = clap_plugin_params {
        count: None,
        get_info: None,
        get_value: None,
        value_to_text: None,
        text_to_value: None,
        flush: Some(flush),
    };
    fn assert_installed(wrapper: &super::ClapWrapper) {
        assert!(wrapper.command_fixture.is_some() && !wrapper.plugin.is_null());
        assert!(std::ptr::eq(wrapper.params_ext, &PARAMS));
        assert!(std::ptr::eq(
            wrapper._host.host_data.cast_const(),
            (&*wrapper.host_state as *const super::HostCallbackState).cast()
        ));
    }

    pub(super) fn install(wrapper: &mut super::ClapWrapper) -> Observations {
        assert!(wrapper.command_fixture.is_some() && wrapper.plugin.is_null());
        let observations = Arc::new(std::array::from_fn(|_| AtomicUsize::new(0)));
        // SAFETY: all-zero pointers and optional callbacks are null / None.
        let mut plugin: clap_plugin = unsafe { std::mem::zeroed() };
        plugin.plugin_data = Box::into_raw(Box::new(Arc::clone(&observations))).cast();
        plugin.destroy = Some(destroy);
        plugin.start_processing = Some(start);
        plugin.process = Some(process);
        wrapper.plugin = Box::into_raw(Box::new(plugin));
        wrapper.params_ext = &PARAMS;
        wrapper._host.host_data =
            (&mut *wrapper.host_state as *mut super::HostCallbackState).cast();
        wrapper.reset_engine_owned_command_fixture_processing();
        observations
    }
    pub(super) fn enable_activation(wrapper: &mut super::ClapWrapper) -> bool {
        assert_installed(wrapper);
        // SAFETY: assert_installed verifies this is the live fixture plugin.
        assert!(unsafe { (*wrapper.plugin).activate.is_none() });
        // SAFETY: the fixture owns this boxed plugin and has not activated it.
        unsafe {
            (*(wrapper.plugin as *mut clap_plugin)).activate = Some(activate);
        }
        wrapper.activated = false;
        // SAFETY: the fixture plugin is live and has not been activated.
        let activated =
            unsafe { super::super::instance::activate_plugin(wrapper.plugin, wrapper.sample_rate) };
        wrapper.activated = activated;
        activated
    }
    pub(super) fn restart(wrapper: &super::ClapWrapper) {
        assert_installed(wrapper);
        let host = &*wrapper._host;
        let restart = host.request_restart;
        assert!(restart.is_some(), "host has no restart callback");
        let Some(restart) = restart else { return };
        // SAFETY: this descriptor and its callback state belong to the live wrapper.
        unsafe { restart(host) };
    }
    pub(super) fn request(wrapper: &super::ClapWrapper) {
        assert_installed(wrapper);
        let host = &*wrapper._host;
        let get_extension = host.get_extension;
        assert!(get_extension.is_some(), "host has no extension callback");
        let Some(get_extension) = get_extension else {
            return;
        };
        // SAFETY: this descriptor and its callback state belong to the live wrapper.
        let params =
            unsafe { get_extension(host, CLAP_EXT_PARAMS.as_ptr()) }.cast::<clap_host_params>();
        assert!(!params.is_null());
        // SAFETY: the host returned its live params extension for this identifier.
        let request_flush = unsafe { (*params).request_flush };
        assert!(request_flush.is_some(), "host params has no flush callback");
        let Some(request_flush) = request_flush else {
            return;
        };
        // SAFETY: this callback belongs to the live host descriptor.
        unsafe { request_flush(host) };
    }
}

#[cfg(all(test, feature = "engine-owned-command-fixture"))]
mod flush_witness_safety_tests {
    use super::ClapWrapper;
    use std::panic::{catch_unwind, AssertUnwindSafe};

    #[test]
    fn uninstalled_and_repeated_witness_operations_are_rejected() {
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
        assert!(catch_unwind(AssertUnwindSafe(
            || wrapper.activate_engine_owned_flush_witness()
        ))
        .is_err());
        assert!(catch_unwind(AssertUnwindSafe(
            || wrapper.request_engine_owned_flush_witness()
        ))
        .is_err());
        assert!(catch_unwind(AssertUnwindSafe(
            || wrapper.restart_engine_owned_flush_witness()
        ))
        .is_err());
        wrapper.install_engine_owned_flush_witness();
        let plugin = wrapper.plugin;
        assert!(catch_unwind(AssertUnwindSafe(
            || wrapper.install_engine_owned_flush_witness()
        ))
        .is_err());
        assert_eq!(wrapper.plugin, plugin);
        assert!(wrapper.activate_engine_owned_flush_witness());
        assert!(catch_unwind(AssertUnwindSafe(
            || wrapper.activate_engine_owned_flush_witness()
        ))
        .is_err());
    }
}

impl ClapWrapper {
    /// The rate `daw_engine::engine_handle_for_command_capture` reports.
    ///
    /// A fixture handed to that engine has to match it, so the constructor's
    /// default matches: a test only calls
    /// `set_engine_owned_command_fixture_sample_rate` to create a deliberate
    /// mismatch.
    #[cfg(feature = "engine-owned-command-fixture")]
    pub(super) const ENGINE_OWNED_COMMAND_FIXTURE_SAMPLE_RATE: f64 = 48_000.0;

    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn new_engine_owned_command_fixture(name: &str, state: Vec<u8>, has_gui: bool) -> Self {
        Self {
            plugin: ptr::null(),
            _host: Box::new(create_host_descriptor()),
            activated: true,
            name: name.to_string(),
            descriptor_id: None,
            sample_rate: Self::ENGINE_OWNED_COMMAND_FIXTURE_SAMPLE_RATE,
            params_ext: ptr::null(),
            state_ext: ptr::null(),
            gui_ext: ptr::null(),
            latency_ext: ptr::null(),
            tail_ext: ptr::null(),
            host_state: Box::new(HostCallbackState::default()),
            gui_open: false,
            editor_resizer: None,
            editor_window: None,
            #[cfg(unix)]
            run_loop_registration: None,
            processing: Arc::new(ProcessingGate::fixture_already_processing()),
            transport_scratch: Box::new(empty_transport_event()),
            has_transport: false,
            steady_time: 0,
            tail_mode_reported: false,
            process_refused: false,
            processing_start_refused: false,
            start_refusal_signalled: false,
            process_refusal_reported: false,
            published_out_of_service: None,
            audio: AudioBusLayout::portless(),
            is_instrument: false,
            accepts_note_events: true,
            note_port: ClapNotePort::default(),
            withheld_midi: 0,
            withheld_midi_reported: false,
            editor_content_scale: crate::traits::DEFAULT_EDITOR_CONTENT_SCALE,
            midi_scratch: Vec::with_capacity(MAX_MIDI_EVENTS_PER_BLOCK),
            parameter_scratch: Vec::with_capacity(MAX_PARAMETER_EVENTS),
            held_host_writes: HeldHostWrites::new(MAX_PARAMETER_EVENTS),
            offline: false,
            event_order_scratch: event_order_scratch(),
            parameter_events: Arc::new(PluginParameterEventQueue::default()),
            command_fixture: Some(EngineOwnedCommandFixture {
                state,
                has_gui,
                editor_resizable: has_gui,
                parameters: Vec::new(),
                latency_samples: 0,
                gui_lifecycle_threads: Arc::new(Mutex::new(Vec::new())),
                editor_support_threads: Arc::new(Mutex::new(Vec::new())),
                teardown_observer: None,
                notifier_install_observer: None,
                latency_read_observer: None,
                vendor_call_observer: None,
            }),
            _module: None,
        }
    }

    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn install_engine_owned_command_fixture_callback_witness(
        &mut self,
    ) -> Arc<Mutex<Vec<std::thread::ThreadId>>> {
        callback_witness::install(self)
    }

    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn request_engine_owned_command_fixture_callback(&self) -> bool {
        assert!(self.command_fixture.is_some() && !self._host.host_data.is_null());
        let Some(request_callback) = self._host.request_callback else {
            return false;
        };

        // SAFETY: the borrowed wrapper keeps the descriptor and its host data live.
        unsafe { request_callback(&*self._host) };
        true
    }

    /// Leave the fixture at the processing state of a freshly activated plugin.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn reset_engine_owned_command_fixture_processing(&mut self) {
        assert!(self.command_fixture.is_some());
        let processing = Arc::new(ProcessingGate::default());
        processing.request_start();
        self.processing = processing;
    }

    /// Install a per-instance CLAP ABI witness for parameter output.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn install_engine_owned_flush_witness(
        &mut self,
    ) -> Arc<[std::sync::atomic::AtomicUsize; 7]> {
        flush_witness::install(self)
    }

    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn request_engine_owned_flush_witness(&self) {
        flush_witness::request(self);
    }

    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn mark_engine_owned_flush_witness_thread(label: usize) {
        flush_witness::mark_thread(label);
    }

    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn activate_engine_owned_flush_witness(&mut self) -> bool {
        flush_witness::enable_activation(self)
    }

    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn restart_engine_owned_flush_witness(&self) {
        flush_witness::restart(self);
    }

    /// The log every editor lifecycle call on this fixture writes its thread to.
    ///
    /// Handed out as a handle rather than read back through the runtime,
    /// because by the time a host has one the plugin is behind an access seam a
    /// test cannot reach around.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn engine_owned_command_fixture_gui_threads(
        &self,
    ) -> Option<Arc<Mutex<Vec<std::thread::ThreadId>>>> {
        self.command_fixture
            .as_ref()
            .map(|fixture| Arc::clone(&fixture.gui_lifecycle_threads))
    }

    /// The log every editor-support ask on this fixture writes its thread to.
    /// Handed out as a handle for the same reason the lifecycle log is.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn engine_owned_command_fixture_editor_support_threads(
        &self,
    ) -> Option<Arc<Mutex<Vec<std::thread::ThreadId>>>> {
        self.command_fixture
            .as_ref()
            .map(|fixture| Arc::clone(&fixture.editor_support_threads))
    }

    /// Stage the values the fixture reports from `get_parameters`.
    ///
    /// Stands in for a plugin-side parameter change: the plugin's own editor
    /// moved a control, so the plugin's current values no longer match anything
    /// the host wrote.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn set_engine_owned_command_fixture_parameters(
        &mut self,
        parameters: Vec<PluginParameter>,
    ) {
        if let Some(fixture) = self.command_fixture.as_mut() {
            fixture.parameters = parameters;
        }
    }

    /// Stage the rate this fixture reports as its activation rate.
    ///
    /// The constructor's default already matches the engine fixture, so a
    /// test calls this only to create a deliberate mismatch — a runtime
    /// activated at a rate other than the engine's own, to exercise the
    /// registration guard that parks it.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn set_engine_owned_command_fixture_sample_rate(&mut self, sample_rate: f64) {
        self.sample_rate = sample_rate;
    }

    /// Stage the latency the fixture declares, in frames of the rate it was
    /// activated with.
    ///
    /// Stands in for a plugin with a lookahead or an FFT window. A host has to
    /// compensate that figure across every route the instance sits on, and no
    /// fixture could otherwise report one — there is no latency extension
    /// behind a fixture to read.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn set_engine_owned_command_fixture_latency_samples(&mut self, latency_samples: u32) {
        if let Some(fixture) = self.command_fixture.as_mut() {
            fixture.latency_samples = latency_samples;
        }
    }

    /// Stage the answer the fixture's open editor gives to a host-chosen size.
    ///
    /// Stands in for a fixed-layout editor, which is the arm no fixture could
    /// otherwise reach: `open_gui` refuses a fixture with no GUI, so a host
    /// driving the open path end to end could only ever see the resizable
    /// answer, and a window told the wrong thing gives every fixed editor a
    /// draggable frame the plugin will refuse.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn set_engine_owned_command_fixture_editor_resizable(&mut self, editor_resizable: bool) {
        if let Some(fixture) = self.command_fixture.as_mut() {
            fixture.editor_resizable = editor_resizable;
        }
    }

    /// Be told the moment this fixture is torn down.
    ///
    /// Stands in for the plugin's own `deactivate`/`destroy`/`deinit`, which is
    /// where a host pays for dropping a runtime in the wrong place: those calls
    /// run on the dropping thread, take as long as the plugin takes, and a host
    /// that makes them inside a lock another thread needs has hung that thread
    /// for the duration. The observer runs at the top of the teardown, so it can
    /// read what the dropping thread still holds.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn observe_engine_owned_command_fixture_teardown(
        &mut self,
        observe: Box<dyn Fn() + Send + Sync>,
    ) {
        if let Some(fixture) = self.command_fixture.as_mut() {
            fixture.teardown_observer = Some(observe);
        }
    }

    /// Be told the moment this fixture's host-request wake is installed.
    ///
    /// The install crosses the host's access seam, which waits on the control
    /// gate an open editor holds and then on the audio thread's own claim. A
    /// host that installs under a lock the rest of the app takes has parked
    /// everything behind that wait, and no other answer of this wrapper's shows
    /// it — so the observer runs during the install, where it can read what the
    /// installing thread still holds.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn observe_engine_owned_command_fixture_notifier_install(
        &mut self,
        observe: Box<dyn Fn() + Send + Sync>,
    ) {
        if let Some(fixture) = self.command_fixture.as_mut() {
            fixture.notifier_install_observer = Some(observe);
        }
    }

    /// Be told — and held up, if the observer blocks — when this fixture's
    /// `latency_samples()` is read while active.
    ///
    /// A real plugin's `clap_plugin_latency.get` is vendor code of unbounded
    /// duration; an observer that waits on a channel is how a host test holds a
    /// read inside the getter and checks whether a shared lock is still free.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn observe_engine_owned_command_fixture_latency_read(
        &mut self,
        observe: Box<dyn Fn() + Send + Sync>,
    ) {
        if let Some(fixture) = self.command_fixture.as_mut() {
            fixture.latency_read_observer = Some(observe);
        }
    }

    /// Be told — and held up, if the observer blocks — every time this
    /// fixture's `set_parameter`, `get_parameters`, `get_state`, `set_state`,
    /// `open_gui` or `close_gui` runs.
    ///
    /// Each of those is a vendor call of unbounded duration in a real plugin,
    /// and a fixture has no plugin to be slow; an observer that waits on a
    /// channel is how a downstream host test keeps one inside the plugin while
    /// it checks what else still runs.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn observe_engine_owned_command_fixture_vendor_calls(
        &mut self,
        observe: Box<dyn Fn() + Send + Sync>,
    ) {
        if let Some(fixture) = self.command_fixture.as_mut() {
            fixture.vendor_call_observer = Some(observe);
        }
    }

    /// Leave a fixture unactivated, as a plugin whose `activate` failed is.
    ///
    /// A fixture has no plugin to fail an activation, and a host cannot make one
    /// fail from outside: the wrapper activates during construction. This is the
    /// only way a downstream host can drive the path that refuses to register an
    /// unactivated runtime with the engine.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn deactivate_engine_owned_command_fixture(&mut self) {
        if self.command_fixture.is_some() {
            self.activated = false;
        }
    }

    /// The host callback state a fixture's plugin would call into.
    ///
    /// Stands in for the plugin raising a host callback: a crate that hosts this
    /// fixture can arm `request_flush` or `rescan` exactly as a real plugin
    /// does, and read the flag back to prove a follow-up consumed it. Without
    /// it a downstream watcher's follow-up has no way to be driven at all, and
    /// its only test would be that nothing happens.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn engine_owned_command_fixture_host_state(&self) -> &HostCallbackState {
        &self.host_state
    }

    /// Latch a process failure on a fixture, exactly as the audio thread does:
    /// the wrapper's own flag, and the process-wide hint that wakes the control
    /// path. A fixture has no plugin to fail a real block, so this is the only
    /// way a downstream host can drive the visit that reports one.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn latch_engine_owned_command_fixture_process_refusal(&mut self) {
        self.latch_process_refusal();
    }

    /// Latch a refused start of processing on a fixture, exactly as the audio
    /// thread does: the wrapper's own flag, and the process-wide service hint.
    /// A fixture has no plugin to refuse `start_processing`, so this is the only
    /// way a downstream host can drive the visit that publishes it.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn latch_engine_owned_command_fixture_processing_start_refusal(&mut self) {
        // A refusal stands while the host wants processing and the plugin is not
        // in it, so the gate is left in exactly that state.
        self.processing.request_start();
        self.processing.mark_stopped();
        if !self.start_refusal_signalled {
            self.start_refusal_signalled = true;
            self.processing_start_refused = true;
            signal_pending_service_change();
        }
    }

    /// Whether the recorded failure has already been said out loud. Read back to
    /// prove the visit reported it, and reported it once.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn engine_owned_command_fixture_refusal_reported(&self) -> bool {
        self.process_refusal_reported
    }
}
