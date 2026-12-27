//! Latency, tail and main-thread callback service.

use super::support::*;
use super::*;

// ── Latency query + change notification (PH-4) ──────────────────────

// Latency the stub plugin reports on its next `get`. Serialised by the lock
// below because Rust runs tests in parallel and this static is shared.

#[test]
fn read_latency_ext_is_zero_without_the_extension_and_the_reported_value_with_it() {
    let _guard = LATENCY_TEST_LOCK.lock().unwrap();
    let plugin = stub_plugin_ptr();

    // Before wiring: no latency extension queried -> host sees 0.
    // SAFETY: a null extension and the live leaked stub instance.
    assert_eq!(unsafe { read_latency_ext(ptr::null(), plugin) }, 0);

    // After wiring: query the extension the stub advertises, then read it.
    // SAFETY: `plugin` is a leaked boxed stub, live for the test process.
    let plugin_ref = unsafe { &*plugin };
    // SAFETY: the live stub instance, and the struct CLAP defines for the id.
    let ext = unsafe {
        ClapWrapper::query_extension::<clap_plugin_latency>(plugin_ref, CLAP_EXT_LATENCY)
    };
    assert!(!ext.is_null(), "stub advertises CLAP_EXT_LATENCY");

    STUB_LATENCY.store(0, Ordering::Relaxed);
    // SAFETY: the stub's static latency extension and its live instance.
    assert_eq!(unsafe { read_latency_ext(ext, plugin) }, 0);
    STUB_LATENCY.store(512, Ordering::Relaxed);
    // SAFETY: the stub's static latency extension and its live instance.
    assert_eq!(unsafe { read_latency_ext(ext, plugin) }, 512);
}

#[test]
fn latency_samples_reflects_the_active_plugin_and_zero_when_inactive() {
    let _guard = LATENCY_TEST_LOCK.lock().unwrap();
    STUB_LATENCY.store(128, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(stub_plugin_ptr());

    assert_eq!(wrapper.latency_samples(), 128);
    wrapper.activated = false;
    assert_eq!(
        wrapper.latency_samples(),
        0,
        "inactive plugin reports no latency"
    );
}

#[test]
fn poll_latency_change_requeries_only_after_the_plugin_flags_a_change() {
    let _guard = LATENCY_TEST_LOCK.lock().unwrap();
    STUB_LATENCY.store(64, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(stub_plugin_ptr());

    // No change flagged -> no re-query, no reactivation.
    assert_eq!(wrapper.poll_latency_change().unwrap(), None);
    assert_eq!(wrapper.latency_samples(), 64);

    // Plugin reports a latency change (as clap_host_latency.changed would),
    // then the reported latency moves.
    wrapper.host_callback_state().mark_latency_dirty();
    STUB_LATENCY.store(1024, Ordering::Relaxed);
    assert_eq!(
        wrapper.poll_latency_change().unwrap(),
        Some(1024),
        "a flagged change reactivates and re-reads the new latency"
    );

    // Flag consumed -> the next poll is a no-op.
    assert_eq!(wrapper.poll_latency_change().unwrap(), None);
}

/// The `[thread-safe]` route: a restart recorded through the wait-free
/// entry — no channel wake, only the flag and the hint — must be serviced
/// by the same poll a channel wake feeds. Deleting the notify here is not
/// the fix; this is the serviceability half of #3745.
#[test]
fn a_thread_safe_restart_recorded_without_a_wake_is_still_serviced_by_the_poll() {
    let _guard = LATENCY_TEST_LOCK.lock().unwrap();
    let _hint_guard = crate::clap_host::LATENCY_REQUERY_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    STUB_LATENCY.store(512, Ordering::Relaxed);
    crate::clap_host::take_pending_latency_requery_signal();
    let mut wrapper = stub_wrapper(stub_plugin_ptr());

    wrapper.host_state.flag_latency_requery();

    assert!(
        crate::clap_host::take_pending_latency_requery_signal(),
        "the wait-free hint is raised for the control path"
    );
    assert_eq!(
        wrapper.poll_latency_change().expect("the re-query runs"),
        Some(512),
        "the recorded restart is serviced: latency is re-read"
    );
    assert!(
        !wrapper.host_state.take_latency_dirty(),
        "the flag the restart left behind is consumed by servicing it"
    );
}

// ── on_main_thread servicing (#3746) ───────────────────────────────────

/// The issue's own repro: a plugin raises `request_callback` — twice, to
/// prove coalescing — and a control visit services the ask. The callback
/// used to be a no-op, so the counter stayed at zero forever and the
/// plugin's deferred main-thread work never completed.
#[test]
fn a_request_callback_ask_reaches_on_main_thread_once_per_service() {
    let _guard = MAIN_THREAD_CALLBACK_TEST_LOCK.lock().unwrap();
    // The callback raises the process-wide hint, which other tests assert.
    let _signal_guard = crate::clap_host::MAIN_THREAD_CALLBACK_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    MAIN_THREAD_CALLBACKS.store(0, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(main_thread_stub_plugin_ptr());
    pin_host_state(&mut wrapper);

    // Through the descriptor, the only route a real plugin has.
    let request_callback = wrapper
        ._host
        .request_callback
        .expect("the host descriptor installs request_callback");
    // SAFETY: the descriptor's own callback, called with that live boxed
    // descriptor, whose `host_data` was pinned to this wrapper's state above.
    unsafe { request_callback(&*wrapper._host) };
    // SAFETY: as above.
    unsafe { request_callback(&*wrapper._host) };

    wrapper.service_main_thread_callback();
    assert_eq!(
        MAIN_THREAD_CALLBACKS.load(Ordering::Relaxed),
        1,
        "a burst of asks coalesces into one on_main_thread call"
    );

    // Nothing left pending: a second visit with no ask behind it is a
    // no-op, so one restart cannot loop.
    wrapper.service_main_thread_callback();
    assert_eq!(MAIN_THREAD_CALLBACKS.load(Ordering::Relaxed), 1);

    // A fresh ask is recorded and serviced in its turn.
    // SAFETY: as above — the live, pinned host descriptor.
    unsafe { request_callback(&*wrapper._host) };
    wrapper.service_main_thread_callback();
    assert_eq!(MAIN_THREAD_CALLBACKS.load(Ordering::Relaxed), 2);
}

/// A service visit with no ask behind it must not call the plugin: the
/// carrier drains on schedule, and the plugin's `on_main_thread` is
/// contract work it is owed only for the asks it raised.
#[test]
fn a_service_visit_with_no_pending_ask_does_not_call_the_plugin() {
    let _guard = MAIN_THREAD_CALLBACK_TEST_LOCK.lock().unwrap();
    MAIN_THREAD_CALLBACKS.store(0, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(main_thread_stub_plugin_ptr());

    wrapper.service_main_thread_callback();

    assert_eq!(
        MAIN_THREAD_CALLBACKS.load(Ordering::Relaxed),
        0,
        "nothing was asked for, so nothing ran"
    );
}

#[test]
fn poll_latency_change_swallows_a_flag_its_own_reactivation_provoked() {
    let _guard = LATENCY_TEST_LOCK.lock().unwrap();
    STUB_LATENCY.store(64, Ordering::Relaxed);

    // A plugin that re-flags from inside activate() — without the post-poll
    // clear this schedules an endless reactivate/re-query loop.
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate_reflagging);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);

    REFLAG_TARGET.store(
        (&*wrapper.host_state as *const HostCallbackState) as usize,
        Ordering::Relaxed,
    );
    wrapper.host_callback_state().mark_latency_dirty();
    STUB_LATENCY.store(2048, Ordering::Relaxed);

    assert_eq!(wrapper.poll_latency_change().unwrap(), Some(2048));
    assert_eq!(
        wrapper.poll_latency_change().unwrap(),
        None,
        "the flag activate() re-raised is consumed, not carried into another cycle"
    );

    REFLAG_TARGET.store(0, Ordering::Relaxed);
}

#[test]
fn poll_latency_change_keeps_a_restart_that_landed_during_the_reactivation() {
    let _guard = LATENCY_TEST_LOCK.lock().unwrap();
    STUB_LATENCY.store(64, Ordering::Relaxed);
    RACE_ACTIVATIONS.store(0, Ordering::Relaxed);
    RACE_PENDING_LATENCY.store(900, Ordering::Relaxed);

    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate_racing);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);

    RACE_TARGET.store(
        (&*wrapper.host_state as *const HostCallbackState) as usize,
        Ordering::Relaxed,
    );
    wrapper.host_callback_state().mark_latency_dirty();

    // `request_restart()` is callable from ANY thread, so a second one can
    // land mid-cycle. Clearing the flag after a single pass would report the
    // stale 64 and drop the concurrent change on the floor: the queued wake
    // would read a false flag and never emit.
    assert_eq!(
        wrapper.poll_latency_change().unwrap(),
        Some(900),
        "a restart raised during the reactivation window must still be re-queried"
    );
    assert_eq!(
        wrapper.poll_latency_change().unwrap(),
        None,
        "once settled, the flag is consumed and the next poll is a no-op"
    );

    RACE_TARGET.store(0, Ordering::Relaxed);
}

#[test]
fn latency_ms_converts_at_the_rate_the_plugin_activated_with() {
    let _guard = LATENCY_TEST_LOCK.lock().unwrap();
    STUB_LATENCY.store(2205, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(stub_plugin_ptr());

    // 2205 frames at the 44.1 kHz activation rate is 50 ms — NOT the 45.9375 ms
    // a 48 kHz consumer would compute from the same sample count.
    wrapper.sample_rate = 44_100.0;
    assert_eq!(wrapper.latency_ms(), 50.0);

    // Same plugin, different activation rate -> different milliseconds.
    wrapper.sample_rate = 96_000.0;
    assert_eq!(wrapper.latency_ms(), 2205.0 / 96_000.0 * 1000.0);

    // A nonsense rate cannot produce an infinite compensation value.
    wrapper.sample_rate = 0.0;
    assert_eq!(wrapper.latency_ms(), 0.0);

    // An inactive plugin reports no latency, so no milliseconds either.
    wrapper.sample_rate = 48_000.0;
    wrapper.activated = false;
    assert_eq!(wrapper.latency_ms(), 0.0);
}

#[test]
fn state_load_result_returns_ok_when_clap_load_succeeds() {
    assert!(state_load_result("fixture", true).is_ok());
}

#[test]
fn state_load_result_returns_error_when_clap_load_fails() {
    let refusal = state_load_result("fixture", false).expect_err("load returned false");

    assert!(matches!(&refusal, ClapError::StateLoadFailed { name } if name == "fixture"));
    assert_eq!(
        refusal.to_string(),
        "[CLAP] state.load() failed for fixture"
    );
}

// ── Tail ─────────────────────────────────────────────────────────────

#[test]
fn a_declared_tail_is_what_the_runtime_seam_reports() {
    let _guard = TAIL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    STUB_TAIL.store(4_800, Ordering::Relaxed);
    let wrapper = stub_wrapper(tail_plugin_ptr());

    assert_eq!(HostedPluginRuntime::tail_samples(&wrapper), 4_800);
}

/// CLAP's own answer for a plugin that does not implement `clap.tail`: no
/// tail. Not an infinite one, which is what the top of the range means.
#[test]
fn a_plugin_without_the_tail_extension_reports_no_tail() {
    let wrapper = stub_wrapper(stub_plugin_ptr());

    assert_eq!(wrapper.tail_samples(), 0);
}

#[test]
fn a_flagged_tail_change_answers_the_value_the_plugin_reports_now() {
    let _guard = TAIL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // `mark_tail_dirty` raises the process-wide tail hint, which the
    // host-callback tests read back as read-and-clear.
    let _hint_guard = crate::clap_host::TAIL_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    STUB_TAIL.store(1_000, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(tail_plugin_ptr());

    assert_eq!(
        wrapper.take_tail_change(),
        None,
        "nothing was flagged, so nothing is pending"
    );

    // What `clap_host_tail.changed` does from the plugin's audio thread.
    wrapper.host_state.mark_tail_dirty();
    STUB_TAIL.store(96_000, Ordering::Relaxed);

    assert_eq!(
        HostedPluginRuntime::take_tail_change(&mut wrapper),
        Some(96_000),
        "the flag is answered by re-reading the plugin, not by a cached value"
    );
    assert_eq!(
        wrapper.take_tail_change(),
        None,
        "one flagged change is answered once"
    );
}

/// The plugin answers `CLAP_PROCESS_TAIL` and still declares frames to
/// drain: that is the state the spec tells the host to keep processing, and
/// it clears the moment the plugin stops claiming tail mode — `CONTINUE` is
/// its word that the tail question is settled, whatever the declared tail
/// says.
#[test]
fn a_tail_status_surfaces_while_it_lasts_and_clears_when_the_plugin_retracts_it() {
    let (_status, _tail) = lock_status_and_tail();
    STUB_TAIL.store(4_800, Ordering::Relaxed);
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_TAIL, Ordering::Relaxed);
    let mut wrapper = stub_wrapper_over(stereo_layout(), tail_status_plugin_ptr());
    assert!(
        !HostedPluginRuntime::is_tail_active(&wrapper),
        "nothing has been processed yet, so nothing claims a tail"
    );

    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert!(HostedPluginRuntime::is_tail_active(&wrapper));
    assert_eq!(wrapper.tail_samples(), 4_800);

    STUB_PROCESS_STATUS.store(CLAP_PROCESS_CONTINUE, Ordering::Relaxed);
    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert!(
        !HostedPluginRuntime::is_tail_active(&wrapper),
        "a status that is not CLAP_PROCESS_TAIL ends tail mode"
    );
}

/// `CONTINUE`, `CONTINUE_IF_NOT_QUIET` and `SLEEP` each answer the tail
/// question with "nothing to defer to", whatever the extension declares.
#[test]
fn the_other_success_statuses_never_surface_a_tail() {
    let (_status, _tail) = lock_status_and_tail();
    STUB_TAIL.store(4_800, Ordering::Relaxed);
    for status in [
        CLAP_PROCESS_CONTINUE,
        CLAP_PROCESS_CONTINUE_IF_NOT_QUIET,
        CLAP_PROCESS_SLEEP,
    ] {
        STUB_PROCESS_STATUS.store(status, Ordering::Relaxed);
        let mut wrapper = stub_wrapper_over(stereo_layout(), tail_status_plugin_ptr());

        process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

        assert!(
            !HostedPluginRuntime::is_tail_active(&wrapper),
            "status {status} is not a tail claim and must not surface one"
        );
    }
}

/// The spec keeps the host processing "while the tail is non-zero": a
/// `CLAP_PROCESS_TAIL` answer over a declaration that has decayed to zero
/// is a tail that is done, not one to schedule.
#[test]
fn a_tail_status_over_a_zero_declaration_is_not_active() {
    let (_status, _tail) = lock_status_and_tail();
    STUB_TAIL.store(0, Ordering::Relaxed);
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_TAIL, Ordering::Relaxed);
    let mut wrapper = stub_wrapper_over(stereo_layout(), tail_status_plugin_ptr());

    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert!(
        !HostedPluginRuntime::is_tail_active(&wrapper),
        "the plugin claims tail mode but declares nothing left to drain"
    );
}

/// A plugin that left the processing state has no tail: the gate stop is
/// what `deactivate` waits for, and the observation reads it rather than
/// trusting a status from a block that will never come.
#[test]
fn leaving_the_processing_state_clears_the_tail_activity() {
    let (_status, _tail) = lock_status_and_tail();
    STUB_TAIL.store(4_800, Ordering::Relaxed);
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_TAIL, Ordering::Relaxed);
    let mut wrapper = stub_wrapper_over(stereo_layout(), tail_status_plugin_ptr());
    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);
    assert!(HostedPluginRuntime::is_tail_active(&wrapper));

    // The stop the control path requests is performed by the next block's
    // state sync — which is therefore also the last process call.
    wrapper.processing.request_stop();
    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert!(
        !HostedPluginRuntime::is_tail_active(&wrapper),
        "a plugin out of the processing state is not draining anything"
    );
}

/// CLAP defines the error as output the host must discard — it is a failure,
/// not a word about the tail — so the last successful observation stands
/// until a successful status revises it.
#[test]
fn a_failed_block_leaves_the_last_tail_observation_standing() {
    let (_status, _tail) = lock_status_and_tail();
    STUB_TAIL.store(4_800, Ordering::Relaxed);
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_TAIL, Ordering::Relaxed);
    let mut wrapper = stub_wrapper_over(stereo_layout(), tail_status_plugin_ptr());
    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);
    assert!(HostedPluginRuntime::is_tail_active(&wrapper));

    STUB_PROCESS_STATUS.store(CLAP_PROCESS_ERROR, Ordering::Relaxed);
    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert!(
        HostedPluginRuntime::is_tail_active(&wrapper),
        "an error block reports nothing about the tail; the last \
             successful status still governs"
    );
}

/// The portless path reads the status for its output events; a note
/// processor that reports a tail there is surfaced the same way.
#[test]
fn a_portless_plugin_that_reports_a_tail_is_surfaced_too() {
    let (_status, _tail) = lock_status_and_tail();
    STUB_TAIL.store(4_800, Ordering::Relaxed);
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_TAIL, Ordering::Relaxed);
    let mut wrapper = stub_wrapper_over(AudioBusLayout::portless(), tail_status_plugin_ptr());

    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert!(
        HostedPluginRuntime::is_tail_active(&wrapper),
        "the portless process path reads the status too"
    );
}
