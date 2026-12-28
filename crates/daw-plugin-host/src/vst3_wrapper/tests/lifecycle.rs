//! Lifecycle behavior of an instantiated wrapper.

use super::*;

// ── Lifecycle ───────────────────────────────────────────────────────────

/// A combined class answers `queryInterface` for both halves. Creating the
/// controller class as well would initialise the same object twice, which the
/// format does not permit and a real plugin is entitled to treat as a fault.
#[test]
fn a_combined_class_is_initialised_exactly_once() {
    let state = FakeState::new();
    let _wrapper = load(&state, COMBINED_CID);

    assert_eq!(state.initialize_calls.load(Ordering::Acquire), 1);
}

/// A split plugin talks to itself across its connection points. A host that
/// creates both halves and never joins them leaves every processor-to-editor
/// update on the floor.
#[test]
fn a_split_plugin_has_its_two_halves_connected_in_both_directions() {
    let state = FakeState::new();
    let _wrapper = load(&state, SPLIT_COMPONENT_CID);

    assert_eq!(state.initialize_calls.load(Ordering::Acquire), 2);
    assert_eq!(state.component_connects.load(Ordering::Acquire), 1);
    assert_eq!(state.controller_connects.load(Ordering::Acquire), 1);
}

/// Dropping the wrapper must leave the plugin the way it was found, and in the
/// order VST3 requires: stop processing, deactivate, disconnect, terminate.
#[test]
fn dropping_a_split_plugin_disconnects_and_terminates_both_halves() {
    let state = FakeState::new();
    drop(load(&state, SPLIT_COMPONENT_CID));

    assert!(!state.active.load(Ordering::Acquire), "left active");
    assert!(!state.processing.load(Ordering::Acquire), "left processing");
    assert_eq!(state.component_connects.load(Ordering::Acquire), 0);
    assert_eq!(state.controller_connects.load(Ordering::Acquire), 0);
    assert_eq!(state.terminate_calls.load(Ordering::Acquire), 2);
}

/// `setProcessing` is audio-thread-only in VST3. A loader that calls it has
/// already broken the thread model before the plugin sees its first block, and
/// no amount of exclusive access substitutes for thread affinity.
#[test]
fn the_loader_activates_but_never_enters_the_processing_state() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 1);
    assert_eq!(state.setup_calls.load(Ordering::Acquire), 1);
    assert_eq!(
        state.set_processing_calls.load(Ordering::Acquire),
        0,
        "the loader entered the processing state off the audio thread"
    );
    assert!(!wrapper.processing_gate().is_processing());

    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.set_processing_calls.load(Ordering::Acquire), 1);
    assert!(wrapper.processing_gate().is_processing());
}

/// The setup the plugin is given must be the one the host actually honours; a
/// larger block than declared is a buffer overrun waiting for a big project.
#[test]
fn the_plugin_is_set_up_with_the_hosts_real_block_and_rate() {
    let state = FakeState::new();
    let _wrapper = load(&state, COMBINED_CID);

    assert_eq!(state.max_block.load(Ordering::Acquire), MAX_BUFFER as int32);
    assert_eq!(
        f64::from_bits(state.sample_rate.load(Ordering::Acquire)),
        48_000.0
    );
}

/// The mode an instance is built in is the one the plugin is set up in and the
/// one every block states; a setup that says offline over blocks that say
/// realtime leaves the plugin on whichever answer it happens to read.
#[test]
fn an_offline_instance_states_offline_to_setup_and_to_every_block() {
    let state = FakeState::new();
    let mut wrapper = load_in_mode(&state, COMBINED_CID, ProcessMode::Offline);
    render(&mut wrapper, 1.0, 8);

    let offline = ProcessModes_::kOffline as int32;
    assert_eq!(state.setup_process_mode.load(Ordering::Acquire), offline);
    assert_eq!(state.block_process_mode.load(Ordering::Acquire), offline);
}

#[test]
fn a_realtime_instance_states_realtime_to_setup_and_to_every_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    let realtime = ProcessModes_::kRealtime as int32;
    assert_eq!(state.setup_process_mode.load(Ordering::Acquire), realtime);
    assert_eq!(state.block_process_mode.load(Ordering::Acquire), realtime);
}

/// A latency change re-runs `setupProcessing`, and the re-setup must restate
/// the mode the instance was built in rather than fall back to realtime.
#[test]
fn a_latency_reactivation_restates_the_offline_mode() {
    let state = FakeState::new();
    let mut wrapper = load_in_mode(&state, COMBINED_CID, ProcessMode::Offline);
    state
        .setup_process_mode
        .store(MODE_NEVER_STATED, Ordering::Release);

    wrapper
        .reactivate_for_latency()
        .expect("the fake re-activates");

    assert_eq!(
        state.setup_process_mode.load(Ordering::Acquire),
        ProcessModes_::kOffline as int32
    );
}

/// A block handed to a plugin that is not processing is a block handed to a
/// plugin that has not been told to expect one.
#[test]
fn a_stopped_plugin_passes_the_block_through_untouched() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    wrapper.processing_gate().request_stop();
    wrapper.set_parameter(GAIN_PARAM, 0.0);
    let output = render(&mut wrapper, 0.75, 8);

    assert!(
        output.iter().all(|sample| (*sample - 0.75).abs() < 1e-6),
        "a stopped plugin silenced or altered the block: {output:?}"
    );
}

/// The processor lookup and its use on the audio thread are one borrow, so a
/// wrapper that is active and processing yet holds no processor passes the
/// block through instead of panicking inside the callback. No path reaches
/// that state today; the field is emptied by hand to pin the release-safe
/// answer should the invariant ever break.
#[test]
fn a_processing_wrapper_without_a_processor_passes_the_block_through() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);
    assert!(wrapper.activated);
    assert!(wrapper.processing_gate().is_processing());

    let processor = wrapper.processor.take();
    let (left, right) = render_over_stale_output(&mut wrapper, 0.75, 8);
    wrapper.processor = processor;

    assert!(
        left.iter().chain(&right).all(|sample| *sample == 0.75),
        "a wrapper without a processor must pass the block through: {left:?} {right:?}"
    );
}
