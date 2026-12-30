//! State-dirty, parameter, extension and tail callback tests.

use super::support::*;
use super::*;

use std::sync::Mutex;

/// Serialises every test that raises the process-wide flush hint, so one
/// test's raise cannot stand in for another's deleted one.
static FLUSH_SIGNAL_TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn mark_dirty_records_the_signal_and_wakes_the_control_path() {
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);

    assert!(!state.take_state_dirty(), "flag starts clear");
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_state_mark_dirty(&host as *const clap_host) };

    assert_eq!(
        requests.lock().expect("request log").as_slice(),
        [PluginHostRequest::StateDirty]
    );
    assert!(state.take_state_dirty(), "the edit is recorded");
    assert!(
        !state.take_state_dirty(),
        "taking the flag clears it, so one edit marks the project dirty once"
    );

    // Clearing must re-arm rather than disarm, or only a session's first
    // plugin edit would ever reach the project.
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_state_mark_dirty(&host as *const clap_host) };
    assert!(
        state.take_state_dirty(),
        "an edit made after the last one was consumed is recorded in its turn"
    );
}

/// The flag is the record and the wake is only a nudge, so a plugin loaded
/// before anything installed a wake must still record its edit rather than
/// panicking on the missing one.
#[test]
fn mark_dirty_records_the_signal_with_no_wake_installed() {
    let state = HostCallbackState::default();
    let host = host_with_state(&state);

    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_state_mark_dirty(&host as *const clap_host) };

    assert!(state.take_state_dirty());
}

/// Legacy descriptors carry a null `host_data`. A resize cannot be applied
/// through one, so it must be refused rather than accepted blind.
#[test]
fn the_gui_and_state_callbacks_tolerate_a_null_host_state() {
    let host = create_host_descriptor();
    assert!(host.host_data.is_null());

    // SAFETY: `host` is a live local descriptor whose `host_data` is null,
    // which `host_state` maps to `None`.
    let accepted = unsafe { host_gui_request_resize(&host as *const clap_host, 640, 480) };
    assert!(!accepted);
    // SAFETY: as above.
    unsafe { host_state_mark_dirty(&host as *const clap_host) };
}

/// The control path can only re-enumerate if the callback records that it
/// must.
#[test]
fn a_rescan_callback_records_the_ask_and_wakes_the_control_path() {
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);

    assert!(!state.take_parameters_rescan(), "flag starts clear");
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_params_rescan(&host as *const clap_host, 0) };

    assert_eq!(
        requests.lock().expect("request log").as_slice(),
        [PluginHostRequest::ParametersRescan]
    );
    assert!(state.take_parameters_rescan());
    assert!(
        !state.take_parameters_rescan(),
        "taking the flag clears it, so one ask re-enumerates once"
    );
}

/// Every CLAP rescan flag is answered by the same full re-enumeration, so a
/// plugin that reports only values must arm the control path exactly as one
/// that reports everything.
#[test]
fn a_rescan_is_recorded_whatever_flags_it_carries() {
    for flags in [0u32, 1, 1 << 3, u32::MAX] {
        let state = HostCallbackState::default();
        let host = host_with_state(&state);

        // SAFETY: `host` is a live local descriptor whose `host_data` points
        // at a `state` that outlives the call.
        unsafe { host_params_rescan(&host as *const clap_host, flags) };

        assert!(state.take_parameters_rescan(), "flags {flags} were ignored");
    }
}

/// A request records its flag and raises the process-wide wake.
#[test]
fn a_flush_request_records_the_ask_without_waking_the_allocating_channel() {
    // The flush hint is process-wide, and every other test here that raises
    // one would otherwise mask a deleted raise in this one.
    let _guard = FLUSH_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);
    crate::parameter_events::take_pending_parameter_flush_signal();

    assert!(!state.take_parameters_flush(), "flag starts clear");
    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    unsafe { host_params_request_flush(&host as *const clap_host) };

    assert!(
        requests.lock().expect("request log").is_empty(),
        "a flush request must not send on the channel, which allocates"
    );
    assert!(
        crate::parameter_events::take_pending_parameter_flush_signal(),
        "the drain thread's wake is the process-wide hint, and nothing else raises it here"
    );
    assert!(state.take_parameters_flush());
    assert!(!state.take_parameters_flush());
}

/// The `[main-thread]` asks keep their channel: their callbacks arrive on a
/// thread CLAP says may allocate, and the follow-up needs to name the
/// instance that made it.
#[test]
fn the_main_thread_asks_still_wake_the_channel() {
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);

    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_params_rescan(&host as *const clap_host, 0) };

    assert_eq!(
        requests.lock().expect("request log").as_slice(),
        [PluginHostRequest::ParametersRescan]
    );
}

/// The two asks are separate flags: a rescan must not be consumed by the
/// flush follow-up, or a parameter list change would be answered by a flush
/// and never re-enumerated.
#[test]
fn the_rescan_and_flush_flags_do_not_consume_each_other() {
    let _guard = FLUSH_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let state = HostCallbackState::default();
    let host = host_with_state(&state);

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    unsafe { host_params_rescan(&host as *const clap_host, 0) };
    // SAFETY: as above.
    unsafe { host_params_request_flush(&host as *const clap_host) };

    assert!(state.take_parameters_flush());
    assert!(
        state.take_parameters_rescan(),
        "the rescan survives the flush being answered"
    );
}

/// The flag is the record and the wake is a nudge, so a plugin whose
/// instance never got one must still record its ask.
#[test]
fn the_params_callbacks_record_with_no_wake_installed() {
    let _guard = FLUSH_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let state = HostCallbackState::default();
    let host = host_with_state(&state);

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    unsafe { host_params_rescan(&host as *const clap_host, 0) };
    // SAFETY: as above.
    unsafe { host_params_request_flush(&host as *const clap_host) };

    assert!(state.take_parameters_rescan());
    assert!(state.take_parameters_flush());
}

#[test]
fn the_params_callbacks_tolerate_a_null_host_state() {
    let _guard = FLUSH_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let host = create_host_descriptor();
    assert!(host.host_data.is_null());

    // SAFETY: `host` is a live local descriptor whose `host_data` is null,
    // which `host_state` maps to `None`.
    unsafe { host_params_rescan(&host as *const clap_host, 0) };
    // SAFETY: as above.
    unsafe { host_params_request_flush(&host as *const clap_host) };
    // SAFETY: `host_params_clear` ignores its arguments.
    unsafe { host_params_clear(&host as *const clap_host, 3, 0) };
}

/// `clear` is deliberately deferred, and "deferred" has to mean it records
/// nothing: a flag no control path drains is a leak that reads, to the next
/// author, like an implemented callback.
#[test]
fn clear_records_nothing_because_it_is_deferred_rather_than_queued() {
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);

    // SAFETY: `host_params_clear` ignores its arguments; `host` is a live local
    // descriptor anyway.
    unsafe { host_params_clear(&host as *const clap_host, 3, u32::MAX) };

    assert!(requests.lock().expect("request log").is_empty());
    assert!(!state.take_parameters_rescan());
    assert!(!state.take_parameters_flush());
    assert!(!state.take_state_dirty());
}

#[test]
fn get_extension_exposes_the_params_extension_with_every_callback_bound() {
    // SAFETY: `host_get_extension` ignores its host argument, and
    // `CLAP_EXT_PARAMS` is a NUL-terminated C string.
    let ptr = unsafe { host_get_extension(std::ptr::null(), CLAP_EXT_PARAMS.as_ptr()) };
    assert!(!ptr.is_null(), "host advertises clap.params");
    // SAFETY: for `clap.params` the host returns `&HOST_PARAMS`, a `'static`
    // `clap_host_params`, and the assert above ruled out null.
    let ext = unsafe { &*(ptr as *const clap_host_params) };
    assert!(ext.rescan.is_some());
    assert!(ext.clear.is_some());
    assert!(ext.request_flush.is_some());
}

#[test]
fn get_extension_exposes_the_latency_extension() {
    // SAFETY: `host_get_extension` ignores its host argument, and
    // `CLAP_EXT_LATENCY` is a NUL-terminated C string.
    let ptr = unsafe { host_get_extension(std::ptr::null(), CLAP_EXT_LATENCY.as_ptr()) };
    assert!(!ptr.is_null(), "host advertises clap.latency");
    // SAFETY: for `clap.latency` the host returns `&HOST_LATENCY`, a `'static`
    // `clap_host_latency`, and the assert above ruled out null.
    let ext = unsafe { &*(ptr as *const clap_host_latency) };
    assert!(ext.changed.is_some());
}

/// A plugin only calls `clap_host_tail.changed` if the host answers the
/// query for `clap.tail`. Without this the tail flag can never be raised, so
/// every tail the host reports is the one read at load and nothing else.
#[test]
fn get_extension_exposes_the_tail_extension() {
    // SAFETY: `host_get_extension` ignores its host argument, and
    // `CLAP_EXT_TAIL` is a NUL-terminated C string.
    let ptr = unsafe { host_get_extension(std::ptr::null(), CLAP_EXT_TAIL.as_ptr()) };
    assert!(!ptr.is_null(), "host advertises clap.tail");
    // SAFETY: for `clap.tail` the host returns `&HOST_TAIL`, a `'static`
    // `clap_host_tail`, and the assert above ruled out null.
    let ext = unsafe { &*(ptr as *const clap_host_tail) };
    assert!(ext.changed.is_some());
}

#[test]
fn a_tail_change_callback_raises_the_flag_the_control_path_reads() {
    let _guard = TAIL_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = HostCallbackState::default();
    let host = host_with_state(&state);

    assert!(
        !state.take_tail_dirty(),
        "nothing is pending before the call"
    );

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    unsafe { host_tail_changed(&host as *const clap_host) };

    assert!(state.take_tail_dirty(), "the callback records the change");
    assert!(
        !state.take_tail_dirty(),
        "the flag is read-and-clear, so one change is answered once"
    );
}

/// The callback is `[audio-thread]`, so the wake it raises has to be the
/// process-wide hint rather than a channel send: a control thread that never
/// learns a tail moved re-reads it only by polling every instance.
#[test]
fn a_tail_change_raises_the_process_wide_hint() {
    // The tail hint is process-wide, and the callback test above raises one
    // too; without this its raise would mask a deleted raise here.
    let _guard = TAIL_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = HostCallbackState::default();
    let host = host_with_state(&state);
    take_pending_tail_change_signal();

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    unsafe { host_tail_changed(&host as *const clap_host) };

    assert!(take_pending_tail_change_signal(), "the hint is raised");
    assert!(
        !take_pending_tail_change_signal(),
        "the hint is read-and-clear"
    );
}
