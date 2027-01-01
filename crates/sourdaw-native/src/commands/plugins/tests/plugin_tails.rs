use super::super::*;
use super::support::runtime::*;
use crate::host::native_bridge::PluginControlError;
use crate::host::native_bridge::PluginControlRefusal;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::tail_watcher::next_tail_sequence;
use crate::state::AppState;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::HostedPluginRuntime;
use daw_plugin_host::PluginError;
use std::sync::Arc;
use std::time::Duration;

/// A backend whose tail the test moves after construction, standing in for
/// a VST3 plugin switched to a longer preset: nothing tells the host, and
/// only asking the plugin again shows it.
struct MovableTailPlugin {
    tail_samples: Arc<std::sync::atomic::AtomicU32>,
    processing: Arc<daw_plugin_host::ProcessingGate>,
}

impl AudioPlugin for MovableTailPlugin {
    fn process(&mut self, _inputs: &[&[f32]], _outputs: &mut [&mut [f32]], _num_samples: usize) {}

    fn set_parameter(&mut self, _param_id: u32, _value: f64) {}

    fn get_parameters(&self) -> Vec<PluginParameter> {
        Vec::new()
    }

    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }

    fn set_state(&mut self, _state: &[u8]) -> Result<(), PluginError> {
        Ok(())
    }

    fn get_name(&self) -> &str {
        "movable-tail"
    }
}

impl HostedPluginRuntime for MovableTailPlugin {
    fn is_activated(&self) -> bool {
        true
    }

    fn processing_gate(&self) -> Arc<daw_plugin_host::ProcessingGate> {
        Arc::clone(&self.processing)
    }

    fn sync_processing_state(&mut self) {}

    fn set_transport(&mut self, _transport: daw_plugin_host::HostTransport) {}

    fn process_with_parameter_updates(
        &mut self,
        _inputs: &[&[f32]],
        _outputs: &mut [&mut [f32]],
        _num_samples: usize,
        _parameter_updates: &[daw_plugin_host::HostParameterUpdate],
    ) {
    }

    fn process_with_midi_and_parameters(
        &mut self,
        _inputs: &[&[f32]],
        _outputs: &mut [&mut [f32]],
        _num_samples: usize,
        _midi_events: &[daw_plugin_host::HostMidiEvent],
        _parameter_updates: &[daw_plugin_host::HostParameterUpdate],
    ) {
    }

    fn apply_host_parameter_write_to_editor(&mut self, _param_id: u32, _value: f64) {}

    fn poll_latency_change(&mut self) -> Result<Option<u32>, PluginError> {
        Ok(None)
    }

    fn latency_ms(&self) -> f64 {
        0.0
    }

    fn latency_samples(&self) -> u32 {
        0
    }

    fn tail_samples(&self) -> u32 {
        self.tail_samples.load(std::sync::atomic::Ordering::SeqCst)
    }
}

fn movable_tail_runtime(
    initial: u32,
) -> (
    Arc<SharedHostedPlugin<MovableTailPlugin>>,
    Arc<std::sync::atomic::AtomicU32>,
) {
    let tail_samples = Arc::new(std::sync::atomic::AtomicU32::new(initial));
    let runtime = Arc::new(SharedHostedPlugin::new(MovableTailPlugin {
        tail_samples: Arc::clone(&tail_samples),
        processing: Arc::new(daw_plugin_host::ProcessingGate::default()),
    }));
    (runtime, tail_samples)
}

/// A read's wait when the test holds the seam and releases it itself: long
/// enough that only the release, never the clock, ends the read.
const HELD_SEAM_READ_DEADLINE: Duration = Duration::from_secs(10);

fn read_tails<Runtime: HostedPluginRuntime>(
    runtimes: Vec<(String, Arc<SharedHostedPlugin<Runtime>>)>,
) -> Vec<PluginTailReading> {
    read_tails_within(TAIL_READ_TIMEOUT, runtimes)
}

/// A reading with its sequence blanked, for assertions about the figure.
fn figure_of(readings: Vec<PluginTailReading>) -> Vec<(String, u32)> {
    readings
        .into_iter()
        .map(|reading| (reading.instance_id, reading.tail_samples))
        .collect()
}

#[test]
fn a_load_tail_read_is_numbered_after_a_figure_a_predecessor_published() {
    let plugin = MovableTailPlugin {
        tail_samples: Arc::new(std::sync::atomic::AtomicU32::new(96_000)),
        processing: Arc::new(daw_plugin_host::ProcessingGate::default()),
    };
    let predecessor_event = next_tail_sequence();

    let (tail_samples, tail_sequence) = read_load_tail(&plugin);

    assert_eq!(tail_samples, 96_000);
    assert!(
        tail_sequence > predecessor_event,
        "the load read {tail_sequence} must outrank an event numbered {predecessor_event}"
    );
}

#[test]
fn a_tail_that_changed_after_load_is_read_back_from_the_plugin() {
    let (runtime, tail_samples) = movable_tail_runtime(96_000);
    let figure = |tail| vec![("inst-1".to_string(), tail)];

    assert_eq!(
        figure_of(read_tails(vec![(
            "inst-1".to_string(),
            Arc::clone(&runtime)
        )])),
        figure(96_000)
    );

    tail_samples.store(240_000, std::sync::atomic::Ordering::SeqCst);

    assert_eq!(
        figure_of(read_tails(vec![("inst-1".to_string(), runtime)])),
        figure(240_000),
        "a tail revised after load must be the one the read answers"
    );
}

/// The same guarantee from the read's side: a number taken while the read
/// still waits for the audio thread's seam is older than an event that got in
/// first, so the read must take its own once the control path is reached.
#[test]
fn a_tail_read_takes_its_sequence_once_the_control_path_is_reached() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", Vec::new());
    let runtime = engine_fixture_runtime(&state, "engine-owned-fixture");
    let seam = runtime
        .try_claim_control()
        .expect("an idle fixture's access seam is free");

    let reading_runtime = Arc::clone(&runtime);
    let (started, reading_started) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        started.send(()).expect("the test is listening");
        // A deadline only the release below can beat, so a slow machine
        // cannot end the read before the test has taken its marker.
        read_tails_within(
            HELD_SEAM_READ_DEADLINE,
            vec![("engine-owned-fixture".to_string(), reading_runtime)],
        )
    });
    reading_started
        .recv_timeout(Duration::from_secs(2))
        .expect("the reader starts");
    // Let the reader reach the seam wait. A stall that delays it past the
    // marker can only make this test pass vacuously (the read then takes its
    // sequence after the marker either way); it can never make it fail.
    std::thread::sleep(Duration::from_millis(50));
    let marker = next_tail_sequence();
    drop(seam);
    let readings = reader.join().expect("the reader thread finishes");

    let sequence = readings
        .first()
        .expect("the seam was released inside the deadline, so the read answered")
        .sequence;
    assert!(
            sequence > marker,
            "the read's sequence {sequence} was taken before the control path was reached ({marker} came later)"
        );
}

#[test]
fn only_a_busy_control_path_is_an_expected_tail_refusal() {
    let refused = |refusal| PluginControlError::Refused(refusal);
    let plugin = || "fixture".to_string();

    assert!(is_expected_tail_refusal(&refused(
        PluginControlRefusal::GateBusy { plugin: plugin() }
    )));
    assert!(!is_expected_tail_refusal(&refused(
        PluginControlRefusal::TimedOut { plugin: plugin() }
    )));
    assert!(!is_expected_tail_refusal(&refused(
        PluginControlRefusal::Retired { plugin: plugin() }
    )));
    assert!(!is_expected_tail_refusal(&refused(
        PluginControlRefusal::Unresponsive { plugin: plugin() }
    )));
}

#[test]
fn a_later_read_of_the_same_instance_carries_a_larger_sequence() {
    let (runtime, _tail) = movable_tail_runtime(96_000);

    let sequence_of_a_read = || {
        read_tails(vec![("inst-1".to_string(), Arc::clone(&runtime))])
            .first()
            .expect("an idle instance answers")
            .sequence
    };
    let first = sequence_of_a_read();
    let second = sequence_of_a_read();

    assert!(
        second > first,
        "the frontend ranks a read against an event by sequence: {first} then {second}"
    );
}

#[test]
fn an_instance_whose_control_path_is_busy_is_left_out_of_the_tail_answer() {
    let (busy, _busy_tail) = movable_tail_runtime(96_000);
    let (idle, _idle_tail) = movable_tail_runtime(48_000);

    let answer = busy
        .with_control(Duration::from_millis(50), |_| {
            Ok::<_, std::convert::Infallible>(read_tails(vec![
                ("busy".to_string(), Arc::clone(&busy)),
                ("idle".to_string(), Arc::clone(&idle)),
            ]))
        })
        .expect("the control path is free for the outer call");

    assert_eq!(
        figure_of(answer),
        vec![("idle".to_string(), 48_000)],
        "an unreached instance must be omitted, not answered with a made-up tail"
    );
}

#[test]
fn read_plugin_tails_omits_an_unknown_instance_and_answers_the_known_one() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", Vec::new());

    let answer = crate::block_on_test(read_plugin_tails(
        vec![
            "no-such-instance".to_string(),
            "engine-owned-fixture".to_string(),
        ],
        &state,
    ))
    .expect("the tail read should succeed");

    assert_eq!(
        figure_of(answer),
        vec![("engine-owned-fixture".to_string(), 0)]
    );
}

/// The reads wait on the audio thread for up to `TAIL_READ_TIMEOUT` each, so
/// they must not do it holding the `engine_plugins` map every other command
/// reads. The seam is held by the test, so the read can only end by its
/// deadline; the map has to be free while it is still waiting.
#[test]
fn a_tail_read_waiting_on_the_audio_seam_does_not_hold_the_engine_plugins_map() {
    let state = Arc::new(AppState::default());
    insert_engine_owned_fixture(&state, "engine-owned-fixture", Vec::new());
    let runtime = engine_fixture_runtime(&state, "engine-owned-fixture");
    let seam = runtime
        .try_claim_control()
        .expect("an idle fixture's access seam is free");

    let (started, reading_started) = std::sync::mpsc::channel();
    let (answered, answer) = std::sync::mpsc::channel();
    let reader_state = Arc::clone(&state);
    let reader = std::thread::spawn(move || {
        started.send(()).expect("the test is listening");
        let readings = read_plugin_tails_within(
            HELD_SEAM_READ_DEADLINE,
            vec!["engine-owned-fixture".to_string()],
            &reader_state,
        );
        answered.send(readings).expect("the test is listening");
    });
    reading_started
        .recv_timeout(Duration::from_secs(2))
        .expect("the reader starts");
    // The deadline is far away, so the read cannot end before the release
    // below; the pause only gives the reader time to park on the seam.
    std::thread::sleep(Duration::from_millis(50));

    let map_is_free = state.engine_plugins.try_lock().is_ok();
    let still_waiting = answer.try_recv().is_err();
    drop(seam);
    let released_answer = answer
        .recv_timeout(Duration::from_secs(5))
        .expect("the read answers once the seam is released");
    reader.join().expect("the reader thread finishes");

    assert!(
        released_answer.is_ok(),
        "the read answers once the seam is released"
    );
    assert!(
        still_waiting,
        "the check ran after the read ended, so it observed nothing"
    );
    assert!(
        map_is_free,
        "a read parked on the audio seam must not hold the engine_plugins map"
    );
}

#[test]
fn the_tail_reading_serializes_with_the_snake_case_wire_names_the_frontend_reads() {
    let json = serde_json::to_string(&PluginTailReading {
        instance_id: "inst-7".to_string(),
        tail_samples: 1024,
        sequence: 31,
    })
    .expect("reading serialises");

    assert_eq!(
        json,
        r#"{"instance_id":"inst-7","tail_samples":1024,"sequence":31}"#
    );
}
