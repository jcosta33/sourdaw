//! Channel-wake latency requery tests.

use super::super::service::serve_channel_wake;
use super::super::Engine;
use super::support::{
    latency_events, seam_free_while_the_restart_is_parked, sweep_fixture, InlineUiThread,
    RecordingEventSink,
};
use std::sync::{Arc, Mutex};

#[test]
fn a_channel_wake_runs_the_latency_restart_on_the_registered_ui_thread() {
    let (engine_plugins, runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));
    let ui = InlineUiThread::default();

    serve_channel_wake(
        "inst-1",
        &runtime,
        Some(&ui),
        &engine_plugins,
        &engine,
        &sink,
    );

    assert_eq!(ui.lent(), 1, "the restart is lent to the UI thread");
    assert_eq!(latency_events(&sink), 1, "the restart ran and was reported");
}

/// With no UI thread the restart is refused, not run on the watcher: the
/// flag the plugin raised is still standing for a later wake to carry.
#[test]
fn a_channel_wake_with_no_ui_thread_runs_nothing_and_keeps_the_flag() {
    let (engine_plugins, runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));

    serve_channel_wake("inst-1", &runtime, None, &engine_plugins, &engine, &sink);
    assert_eq!(
        latency_events(&sink),
        0,
        "nothing ran, so nothing is reported"
    );

    let ui = InlineUiThread::default();
    serve_channel_wake(
        "inst-1",
        &runtime,
        Some(&ui),
        &engine_plugins,
        &engine,
        &sink,
    );
    assert_eq!(
        latency_events(&sink),
        1,
        "the refused restart's flag was left for the next wake"
    );
}

#[test]
fn a_channel_wake_waiting_for_the_ui_thread_leaves_the_audio_seam_free() {
    let (engine_plugins, runtime) = sweep_fixture(441, true);
    let sink = RecordingEventSink::default();
    let engine: Engine = Arc::new(Mutex::new(None));

    let free = seam_free_while_the_restart_is_parked(&runtime, |ui| {
        serve_channel_wake(
            "inst-1",
            &runtime,
            Some(ui),
            &engine_plugins,
            &engine,
            &sink,
        );
    });

    assert!(
        free,
        "the audio thread must be able to claim the plugin while its latency restart waits \
         for the UI thread"
    );
    assert_eq!(
        latency_events(&sink),
        1,
        "the restart ran once the UI thread took it"
    );
}
