//! Latency re-query and main-thread callback signaling tests.

use super::support::*;
use super::*;

#[test]
fn latency_changed_callback_sets_the_dirty_flag() {
    let state = HostCallbackState::default();
    let host = host_with_state(&state);

    assert!(!state.take_latency_dirty(), "flag starts clear");
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_latency_changed(&host as *const clap_host) };
    assert!(
        state.take_latency_dirty(),
        "changed() marks the instance dirty"
    );
    assert!(!state.take_latency_dirty(), "take clears the flag");
}

#[test]
fn request_restart_marks_latency_dirty() {
    // The callback raises the process-wide hint as a side effect, so this
    // test must not interleave with the tests that read that hint.
    let _hint_guard = LATENCY_REQUERY_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = HostCallbackState::default();
    let host = host_with_state(&state);

    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_request_restart(&host as *const clap_host) };
    assert!(
        state.take_latency_dirty(),
        "request_restart() marks the instance dirty so latency is re-queried"
    );
}

#[test]
fn latency_changed_callback_wakes_the_installed_notifier_and_restart_does_not() {
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    // The restart leg of this test raises and reads the process-wide hint.
    let _hint_guard = LATENCY_REQUERY_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let wakes = Arc::new(AtomicUsize::new(0));
    let state = HostCallbackState::default();
    let counter = Arc::clone(&wakes);
    assert!(
        state.set_latency_notifier(Box::new(move || {
            counter.fetch_add(1, Ordering::Relaxed);
        })),
        "first install wins"
    );
    let host = host_with_state(&state);
    take_pending_latency_requery_signal();

    assert_eq!(
        wakes.load(Ordering::Relaxed),
        0,
        "no wake before a callback"
    );
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_latency_changed(&host as *const clap_host) };
    assert_eq!(
        wakes.load(Ordering::Relaxed),
        1,
        "changed() wakes the observer"
    );

    // `request_restart` is [thread-safe], so a plugin may call it from the
    // audio thread: waking the allocating channel from there is a missed
    // device period, and the wait-free hint is the wake instead.
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_request_restart(&host as *const clap_host) };
    assert_eq!(
        wakes.load(Ordering::Relaxed),
        1,
        "request_restart() must not send on the allocating channel"
    );
    assert!(
        take_pending_latency_requery_signal(),
        "the restart's wake is the wait-free hint"
    );

    // A second install is refused, so the wake cannot be hijacked mid-life.
    assert!(!state.set_latency_notifier(Box::new(|| {})));
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_latency_changed(&host as *const clap_host) };
    assert_eq!(
        wakes.load(Ordering::Relaxed),
        2,
        "original notifier still fires"
    );
}

/// The hint is a wake, never the record: a restart's re-query is owed
/// whether or not a control pass has seen the hint yet, so the dirty flag
/// the [thread-safe] callback leaves behind must be exactly the one the
/// re-query consumes.
#[test]
fn a_restart_request_records_the_dirty_flag_beside_its_hint() {
    let _guard = LATENCY_REQUERY_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = HostCallbackState::default();
    let host = host_with_state(&state);
    take_pending_latency_requery_signal();

    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_request_restart(&host as *const clap_host) };

    assert!(
        state.take_latency_dirty(),
        "the restart is recorded as a latency re-query the control path owes"
    );
    assert!(
        take_pending_latency_requery_signal(),
        "one restart raises the hint once"
    );
    assert!(
        !take_pending_latency_requery_signal(),
        "and the hint is read-and-clear"
    );
}

/// Restarts are coalesced by the flag they share: several before one
/// control pass leave one re-query owed and one hint standing.
#[test]
fn repeated_restart_requests_coalesce_into_one_owed_requery() {
    let _guard = LATENCY_REQUERY_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = HostCallbackState::default();
    let host = host_with_state(&state);
    take_pending_latency_requery_signal();

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    unsafe { host_request_restart(&host as *const clap_host) };
    // SAFETY: as above.
    unsafe { host_request_restart(&host as *const clap_host) };

    assert!(state.take_latency_dirty());
    assert!(
        !state.take_latency_dirty(),
        "two restarts are one re-query, not two"
    );
    assert!(take_pending_latency_requery_signal());
    assert!(!take_pending_latency_requery_signal());
}

/// The ask must reach the control path as a recorded request with its hint
/// raised, and never through the allocating channel wake.
#[test]
fn a_main_thread_callback_request_is_recorded_and_raises_the_hint() {
    let _guard = MAIN_THREAD_CALLBACK_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);
    take_pending_main_thread_callback_signal();

    assert!(
        !state.take_main_thread_callback_requested(),
        "nothing is pending before the call"
    );
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_request_callback(&host as *const clap_host) };

    assert!(
        take_pending_main_thread_callback_signal(),
        "the ask raises the hint the request watcher sweeps on"
    );
    assert!(
        requests.lock().expect("request log").is_empty(),
        "the ask never reaches the channel wake"
    );
    assert!(
        state.take_main_thread_callback_requested(),
        "the ask is recorded, so a lost hint costs a delay and never the call"
    );

    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_request_callback(&host as *const clap_host) };
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_request_callback(&host as *const clap_host) };
    assert!(
        state.take_main_thread_callback_requested(),
        "a fresh ask after a consumed one is recorded in its turn"
    );
}

/// CLAP marks `request_callback` `[thread-safe]`, and plugins raise it
/// from inside `process()`. The wake installed here does what the native
/// host's does — copies the instance id and sends it on a channel — so a
/// callback that still reached it would allocate on the calling thread.
#[test]
fn a_main_thread_callback_request_allocates_nothing_on_the_calling_thread() {
    let _guard = MAIN_THREAD_CALLBACK_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = HostCallbackState::default();
    let (sender, receiver) = std::sync::mpsc::channel();
    assert!(state.set_request_notifier(Box::new(move |request| {
        let _ = sender.send(("instance-1".to_string(), request));
    })));
    let host = host_with_state(&state);
    take_pending_main_thread_callback_signal();

    let before = crate::allocation_counter::allocation_count();
    for _ in 0..64 {
        // SAFETY: `host` is a live local descriptor whose `host_data` points
        // at a `state` that outlives the call.
        unsafe { host_request_callback(&host as *const clap_host) };
    }
    let allocations = crate::allocation_counter::allocation_count() - before;

    assert_eq!(
        allocations, 0,
        "request_callback allocated {allocations} times on the calling thread"
    );
    assert!(
        receiver.try_recv().is_err(),
        "the allocating channel wake is not reached"
    );
    assert!(
        take_pending_main_thread_callback_signal(),
        "the wait-free hint is the wake instead"
    );
    assert!(
        state.take_main_thread_callback_requested(),
        "the ask is still recorded"
    );
}

/// An ask raised before the native engine took the instance raised its hint
/// while no sweep could find the instance, and that sweep spent the hint.
/// Installing the wake is when the instance becomes sweepable, so the
/// install raises the hint again for the ask still standing.
#[test]
fn installing_the_wake_re_raises_the_hint_for_an_ask_made_before_it() {
    let _guard = MAIN_THREAD_CALLBACK_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = HostCallbackState::default();
    let host = host_with_state(&state);
    // SAFETY: `host` is a live local descriptor whose `host_data` is null or
    // points at a `state` that outlives the call.
    unsafe { host_request_callback(&host as *const clap_host) };
    assert!(take_pending_main_thread_callback_signal());

    assert!(state.set_request_notifier(Box::new(|_| {})));

    assert!(
        take_pending_main_thread_callback_signal(),
        "the standing ask is hinted again once the instance can be swept"
    );
    assert!(state.take_main_thread_callback_requested());
}

#[test]
fn installing_the_wake_with_no_standing_ask_raises_no_hint() {
    let _guard = MAIN_THREAD_CALLBACK_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = HostCallbackState::default();
    take_pending_main_thread_callback_signal();

    assert!(state.set_request_notifier(Box::new(|_| {})));

    assert!(!take_pending_main_thread_callback_signal());
}

#[test]
fn the_restart_and_callback_callbacks_tolerate_a_null_host_state() {
    let _guard = LATENCY_REQUERY_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _callback_guard = MAIN_THREAD_CALLBACK_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let host = create_host_descriptor();
    assert!(host.host_data.is_null());
    take_pending_latency_requery_signal();
    take_pending_main_thread_callback_signal();

    // SAFETY: `host` is a live local descriptor whose `host_data` is null,
    // which `host_state` maps to `None`.
    unsafe { host_request_restart(&host as *const clap_host) };
    // SAFETY: as above.
    unsafe { host_request_callback(&host as *const clap_host) };

    assert!(
        !take_pending_latency_requery_signal(),
        "a descriptor with no per-instance state records nothing"
    );
    assert!(
        !take_pending_main_thread_callback_signal(),
        "a descriptor with no per-instance state raises no callback hint"
    );
}

#[test]
fn clear_latency_dirty_drops_a_pending_flag_without_reporting_it() {
    let state = HostCallbackState::default();
    state.mark_latency_dirty();

    state.clear_latency_dirty();

    assert!(
        !state.take_latency_dirty(),
        "a cleared flag is not reported to the next observer"
    );
}

#[test]
fn callbacks_tolerate_a_null_host_state() {
    // Legacy descriptors (e.g. command fixtures) carry a null host_data.
    let host = create_host_descriptor();
    assert!(host.host_data.is_null());
    // SAFETY: `host` is a live local descriptor whose `host_data` is null,
    // which `host_state` maps to `None`.
    unsafe { host_latency_changed(&host as *const clap_host) };
    // SAFETY: as above.
    unsafe { host_request_restart(&host as *const clap_host) };
}
