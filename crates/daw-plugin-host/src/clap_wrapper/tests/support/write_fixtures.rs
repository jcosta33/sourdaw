//! Emitted parameter events, echo suppression and held host-write fixtures.

use super::*;

pub(crate) static FAILS_PROCESS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// A value this plugin cannot process: any block carrying it fails.
pub(crate) const POISON: f64 = 0.666;

pub(crate) static POISONED_CALLS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

/// Whether the block's input list sets any parameter to [`POISON`].
///
/// # Safety
/// `process` is the live struct the host handed this call.
pub(crate) unsafe fn carries_poison(process: *const clap_process) -> bool {
    // SAFETY: live, by this function's contract.
    let in_events = unsafe { (*process).in_events };
    // SAFETY: and so is the input list inside it.
    let events = unsafe { &*in_events };
    let (Some(size), Some(get)) = (events.size, events.get) else {
        return false;
    };
    // SAFETY: the list's own `size`, on the live list.
    (0..unsafe { size(events) }).any(|index| {
        // SAFETY: the list's own `get`, with `index < size`.
        let header = unsafe { get(events, index) };
        // SAFETY: a non-null header the list returned is live for the call.
        if header.is_null() || unsafe { (*header).type_ } != CLAP_EVENT_PARAM_VALUE {
            return false;
        }
        // SAFETY: a PARAM_VALUE header heads a `clap_event_param_value`.
        let event = unsafe { &*(header as *const clap_event_param_value) };
        event.value == POISON
    })
}

/// Fail while asked to, or when handed [`POISON`], reporting the staged
/// events first; otherwise log every parameter value read off the input
/// list.
pub(crate) unsafe extern "C" fn stub_process_failing_or_recording(
    plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    // SAFETY: this function's own `process` argument.
    let poisoned = unsafe { carries_poison(process) };
    if poisoned {
        POISONED_CALLS.fetch_add(1, Ordering::Relaxed);
    }
    if poisoned || FAILS_PROCESS.load(Ordering::Relaxed) {
        // SAFETY: the host hands a live process struct.
        let out_events = unsafe { (*process).out_events };
        // SAFETY: the host's live output list for this `process` call.
        unsafe { emit_staged_events(out_events) };
        return CLAP_PROCESS_ERROR;
    }
    stage_emitted_events(Vec::new());
    // SAFETY: this function's own arguments, handed on unchanged.
    unsafe { stub_process_recording_and_echoing_values(plugin, process) }
}

/// The last value of each parameter across the first successful block and
/// the one after it, which carries the writes of one failed block of
/// `failed`, under both `process` paths.
pub(crate) fn delivered_after_a_failed_block(
    failed: &[HostParameterUpdate],
    reported_during_failure: &[PluginParameterEvent],
    next: &[HostParameterUpdate],
) -> Vec<Vec<(u32, f64)>> {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    [stereo_layout(), AudioBusLayout::portless()]
        .into_iter()
        .map(|layout| {
            // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers,
            // for which all-zero bytes are null and `None`.
            let mut plugin: clap_plugin = unsafe { mem::zeroed() };
            plugin.get_extension = Some(stub_get_extension);
            plugin.activate = Some(stub_activate);
            plugin.deactivate = Some(stub_deactivate);
            plugin.start_processing = Some(stub_start_processing);
            plugin.stop_processing = Some(stub_stop_processing);
            plugin.process = Some(stub_process_failing_or_recording);
            let mut wrapper = stub_wrapper_over(layout, Box::into_raw(Box::new(plugin)));
            received_parameter_values();
            stage_emitted_events(reported_during_failure.to_vec());

            failed_block(&mut wrapper, failed);
            process_one_block_with_updates(&mut wrapper, next);
            process_one_block_with_updates(&mut wrapper, &[]);

            let last: std::collections::BTreeMap<u32, f64> = received_parameter_values()
                .into_iter()
                .map(|(_, param_id, value)| (param_id, value))
                .collect();
            last.into_iter().collect()
        })
        .collect()
}

/// A plugin with audio ports whose `process` fails while [`FAILS_PROCESS`]
/// is set, with nothing staged for it to report.
pub(crate) fn failing_recording_wrapper() -> ClapWrapper {
    failing_recording_wrapper_over(stub_audio_layout())
}

pub(crate) fn failing_recording_wrapper_over(layout: AudioBusLayout) -> ClapWrapper {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_failing_or_recording);
    received_parameter_values();
    stage_emitted_events(Vec::new());
    stub_wrapper_over(layout, Box::into_raw(Box::new(plugin)))
}

pub(crate) fn failed_block(wrapper: &mut ClapWrapper, updates: &[HostParameterUpdate]) {
    FAILS_PROCESS.store(true, Ordering::Relaxed);
    process_one_block_with_updates(wrapper, updates);
    FAILS_PROCESS.store(false, Ordering::Relaxed);
}

pub(crate) fn long_block(wrapper: &mut ClapWrapper, updates: &[HostParameterUpdate]) {
    let silence = [0.0f32; 128];
    let (mut left, mut right) = ([0.0f32; 128], [0.0f32; 128]);
    wrapper.process_with_parameter_updates(
        &[&silence, &silence],
        &mut [&mut left, &mut right],
        128,
        updates,
    );
}

/// Of the ten writes for ids 54 to 63 that did not fit a block, all but
/// id 60 reached the plugin.
pub(crate) fn assert_the_nine_others_and_not_60_were_delivered() {
    let delivered: std::collections::BTreeSet<u32> = received_parameter_values()
        .into_iter()
        .map(|(_, param_id, _)| param_id)
        .filter(|param_id| (54..64).contains(param_id))
        .collect();
    assert_eq!(
        delivered.into_iter().collect::<Vec<_>>(),
        [54, 55, 56, 57, 58, 59, 61, 62, 63]
    );
}

/// The values delivered and captured after one failed block writing
/// `failed` in which the plugin reported `reported` for parameter 5.
pub(crate) fn after_a_failed_block_reporting(
    layout: AudioBusLayout,
    failed: &[HostParameterUpdate],
    reported: &[f64],
) -> (Vec<(u32, u32, f64)>, Vec<PluginParameterEvent>) {
    let mut wrapper = failing_recording_wrapper_over(layout);
    stage_emitted_events(
        reported
            .iter()
            .map(|value| PluginParameterEvent::value(5, *value))
            .collect(),
    );
    failed_block(&mut wrapper, failed);
    process_one_block_with_updates(&mut wrapper, &[]);
    process_one_block_with_updates(&mut wrapper, &[]);
    (received_parameter_values(), captured_events(&wrapper))
}

pub(crate) fn assert_one_loss_reported(wrapper: &mut ClapWrapper, count: &str) {
    let reports = wrapper.take_dropped_value_reports();
    assert_eq!(reports.len(), 1, "{reports:?}");
    assert!(reports[0].contains(count), "{reports:?}");
    assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
}

pub(crate) static REFUSES_ACTIVATE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

pub(crate) unsafe extern "C" fn stub_activate_refusable(
    _plugin: *const clap_plugin,
    _sample_rate: f64,
    _min_frames: u32,
    _max_frames: u32,
) -> bool {
    !REFUSES_ACTIVATE.load(Ordering::Relaxed)
}

/// Leave the instance inactive the way a refused reactivation does.
pub(crate) fn switch_off(wrapper: &mut ClapWrapper) {
    // SAFETY: the stub is a leaked box only this wrapper names.
    let plugin = unsafe { &mut *(wrapper.plugin as *mut clap_plugin) };
    plugin.activate = Some(stub_activate_refusable);
    REFUSES_ACTIVATE.store(true, Ordering::Relaxed);
    assert!(wrapper.reactivate_for_latency().is_err());
    REFUSES_ACTIVATE.store(false, Ordering::Relaxed);
    assert!(!wrapper.is_activated());
}

pub(crate) fn switch_on(wrapper: &mut ClapWrapper) {
    wrapper
        .reactivate_for_latency()
        .expect("the stub activates again");
}

pub(crate) static INACTIVE_PLUGIN_CALLS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

pub(crate) unsafe extern "C" fn counted_start_processing(_plugin: *const clap_plugin) -> bool {
    INACTIVE_PLUGIN_CALLS.fetch_add(1, Ordering::Relaxed);
    true
}

pub(crate) unsafe extern "C" fn counted_stop_processing(_plugin: *const clap_plugin) {
    INACTIVE_PLUGIN_CALLS.fetch_add(1, Ordering::Relaxed);
}

pub(crate) unsafe extern "C" fn counted_process(
    _plugin: *const clap_plugin,
    _process: *const clap_process,
) -> i32 {
    INACTIVE_PLUGIN_CALLS.fetch_add(1, Ordering::Relaxed);
    CLAP_PROCESS_ERROR
}
