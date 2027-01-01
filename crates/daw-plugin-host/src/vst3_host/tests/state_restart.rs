use crate::traits::PluginHostRequest;
use crate::vst3_host::tests::support::context_with_request_log;
use crate::vst3_host::{Vst3HostContext, Vst3HostState};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use vst3::Steinberg::Vst::RestartFlags_;

#[test]
fn a_latency_restart_flags_the_instance_and_wakes_the_observer() {
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    let state = Vst3HostState::default();
    let wakes = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&wakes);
    assert!(state.set_latency_notifier(Box::new(move || {
        counter.fetch_add(1, Ordering::Relaxed);
    })));

    state.record_restart(RestartFlags_::kLatencyChanged);

    assert_eq!(wakes.load(Ordering::Relaxed), 1);
    assert!(state.take_latency_dirty());
    assert!(!state.take_latency_dirty(), "take clears the flag");
}

/// Flags this host acts on and one it does not. The unhandled one is
/// recorded rather than dropped, so "we do not handle that" is a fact with
/// evidence instead of a silent difference in behaviour.
#[test]
fn restart_flags_are_split_into_handled_and_recorded_unhandled() {
    let state = Vst3HostState::default();
    let unhandled = RestartFlags_::kRoutingInfoChanged;

    state.record_restart(
        RestartFlags_::kParamValuesChanged
            | RestartFlags_::kParamTitlesChanged
            | RestartFlags_::kIoChanged
            | unhandled,
    );

    assert!(state.take_parameter_values_dirty());
    assert!(state.take_parameter_titles_dirty());
    assert!(!state.take_latency_dirty());
    assert_eq!(state.take_component_restart(), RestartFlags_::kIoChanged);
    assert_eq!(state.unhandled_restart_flags(), unhandled);
}

/// `kIoChanged` and `kReloadComponent` need a reactivation cycle the
/// handler may not run itself, so they are recorded together and the
/// control path is woken for them once per call.
#[test]
fn a_bus_or_reload_restart_is_recorded_and_wakes_the_control_path_once() {
    let (context, requests) = context_with_request_log();

    context
        .state
        .record_restart(RestartFlags_::kIoChanged | RestartFlags_::kReloadComponent);

    assert_eq!(
        *requests.lock().expect("request log"),
        [PluginHostRequest::ComponentRestart]
    );
    assert_eq!(
        context.state.take_component_restart(),
        RestartFlags_::kIoChanged | RestartFlags_::kReloadComponent
    );
    assert_eq!(context.state.take_component_restart(), 0, "take clears");
    assert_eq!(context.state.unhandled_restart_flags(), 0);
}

/// The wrapper re-reads what these name from the controller, on the thread a
/// component restart is carried to, with no reactivation cycle: the
/// detector input, which a pending restart silences, stays live.
#[test]
fn a_title_or_controller_map_change_wakes_a_component_restart_with_no_reactivation() {
    for flag in [
        RestartFlags_::kParamTitlesChanged,
        RestartFlags_::kMidiCCAssignmentChanged,
    ] {
        let (context, requests) = context_with_request_log();

        context.state.record_restart(flag);

        let wakes = requests
            .lock()
            .expect("request log")
            .iter()
            .filter(|request| **request == PluginHostRequest::ComponentRestart)
            .count();
        assert_eq!(wakes, 1, "component restart wakes for flag {flag:#x}");
        assert!(!context.state.component_restart_pending());
        assert_eq!(context.state.take_component_restart(), 0);
        assert_eq!(context.state.unhandled_restart_flags(), 0);
    }
}

/// A re-read asked for before the wake is installed is carried by the
/// install.
#[test]
fn installing_the_wake_carries_a_re_read_already_waiting() {
    for (flags, expected) in [
        (
            RestartFlags_::kParamTitlesChanged,
            &[PluginHostRequest::ComponentRestart][..],
        ),
        (RestartFlags_::kLatencyChanged, &[][..]),
    ] {
        let context = Vst3HostContext::new();
        context.state.record_restart(flags);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&requests);

        assert!(context.state.set_request_notifier(Box::new(move |request| {
            recorded.lock().expect("request log").push(request);
        })));

        assert_eq!(
            requests.lock().expect("request log").as_slice(),
            expected,
            "flag {flags:#x}"
        );
    }
}

/// A bus or reload restart raised before the wake is installed is carried
/// by the install.
#[test]
fn installing_the_wake_carries_a_component_restart_already_waiting() {
    let one = &[PluginHostRequest::ComponentRestart][..];
    for (flags, expected) in [
        (RestartFlags_::kIoChanged, one),
        (RestartFlags_::kReloadComponent, one),
        (
            RestartFlags_::kIoChanged | RestartFlags_::kParamTitlesChanged,
            one,
        ),
        (RestartFlags_::kLatencyChanged, &[][..]),
        (0, &[][..]),
    ] {
        let context = Vst3HostContext::new();
        context.state.record_restart(flags);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&requests);

        assert!(context.state.set_request_notifier(Box::new(move |request| {
            recorded.lock().expect("request log").push(request);
        })));

        assert_eq!(
            requests.lock().expect("request log").as_slice(),
            expected,
            "flag {flags:#x}"
        );
    }
}

/// A program change inside the plugin changes values the host's copy of
/// the list still holds, so the host is woken to re-read it.
#[test]
fn a_parameter_values_restart_asks_for_a_rescan() {
    let (context, requests) = context_with_request_log();

    context
        .state
        .record_restart(RestartFlags_::kParamValuesChanged);

    assert_eq!(
        *requests.lock().expect("request log"),
        [PluginHostRequest::ParametersRescan]
    );
    assert!(context.state.take_parameters_rescan());
    assert!(!context.state.take_parameters_rescan(), "take clears");
}

/// A latency restart is the latency watcher's alone: it neither asks for a
/// reactivation cycle here nor wakes the request watcher.
#[test]
fn a_latency_restart_asks_for_no_component_restart() {
    let (context, requests) = context_with_request_log();

    context.state.record_restart(RestartFlags_::kLatencyChanged);

    assert!(requests.lock().expect("request log").is_empty());
    assert_eq!(context.state.take_component_restart(), 0);
}
