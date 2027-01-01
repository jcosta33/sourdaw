//! Idle-sweep latency requery tests.

use super::super::service::service_pending_restarts;
use super::super::signals::PLUGIN_LATENCY_CHANGED_EVENT;
use super::super::Engine;
use super::support::{
    latency_events, seam_free_while_the_restart_is_parked, sweep_fixture, InlineUiThread,
    RecordingEventSink,
};
use daw_plugin_host::take_pending_latency_requery_signal;
use std::sync::{Arc, Mutex};

// A `request_restart` raised from the audio thread costs no channel send,
// so something on the control path must eventually act on the flag it
// leaves behind. The sweep is that something; these tests fail if the
// hint is raised and nothing services it.

/// The flagged instance is re-queried: the change becomes the event, the
/// flag is consumed, and the graph is told where to aim compensation. The
/// figures travel together exactly as a channel wake's do — the fixture
/// activates at 48 kHz, the engine's own rate, so 441 frames is 9.1875 ms
/// and the frames are what the fixture declared.
#[test]
fn a_sweep_services_a_flagged_instance_and_aims_the_compensation() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (engine_plugins, _runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let (handle, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    let engine: Engine = Arc::new(Mutex::new(Some(handle)));

    service_pending_restarts(
        Some(&InlineUiThread::default()),
        &engine_plugins,
        &engine,
        &sink,
    );

    assert_eq!(
        sink.events.lock().expect("event log").as_slice(),
        [(
            PLUGIN_LATENCY_CHANGED_EVENT.to_string(),
            serde_json::json!({ "instance_id": "inst-1", "latency_ms": 9.1875 }),
        )],
        "the sweep publishes the change the restart flag recorded"
    );

    let mut published = Vec::new();
    while let Ok(command) = command_rx.pop() {
        if let daw_engine::scheduler::GraphCommand::SetEffectLatency {
            effect_id,
            latency_frames,
            dry_delay,
        } = command
        {
            published.push((effect_id, latency_frames, dry_delay.is_some()));
        }
    }
    assert_eq!(
        published,
        vec![(11, 441, true)],
        "the sweep compensates the instance's effect at the frames the plugin declared"
    );
}

/// The sweep is hint-driven, and its per-instance poll is read-and-clear:
/// a second sweep over a serviced instance finds nothing and publishes
/// nothing, so one restart cannot loop.
#[test]
fn a_second_sweep_over_a_serviced_instance_publishes_nothing() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (engine_plugins, _runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));

    service_pending_restarts(
        Some(&InlineUiThread::default()),
        &engine_plugins,
        &engine,
        &sink,
    );
    assert_eq!(sink.events.lock().expect("event log").len(), 1);

    service_pending_restarts(
        Some(&InlineUiThread::default()),
        &engine_plugins,
        &engine,
        &sink,
    );
    assert_eq!(
        sink.events.lock().expect("event log").len(),
        1,
        "the flag was consumed by the first sweep"
    );
}

/// An instance with nothing flagged costs one visit and answers nothing:
/// the sweep over an idle session must not fabricate a change.
#[test]
fn a_sweep_over_an_unflagged_instance_publishes_nothing() {
    let (engine_plugins, _runtime) = sweep_fixture(441, false);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));

    service_pending_restarts(
        Some(&InlineUiThread::default()),
        &engine_plugins,
        &engine,
        &sink,
    );

    assert!(sink.events.lock().expect("event log").is_empty());
}

/// The retry rule: an instance the sweep could not get into raises the
/// hint again only while it still accepts control. An unloading instance
/// refuses every future attempt, so re-raising for it would spin the sweep
/// forever — the flag dies with the instance instead.
#[test]
fn a_sweep_does_not_reraise_the_hint_for_an_instance_that_refuses_control() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (engine_plugins, runtime) = sweep_fixture(441, true);
    runtime.begin_unload();
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));
    take_pending_latency_requery_signal();

    service_pending_restarts(
        Some(&InlineUiThread::default()),
        &engine_plugins,
        &engine,
        &sink,
    );

    assert!(
        !take_pending_latency_requery_signal(),
        "an unloading instance must not keep the hint alive"
    );
}

/// An instance that is merely busy right now — the audio thread inside a
/// block — keeps the hint alive for the next sweep, because its flag is
/// still standing and nothing else will read it.
#[test]
fn a_sweep_reraises_the_hint_for_a_live_instance_it_could_not_reach() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (engine_plugins, runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));
    take_pending_latency_requery_signal();

    // Non-RT control holds the instance's gate for the whole visit.
    let _control_guard = runtime.try_claim_control().expect("a free control gate");
    service_pending_restarts(
        Some(&InlineUiThread::default()),
        &engine_plugins,
        &engine,
        &sink,
    );

    assert!(
        take_pending_latency_requery_signal(),
        "a live instance whose flag is still standing re-raises the hint"
    );
}

#[test]
fn a_sweep_runs_the_latency_restart_on_the_registered_ui_thread() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (engine_plugins, _runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));
    let ui = InlineUiThread::default();

    service_pending_restarts(Some(&ui), &engine_plugins, &engine, &sink);

    assert_eq!(ui.lent(), 1, "the restart is lent to the UI thread");
    assert_eq!(latency_events(&sink), 1, "the restart ran and was reported");
}

/// An instance with nothing flagged is not lent: holding its claim across a
/// UI-thread hop would keep the audio thread off it for nothing.
#[test]
fn a_sweep_lends_only_the_flagged_instance_to_the_ui_thread() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (engine_plugins, _flagged) = sweep_fixture(441, true);
    let (unflagged_plugins, _unflagged) = sweep_fixture(0, false);
    let mut unflagged = unflagged_plugins
        .lock()
        .expect("engine_plugins lock")
        .remove("inst-1")
        .expect("the fixture holds its instance");
    unflagged.engine_plugin_id = 12;
    engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .insert("inst-2".to_string(), unflagged);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));
    let ui = InlineUiThread::default();

    service_pending_restarts(Some(&ui), &engine_plugins, &engine, &sink);

    assert_eq!(ui.lent(), 1, "only the flagged instance crosses");
    assert_eq!(latency_events(&sink), 1, "and its change is reported");
}

/// The sweep refuses the same way, and does not raise the hint again: no
/// later sweep has a thread to run it on either, so re-raising would spin.
#[test]
fn a_sweep_with_no_ui_thread_runs_nothing_and_does_not_reraise_the_hint() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (engine_plugins, _runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));
    take_pending_latency_requery_signal();

    service_pending_restarts(None, &engine_plugins, &engine, &sink);

    assert_eq!(
        latency_events(&sink),
        0,
        "nothing ran, so nothing is reported"
    );
    assert!(
        !take_pending_latency_requery_signal(),
        "an ask no thread can carry must not keep the watcher spinning"
    );

    let ui = InlineUiThread::default();
    service_pending_restarts(Some(&ui), &engine_plugins, &engine, &sink);
    assert_eq!(ui.lent(), 1, "a later sweep lends the restart");
    assert_eq!(
        latency_events(&sink),
        1,
        "the refused sweep ran nothing and left the flag for the next one"
    );
}

#[test]
fn a_sweep_waiting_for_the_ui_thread_leaves_the_audio_seam_free() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (engine_plugins, runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));

    let free = seam_free_while_the_restart_is_parked(&runtime, |ui| {
        service_pending_restarts(Some(ui), &engine_plugins, &engine, &sink);
    });

    assert!(
        free,
        "the audio thread must be able to claim the plugin while its swept latency restart \
         waits for the UI thread"
    );
    assert_eq!(
        latency_events(&sink),
        1,
        "the restart ran once the UI thread took it"
    );
}
