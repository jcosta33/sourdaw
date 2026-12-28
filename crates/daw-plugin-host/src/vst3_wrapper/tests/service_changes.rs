//! Service-change publications and plugin-initiated host requests.

use super::*;

// ── Service changes ─────────────────────────────────────────────────────

/// A start the host asks for again after a recovery and a stop is not a
/// refusal until a block has tried it, though the earlier refusal still counts
/// for an offline print.
#[test]
fn a_restart_after_a_recovered_refusal_is_not_out_of_service_before_its_first_block() {
    let _service = service_change_hint_test_guard();
    let state = FakeState::new();
    state
        .refuses_processing_start
        .store(true, Ordering::Release);
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 0.0, 64);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    state
        .refuses_processing_start
        .store(false, Ordering::Release);
    render(&mut wrapper, 0.0, 64);
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    wrapper.processing_gate().request_stop();
    render(&mut wrapper, 0.0, 64);
    wrapper.processing_gate().request_start();

    assert_eq!(
        wrapper.take_service_change(),
        None,
        "no block has tried the new start"
    );
    assert!(wrapper.has_passed_a_block_unprocessed());

    state
        .refuses_processing_start
        .store(true, Ordering::Release);
    render(&mut wrapper, 0.0, 64);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
}

/// A check made while a refused plugin is stopped retracts the refusal, so a
/// refusal of the next start is news again.
#[test]
fn a_refusal_after_a_check_during_the_stop_is_published_again() {
    let _service = service_change_hint_test_guard();
    let state = FakeState::new();
    state
        .refuses_processing_start
        .store(true, Ordering::Release);
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 0.0, 64);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    wrapper.processing_gate().request_stop();
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    wrapper.processing_gate().request_start();
    crate::traits::take_pending_service_change_signal();
    render(&mut wrapper, 0.0, 64);

    assert!(
        crate::traits::take_pending_service_change_signal(),
        "the second refusal raises the service hint"
    );
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
}

// ── Plugin-initiated host requests ──────────────────────────────────────

/// #2913: the engine installs the wake on the runtime it is about to own, and
/// the watcher drains the flag through [`AudioPlugin::take_state_dirty`]. No
/// test observed that chain at the wrapper level, so any hop back at its
/// pre-fix form — the runtime arm answering `false`, the wrapper installing
/// nothing, the flag never drained — left a plugin's own edit recorded where
/// nothing ever carried it to the project's dirty mark, and
/// close-without-save lost it. This drives the whole route against a real COM
/// plugin: install through the runtime the way the engine's loader does,
/// raise through the handler the fake controller actually holds, and observe
/// the ask and its flag exactly once.
#[test]
fn a_set_dirty_crosses_the_runtime_wake_installation_and_is_consumed_once() {
    let state = FakeState::new();
    let mut runtime = HostedRuntime::Vst3(load(&state, COMBINED_CID));

    let requests: Arc<Mutex<Vec<PluginHostRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&requests);
    assert!(
        runtime.set_plugin_host_request_notifier(Box::new(move |request| {
            recorded.lock().expect("request log").push(request);
        })),
        "the runtime accepts the wake the engine's loader installs on it"
    );

    state.mark_own_state_dirty();

    assert_eq!(
        requests.lock().expect("request log").as_slice(),
        [PluginHostRequest::StateDirty],
        "the wake installed through the runtime is the one the handler fires"
    );
    assert!(AudioPlugin::take_state_dirty(&mut runtime));
    assert!(
        !AudioPlugin::take_state_dirty(&mut runtime),
        "one edit marks the project dirty once, not on every later control-path visit"
    );
}
