//! Base in-memory CLAP wrapper, layout and block-driving fixtures.

use super::*;

pub(crate) fn process_events(
    wrapper: &mut ClapWrapper,
    notes: &[HostMidiEvent],
    updates: &[HostParameterUpdate],
) {
    let silence = [0.0f32; 256];
    let mut out_l = [0.0f32; 256];
    let mut out_r = [0.0f32; 256];
    let inputs: [&[f32]; 2] = [&silence, &silence];
    let mut outputs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
    wrapper.process_with_midi_and_parameters(&inputs, &mut outputs, 256, notes, updates);
}

/// A leaked stub `clap_plugin` that advertises CLAP_EXT_LATENCY and supports
/// the activate/deactivate lifecycle. Leaked so the pointer outlives the test.
pub(crate) fn stub_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

pub(crate) fn stub_wrapper(plugin: *const clap_plugin) -> ClapWrapper {
    stub_wrapper_over(stub_audio_layout(), plugin)
}

/// The layout a stub wrapper processes with, overridable per test.
pub(crate) fn stub_wrapper_over(audio: AudioBusLayout, plugin: *const clap_plugin) -> ClapWrapper {
    // SAFETY: every caller passes a leaked, boxed stub `clap_plugin`, live for
    // the rest of the test process.
    let plugin_ref = unsafe { &*plugin };
    // SAFETY: a sound stub instance and the struct CLAP defines for the id.
    let latency_ext = unsafe {
        ClapWrapper::query_extension::<clap_plugin_latency>(plugin_ref, CLAP_EXT_LATENCY)
    };
    // Queried the same way the loader does, so a stub that declares
    // `clap.tail` is hosted exactly as a real plugin declaring it would be.
    // SAFETY: as above — the live stub instance, matching `T` for the id.
    let tail_ext =
        unsafe { ClapWrapper::query_extension::<clap_plugin_tail>(plugin_ref, CLAP_EXT_TAIL) };
    // Mirrors what a successful load leaves behind: activated, and asking to
    // process as soon as the audio thread next runs the plugin.
    let processing = Arc::new(ProcessingGate::default());
    processing.request_start();
    ClapWrapper {
        plugin,
        _host: Box::new(create_host_descriptor()),
        activated: true,
        name: "stub".to_string(),
        descriptor_id: None,
        sample_rate: 48_000.0,
        params_ext: ptr::null(),
        state_ext: ptr::null(),
        gui_ext: ptr::null(),
        latency_ext,
        tail_ext,
        host_state: Box::new(HostCallbackState::default()),
        gui_open: false,
        editor_resizer: None,
        editor_window: None,
        #[cfg(unix)]
        run_loop_registration: None,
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
        // Derived from the stub's own descriptor, the way the loader
        // derives it, so a stub declaring `instrument` is hosted exactly as
        // a real plugin declaring it would be.
        // SAFETY: `plugin` is the live stub instance; its `desc` is null or a
        // leaked stub descriptor.
        is_instrument: unsafe { descriptor_declares_instrument(plugin) },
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
        #[cfg(feature = "engine-owned-command-fixture")]
        command_fixture: None,
        _module: None,
    }
}

/// The stubs used by the transport and processing-state tests declare no
/// audio-ports extension, which loads as portless.
pub(crate) fn stub_audio_layout() -> AudioBusLayout {
    AudioBusLayout::portless()
}

/// A stub that counts its processing transitions and records the transport
/// it was handed, so a test can tell which thread drove each transition.
pub(crate) fn counting_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_counting);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

pub(crate) fn reset_processing_counters() {
    STUB_START_CALLS.store(0, Ordering::Relaxed);
    STUB_STOP_CALLS.store(0, Ordering::Relaxed);
    *CAPTURED_TRANSPORT.lock().unwrap() = None;
    *START_CALLER_THREAD.lock().unwrap() = None;
    *STOP_CALLER_THREAD.lock().unwrap() = None;
}

/// Drive one block through the RT entry point the audio thread uses.
pub(crate) fn process_one_block(wrapper: &mut ClapWrapper) {
    let left = [0.0f32; 8];
    let right = [0.0f32; 8];
    let mut out_l = [0.0f32; 8];
    let mut out_r = [0.0f32; 8];
    let inputs: [&[f32]; 2] = [&left, &right];
    let mut outputs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
    wrapper.process(&inputs, &mut outputs, 8);
}

pub(crate) fn process_stereo_block(wrapper: &mut ClapWrapper, left: f32, right: f32) -> (f32, f32) {
    let input_left = [left; 8];
    let input_right = [right; 8];
    let mut out_left = [0.0f32; 8];
    let mut out_right = [0.0f32; 8];
    let inputs: [&[f32]; 2] = [&input_left, &input_right];
    let mut outputs: [&mut [f32]; 2] = [&mut out_left, &mut out_right];
    wrapper.process(&inputs, &mut outputs, 8);
    (out_left[3], out_right[3])
}

/// Drive one block carrying `updates` through the entry point the engine
/// uses for automation.
pub(crate) fn process_one_block_with_updates(
    wrapper: &mut ClapWrapper,
    updates: &[HostParameterUpdate],
) {
    let left = [0.0f32; 8];
    let right = [0.0f32; 8];
    let mut out_l = [0.0f32; 8];
    let mut out_r = [0.0f32; 8];
    let inputs: [&[f32]; 2] = [&left, &right];
    let mut outputs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
    wrapper.process_with_parameter_updates(&inputs, &mut outputs, 8, updates);
}

/// The held-write stubs' lock, then the service hint a refused start raises.
pub(crate) fn held_write_test_guard() -> [std::sync::MutexGuard<'static, ()>; 2] {
    let emit = EMIT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    [emit, service_change_hint_test_guard()]
}

pub(crate) fn write(param_id: u32, sample_offset: u32, value: f64) -> HostParameterUpdate {
    HostParameterUpdate {
        param_id,
        value,
        sample_offset,
    }
}

pub(crate) fn stereo_layout() -> AudioBusLayout {
    AudioBusLayout::declared(&[2], &[2]).expect("stereo layout builds")
}

pub(crate) fn both_layouts() -> [AudioBusLayout; 2] {
    [stereo_layout(), AudioBusLayout::portless()]
}

pub(crate) fn refusal_hint_guard() -> std::sync::MutexGuard<'static, ()> {
    PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// What the plugin is handed by one block that carries `updates`.
pub(crate) fn handed(
    wrapper: &mut ClapWrapper,
    updates: &[HostParameterUpdate],
) -> Vec<(u32, u32, f64)> {
    process_one_block_with_updates(wrapper, updates);
    received_parameter_values()
}
