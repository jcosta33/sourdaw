//! Hint tests: tail, service and process-refusal answers.

use super::support::*;
use super::*;

/// The tail hint reaches the renderer through this tick and no other path:
/// `clap_host_tail.changed` runs on the audio thread, so no watcher can
/// block on it. A tick that skipped the leg would leave every session
/// compensating the tail the plugin reported at load.
#[test]
fn a_tick_publishes_the_tail_a_plugin_flagged() {
    let _guard = hint_guard();
    let wrapper = fixture_wrapper();
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_tail_dirty();
    let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
    let sink = RecordingEventSink::default();

    tick(&engine_plugins, &sink);

    let events = sink.events();
    assert_eq!(events.len(), 1, "one flagged instance publishes one event");
    let (name, mut payload) = events.into_iter().next().expect("one event");
    assert_eq!(name, crate::host::tail_watcher::PLUGIN_TAIL_CHANGED_EVENT);
    // The sequence is process-wide, so only that it is a taken, positive
    // number is fixed; its order is pinned where it is taken.
    let sequence = payload
        .as_object_mut()
        .and_then(|fields| fields.remove("sequence"))
        .and_then(|sequence| sequence.as_u64());
    assert!(
        sequence.is_some_and(|sequence| sequence >= 1),
        "the event must carry the sequence the frontend orders it by"
    );
    assert_eq!(
        payload,
        serde_json::json!({ "instance_id": "inst-1", "tail_samples": 0 })
    );
}

/// The sequence orders the event against a read of the same instance only if
/// it is taken once the instance's control path is ours: a number taken while
/// the tick still waits for the audio thread's seam is older than a read that
/// got in first. The test holds the seam, takes a marker while the tick waits,
/// and releases it, so the event's number has to come after the marker.
#[test]
fn a_tail_event_takes_its_sequence_once_the_control_path_is_reached() {
    let _guard = hint_guard();
    let wrapper = fixture_wrapper();
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_tail_dirty();
    let (engine_plugins, _queue, runtime) = instance_map(wrapper);
    let sink = Arc::new(RecordingEventSink::default());
    let seam = runtime
        .try_claim_control()
        .expect("an idle fixture's access seam is free");

    let ticking_sink = Arc::clone(&sink);
    let (started, ticking_started) = std::sync::mpsc::channel();
    let ticker = std::thread::spawn(move || {
        started.send(()).expect("the test is listening");
        // A deadline only the release below can beat, so a slow machine
        // cannot end the wait before the test has taken its marker.
        publish_pending_tail_changes_within(
            Duration::from_secs(10),
            &engine_plugins,
            ticking_sink.as_ref(),
        );
    });
    ticking_started
        .recv_timeout(Duration::from_secs(2))
        .expect("the ticker starts");
    // Let the ticker reach the seam wait. A stall that delays it past the
    // marker can only make this test pass vacuously (the event then takes its
    // sequence after the marker either way); it can never make it fail.
    std::thread::sleep(Duration::from_millis(50));
    let marker = crate::host::tail_watcher::next_tail_sequence();
    drop(seam);
    ticker.join().expect("the tick finishes");

    let events = sink.events();
    let sequence = events
        .iter()
        .find(|(name, _)| name == crate::host::tail_watcher::PLUGIN_TAIL_CHANGED_EVENT)
        .and_then(|(_, payload)| payload["sequence"].as_u64())
        .expect("the flagged tail was published with a sequence");
    assert!(
        sequence > marker,
        "the event's sequence {sequence} was taken before the control path was reached ({marker} came later)"
    );
}

/// A refused start is latched on the audio thread, which can name no
/// instance, so this tick is the only path that carries it to the renderer.
#[test]
fn a_tick_publishes_the_service_change_a_plugin_latched() {
    let _guard = hint_guard();
    let mut wrapper = fixture_wrapper();
    wrapper.latch_engine_owned_command_fixture_processing_start_refusal();
    let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
    let sink = RecordingEventSink::default();

    tick(&engine_plugins, &sink);

    assert_eq!(
        sink.events(),
        vec![(
            crate::host::service_watcher::PLUGIN_SERVICE_CHANGED_EVENT.to_string(),
            serde_json::json!({
                "instance_id": "inst-1",
                "out_of_service_reason":
                    "it refused to start processing; its blocks pass through unprocessed",
            }),
        )]
    );
}

/// A tail is re-read once, when the plugin says it moved. Without the hint
/// gate this leg would take every instance's control seam sixty times a
/// second, which is the seam the audio thread is bypassed for.
#[test]
fn a_tick_with_no_tail_hint_raised_reads_no_tail() {
    let _guard = hint_guard();
    let wrapper = fixture_wrapper();
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_tail_dirty();
    let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
    let sink = RecordingEventSink::default();

    take_pending_tail_change_signal();
    tick(&engine_plugins, &sink);

    assert_eq!(
        sink.events(),
        Vec::new(),
        "a tick that found no tail hint must not have visited the instances behind it"
    );
}

/// Read one instance's refusal-reported flag back through the seam the
/// production visit uses, so the assertion sees what that visit left behind.
fn refusal_reported(runtime: &SharedHostedPlugin) -> bool {
    runtime
        .with_control(Duration::from_secs(2), |plugin| match plugin {
            daw_plugin_host::HostedRuntime::Clap(wrapper) => {
                Ok(wrapper.engine_owned_command_fixture_refusal_reported())
            }
            _ => Err("the fixture is a CLAP backend".to_string()),
        })
        .expect("a live fixture accepts control")
}

/// A plugin that fails a process call takes its slot out of service, and the
/// audio thread that saw it may not print. This tick is the only recurring
/// visit that reads the latch, so without this leg a plugin failing every
/// block would run a whole session with nothing in the log.
#[test]
fn a_tick_reports_the_process_failure_the_audio_thread_latched() {
    let _guard = hint_guard();
    let mut wrapper = fixture_wrapper();
    wrapper.latch_engine_owned_command_fixture_process_refusal();
    let (engine_plugins, _queue, runtime) = instance_map(wrapper);
    let sink = RecordingEventSink::default();

    assert!(
        !refusal_reported(&runtime),
        "the audio thread records the failure and reports nothing itself"
    );

    tick(&engine_plugins, &sink);

    assert!(
        refusal_reported(&runtime),
        "the tick that found the hint must have said the failure out loud"
    );
}

/// The report needs no latency change to reach a human, and a session where
/// no plugin ever flags one is the ordinary session.
#[test]
fn a_tick_with_no_failure_hint_raised_visits_nothing() {
    let _guard = hint_guard();
    let mut wrapper = fixture_wrapper();
    wrapper.latch_engine_owned_command_fixture_process_refusal();
    let (engine_plugins, _queue, runtime) = instance_map(wrapper);
    let sink = RecordingEventSink::default();

    take_pending_process_refusal_signal();
    tick(&engine_plugins, &sink);

    assert!(
        !refusal_reported(&runtime),
        "a tick that found no hint must not have taken the instances' control seams"
    );
}
