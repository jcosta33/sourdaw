//! Host and editor parameter routes and enumeration.

use super::*;

// ── Parameters ──────────────────────────────────────────────────────────

/// VST3 forbids the controller from writing to the processor. The host mediates:
/// it tells the controller so the editor agrees, and it queues the same value
/// into the next block's `inputParameterChanges`, which is the processor's only
/// route.
#[test]
fn a_host_parameter_write_reaches_both_halves_by_their_own_routes() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);
    render(&mut wrapper, 1.0, 8);

    wrapper.set_parameter(GAIN_PARAM, 0.25);

    assert_eq!(
        state.controller_gain(),
        0.25,
        "the controller was not told, so its editor would show a stale value"
    );
    assert_eq!(
        state.processor_gain(),
        1.0,
        "the processor heard the write outside a block"
    );

    let output = render(&mut wrapper, 1.0, 8);

    assert_eq!(state.processor_gain(), 0.25);
    assert!(output.iter().all(|sample| (*sample - 0.25).abs() < 1e-6));
}

/// A user moving a control in the plugin's own editor is a `performEdit` from
/// the plugin. The processor never hears it unless the host carries it into the
/// next block — which is what makes an editor move audible.
#[test]
fn an_editor_gesture_reaches_the_processor_in_the_next_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    state.perform_edit_from_editor(0.5);
    let output = render(&mut wrapper, 1.0, 8);

    assert_eq!(state.processor_gain(), 0.5);
    assert!(output.iter().all(|sample| (*sample - 0.5).abs() < 1e-6));
}

/// A host write is the newer intent, so it must win over a gesture staged for
/// the same parameter in the same block rather than being overwritten by it.
#[test]
fn a_host_write_outranks_an_editor_gesture_in_the_same_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    state.perform_edit_from_editor(0.5);
    wrapper.process_with_parameter_updates(
        &[&[1.0; 8], &[1.0; 8]],
        &mut [&mut [0.0; 8], &mut [0.0; 8]],
        8,
        &[HostParameterUpdate {
            param_id: GAIN_PARAM,
            value: 0.125,
            sample_offset: 0,
        }],
    );

    assert_eq!(state.processor_gain(), 0.125);
}

/// Hidden parameters are the plugin's internals. A generic editor that lists
/// them shows the user controls the plugin's own author chose to hide.
#[test]
fn the_parameter_list_omits_hidden_parameters() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);

    let parameters = wrapper.get_parameters();

    assert_eq!(
        parameters.iter().map(|p| p.id).collect::<Vec<_>>(),
        vec![GAIN_PARAM, METER_PARAM]
    );
    assert_eq!(parameters[0].name, "Gain");
    assert_eq!(parameters[0].unit.as_deref(), Some("dB"));
    assert_eq!(parameters[0].min_value, 0.0);
    assert_eq!(parameters[0].max_value, 1.0);
    assert!(parameters[0].is_automatable);
}

/// The live parameter carries the step count and flags, and read-only still
/// folds out of automation. Its text is not read here: enumeration runs under
/// the control gate, and text is one controller callback per parameter.
#[test]
fn the_parameter_list_carries_step_count_and_flags_but_asks_for_no_text() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);
    let requests_before = state.text_requests.load(Ordering::Acquire);

    let parameters = wrapper.get_parameters();

    assert_eq!(
        state.text_requests.load(Ordering::Acquire),
        requests_before,
        "enumeration makes no text callback"
    );
    assert!(parameters
        .iter()
        .all(|parameter| parameter.display_text.is_none()));

    let gain = &parameters[0];
    assert_eq!(gain.step_count, 3);
    assert!(gain.is_list);
    assert!(!gain.is_read_only);

    let meter = &parameters[1];
    assert_eq!(meter.id, METER_PARAM);
    assert_eq!(meter.step_count, 0);
    assert!(!meter.is_list);
    assert!(meter.is_read_only);
    assert!(
        !meter.is_automatable,
        "a read-only parameter is never automatable"
    );
}

#[test]
fn the_text_of_a_value_comes_from_the_controller() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);

    assert_eq!(
        wrapper.parameter_value_text(GAIN_PARAM, 0.25).as_deref(),
        Some("0.25 dB")
    );
    assert_eq!(wrapper.parameter_value_text(METER_PARAM, 0.25), None);
}

/// The runtime owner queues a host write for the audio thread, and the audio
/// thread's queue is not something a separate controller object ever sees. This
/// is the seam that carries the same write to the editor, and a backend that
/// leaves it as the trait's no-op default leaves the plugin's own knob behind.
#[test]
fn a_host_write_shown_to_the_editor_reaches_the_controller() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);

    wrapper.apply_host_parameter_write_to_editor(GAIN_PARAM, 0.25);

    assert_eq!(state.controller_gain(), 0.25);
    assert_eq!(
        state.processor_gain(),
        1.0,
        "the processor heard a write that belongs to the editor's route"
    );
}

/// A non-finite value has no normalised meaning, and handing one to a plugin is
/// how a NaN reaches the output bus.
#[test]
fn a_non_finite_parameter_write_is_refused() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    wrapper.set_parameter(GAIN_PARAM, f64::NAN);

    assert_eq!(state.controller_gain(), 1.0);
}
