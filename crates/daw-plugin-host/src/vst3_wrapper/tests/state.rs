//! Two-chunk state save, restore, and refusal behavior.

use super::*;

// ── State ───────────────────────────────────────────────────────────────

/// Both chunks must survive a save and load. Keeping only the component's would
/// silently drop every editor-side setting; concatenating them without a
/// boundary would make neither recoverable.
#[test]
fn both_state_chunks_round_trip_through_the_seams_single_blob() {
    let source = FakeState::new();
    *source.component_chunk.lock().expect("chunk mutex") = b"processor-state".to_vec();
    *source.controller_chunk.lock().expect("chunk mutex") = b"editor-state".to_vec();
    let saved = load(&source, SPLIT_COMPONENT_CID)
        .get_state()
        .expect("the fake reports its state");

    let restored = FakeState::new();
    let mut wrapper = load(&restored, SPLIT_COMPONENT_CID);
    restored.state_calls.lock().expect("state calls mutex").clear();
    wrapper.set_state(&saved).expect("the blob is this host's");

    assert_eq!(
        *restored.state_calls.lock().expect("state calls mutex"),
        [
            StateCall::Component,
            StateCall::ControllerComponent,
            StateCall::Controller,
        ]
    );

    assert_eq!(
        *restored.component_chunk.lock().expect("chunk mutex"),
        b"processor-state".to_vec()
    );
    assert_eq!(
        *restored.controller_chunk.lock().expect("chunk mutex"),
        b"editor-state".to_vec()
    );
    assert_eq!(
        *restored
            .controller_saw_component_chunk
            .lock()
            .expect("chunk mutex"),
        b"processor-state".to_vec(),
        "the controller was never shown the processor state, so its editor \
         would open on the values of the previous session"
    );
}

/// A write queued before a load is older than the state that replaced it.
/// Delivering it in the next block would revert its parameter to the value the
/// load just overwrote.
#[test]
fn a_host_write_queued_before_a_state_load_does_not_reach_the_next_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);
    render(&mut wrapper, 1.0, 8);
    wrapper.set_parameter(GAIN_PARAM, 0.25);

    wrapper
        .set_state(&encode_state(b"processor-state", b""))
        .expect("the processor takes the chunk");
    render(&mut wrapper, 1.0, 8);

    assert_eq!(
        state.processor_gain(),
        1.0,
        "a write made before the load reached the processor after it"
    );
}

/// A refused load left the processor on its previous state, so the write made
/// for that state is still owed to it.
#[test]
fn a_host_write_queued_before_a_refused_state_load_still_reaches_the_next_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);
    render(&mut wrapper, 1.0, 8);
    wrapper.set_parameter(GAIN_PARAM, 0.25);
    state.refuses_set_state.store(true, Ordering::Release);

    wrapper
        .set_state(&encode_state(b"processor-state", b""))
        .expect_err("the processor refused the chunk");
    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.processor_gain(), 0.25);
}

/// A combined class is one object, so its two `getState` entry points return the
/// same chunk. Storing it twice would double the blob and re-apply it twice on
/// load.
#[test]
fn a_combined_class_contributes_one_chunk_not_two() {
    let state = FakeState::new();
    *state.component_chunk.lock().expect("chunk mutex") = b"everything".to_vec();

    let saved = load(&state, COMBINED_CID)
        .get_state()
        .expect("the fake reports its state");
    let (component, controller) = decode_state(&saved).expect("this host wrote it");

    assert_eq!(component, b"everything".to_vec());
    assert!(controller.is_empty());
}

/// A processor that will not take the saved state has not taken it. Reporting
/// success anyway leaves the project believing a preset loaded that the plugin
/// is not running.
#[test]
fn a_processor_that_refuses_the_saved_state_makes_the_restore_fail() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    state.refuses_set_state.store(true, Ordering::Release);

    let error = wrapper
        .set_state(&encode_state(b"processor-state", b""))
        .expect_err("the processor refused the chunk");

    assert!(
        matches!(
            &error,
            PluginError::Vst3(Vst3Error::ProcessorStateRefused { name }) if name == "Fake Plugin"
        ),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        "[VST3] 'Fake Plugin' refused the processor state saved in this project"
    );
}

/// A refusal and an empty state are different answers, and only one of them may
/// be written over a project's last good save.
#[test]
fn a_processor_that_will_not_report_its_state_is_an_error_not_an_empty_save() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);
    state.fails_get_state.store(true, Ordering::Release);

    let error = wrapper
        .get_state()
        .expect_err("the processor refused to report");

    assert!(
        matches!(
            error,
            PluginError::Vst3(Vst3Error::ProcessorStateUnreported { .. })
        ),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        "[VST3] 'Fake Plugin' refused to report its processor state"
    );
}

/// A split plugin's controller boots on its parameter defaults while the
/// component boots on the state it was built with. Nothing else agrees them, so
/// an editor opened without this shows values the processor is not using.
#[test]
fn a_split_controller_is_shown_the_processor_state_it_booted_beside() {
    let state = FakeState::new();
    *state.component_chunk.lock().expect("chunk mutex") = b"booted-processor-state".to_vec();

    let _instance = instantiate(&state, SPLIT_COMPONENT_CID);

    assert_eq!(
        *state
            .controller_saw_component_chunk
            .lock()
            .expect("chunk mutex"),
        b"booted-processor-state".to_vec()
    );
}

#[test]
fn a_blob_this_host_did_not_write_is_refused_by_name() {
    let error = decode_state(b"CLAPnot-a-vst3-state-at-all").expect_err("foreign magic");

    assert!(matches!(error, Vst3Error::StateForeign), "{error}");
    assert_eq!(error.to_string(), "VST3 state was not written by this host");
}

#[test]
fn a_blob_from_a_newer_host_is_refused_rather_than_misread() {
    let mut future = encode_state(b"a", b"b");
    future[4] = 99;

    let error = decode_state(&future).expect_err("an unknown version");

    assert!(
        matches!(error, Vst3Error::StateNewerVersion { version: 99 }),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        "VST3 state version 99 was written by a newer host and cannot be read"
    );
}

/// A truncated blob whose header still declares the full length would otherwise
/// panic on the slice, turning a corrupt project file into a crash.
#[test]
fn a_blob_shorter_than_its_header_declares_is_refused() {
    let mut truncated = encode_state(b"processor", b"editor");
    truncated.truncate(truncated.len() - 4);

    let error = decode_state(&truncated).expect_err("a short blob");

    assert!(matches!(error, Vst3Error::StateTruncated), "{error}");
    assert_eq!(
        error.to_string(),
        "VST3 state is shorter than its own header declares"
    );
}

#[test]
fn an_empty_blob_is_refused_rather_than_read_as_two_empty_chunks() {
    assert!(decode_state(&[]).is_err());
    assert!(decode_state(b"SDV3").is_err());
}

#[test]
fn a_refused_split_restore_does_not_reach_the_controller() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);
    state.state_calls.lock().expect("state calls mutex").clear();
    state.refuses_set_state.store(true, Ordering::Release);

    wrapper
        .set_state(&encode_state(b"processor-state", b"editor-state"))
        .expect_err("the processor refused the chunk");

    assert_eq!(
        *state.state_calls.lock().expect("state calls mutex"),
        [StateCall::Component]
    );
}

#[test]
fn an_empty_controller_chunk_preserves_the_split_controllers_state() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);
    *state.controller_chunk.lock().expect("chunk mutex") = b"existing-editor-state".to_vec();
    state.state_calls.lock().expect("state calls mutex").clear();

    wrapper
        .set_state(&encode_state(b"processor-state", b""))
        .expect("the processor takes the chunk");

    assert_eq!(
        *state.state_calls.lock().expect("state calls mutex"),
        [StateCall::Component, StateCall::ControllerComponent]
    );
    assert_eq!(
        *state.controller_chunk.lock().expect("chunk mutex"),
        b"existing-editor-state".to_vec()
    );
}
