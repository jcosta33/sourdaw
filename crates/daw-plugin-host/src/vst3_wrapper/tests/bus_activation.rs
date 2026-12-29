//! Bus activation, frozen layouts, and restart negotiation.

use super::*;

#[test]
fn detector_activation_rejects_a_descriptor_changed_by_set_active() {
    let state = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    let Ok(AudioPortIdentity::Vst3Live(original)) =
        wrapper.audio_ports().expect("settled layout")[1].availability
    else {
        panic!("the original mono auxiliary input has a live identity");
    };

    state
        .widen_detector_during_activation
        .store(true, Ordering::Release);
    let result = wrapper.prepare_detector_input(original);
    assert!(matches!(
        result,
        Err(Vst3Error::DetectorSetupRefused { .. })
    ));
    let inputs = state.active_buses(BusDirections_::kInput as int32);
    assert_eq!(inputs, [true, false], "recovery preserves programme only");
    assert!(wrapper.is_activated());
    assert_eq!(
        wrapper.audio_ports().expect("renegotiated layout")[1].channels,
        Some(2)
    );
    assert!(wrapper.prepare_detector_input(original).unwrap().is_none());
    assert_eq!(render(&mut wrapper, 0.25, 8), vec![0.25; 8]);
    assert!(!state.active_null_buffer_violation.load(Ordering::Acquire));
}

/// Bus activation must drive `activateBus` strictly from the frozen `BusLayout`
/// negotiated by `negotiate_bus_layout`. A component that only reorders its
/// descriptors in `setBusArrangements` makes the changed descriptions
/// unavailable while activation still follows the frozen mapping.
#[test]
fn audio_bus_activation_follows_the_frozen_layout_when_bus_info_changes_after_negotiation() {
    let state = FakeState::with_buses(
        vec![
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
        vec![
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    let reordered = vec![
        FakeBus::main(SpeakerArr::kStereo),
        FakeBus::aux(SpeakerArr::kStereo),
    ];
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: reordered.clone(),
        outputs: reordered,
    });
    let mut wrapper = load(&state, COMBINED_CID);

    assert_eq!(
        wrapper.audio_ports(),
        Err(AudioPortLayoutUnavailable::ChangedDuringNegotiation {
            legacy_programme: crate::traits::LegacyProgramme {
                input_channels: 2,
                output_channels: 2,
            },
        }),
    );
    render(&mut wrapper, 1.0, 8);

    let expected_frozen = vec![
        BusGeometry {
            channels: 2,
            is_main: false,
            default_active: false,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
    ];
    assert_eq!(wrapper.bus_layout.inputs, expected_frozen);
    assert_eq!(wrapper.bus_layout.outputs, expected_frozen);
    assert_eq!(
        state.audio_bus_activations(),
        vec![
            (BusDirections_::kInput as int32, 0, false),
            (BusDirections_::kInput as int32, 1, true),
            (BusDirections_::kOutput as int32, 0, false),
            (BusDirections_::kOutput as int32, 1, true),
        ]
    );
    assert_eq!(state.observed_inputs(), vec![unfed(2), fed(2)]);
    assert_eq!(state.observed_outputs(), vec![unfed(2), fed(2)]);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// `setBusArrangements` may change the component's audio bus count, not only
/// reorder its rows. The host froze its row table from the declared count
/// before the call, so a changed count would leave ProcessData short of the
/// buses the component now reports, or activation calling `activateBus` on
/// rows the component no longer has. Load refuses before any activation or
/// processing setup, whether or not the plugin accepted the arrangements.
#[test]
fn audio_bus_count_changes_after_arrangement_negotiation_are_refused() {
    let main = || vec![FakeBus::main(SpeakerArr::kStereo)];
    let main_and_aux = || {
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ]
    };
    let reordered_two = || {
        vec![
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ]
    };
    let reordered_three = || {
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ]
    };
    let cases = [
        (
            "outputs grow 1 to 2",
            main(),
            main(),
            main(),
            main_and_aux(),
            BusDirection::Output,
            1,
            2,
        ),
        (
            "outputs shrink 2 to 1",
            main(),
            main_and_aux(),
            main(),
            main(),
            BusDirection::Output,
            2,
            1,
        ),
        (
            "inputs grow 1 to 2",
            main(),
            main(),
            main_and_aux(),
            main(),
            BusDirection::Input,
            1,
            2,
        ),
        (
            "inputs shrink 2 to 1",
            main_and_aux(),
            main(),
            main(),
            main(),
            BusDirection::Input,
            2,
            1,
        ),
        (
            "both directions grow 2 to 3",
            reordered_two(),
            reordered_two(),
            reordered_three(),
            reordered_three(),
            BusDirection::Input,
            2,
            3,
        ),
    ];

    for refuses_arrangements in [false, true] {
        for (
            label,
            inputs,
            outputs,
            settled_inputs,
            settled_outputs,
            direction,
            declared,
            settled,
        ) in &cases
        {
            let state = FakeState::with_buses(inputs.clone(), outputs.clone());
            state
                .refuses_arrangements
                .store(refuses_arrangements, Ordering::Release);
            *state
                .buses_after_arrangements
                .lock()
                .expect("bus mutation mutex") = Some(FakeBuses {
                inputs: settled_inputs.clone(),
                outputs: settled_outputs.clone(),
            });

            let error = try_load(&state, COMBINED_CID).err().unwrap_or_else(|| {
                panic!(
                    "{label} (refuses_arrangements={refuses_arrangements}): \
                     load must refuse a changed bus count"
                )
            });
            assert!(
                matches!(
                    &error,
                    Vst3Error::BusLayout(BusLayoutError::ChangedAudioBusCount {
                        name,
                        direction: got_direction,
                        declared: got_declared,
                        settled: got_settled,
                    }) if name == "Fake Plugin"
                        && got_direction == direction
                        && got_declared == declared
                        && got_settled == settled
                ),
                "{label} (refuses_arrangements={refuses_arrangements}): \
                 unexpected error: {error}"
            );
            assert!(
                state.audio_bus_activations().is_empty(),
                "{label} (refuses_arrangements={refuses_arrangements}): \
                 activateBus must not run after a count change"
            );
            assert_eq!(
                state.setup_calls.load(Ordering::Acquire),
                0,
                "{label} (refuses_arrangements={refuses_arrangements})"
            );
            assert_eq!(
                state.set_active_calls.load(Ordering::Acquire),
                0,
                "{label} (refuses_arrangements={refuses_arrangements})"
            );
        }
    }
}

/// When a secondary bus starts active by default — either because the plugin
/// marked it `kMain` or set `kDefaultActive` on a `kAux` bus — and refuses
/// `activateBus(..., 0)`, loading must fail before activation rather than
/// handing an active output bus a null `channelBuffers32` pointer on the audio
/// thread.
#[test]
fn a_default_active_secondary_bus_that_refuses_deactivation_is_refused_at_load() {
    let cases = [
        (
            "multi-kMain kResultFalse",
            FakeBus::main(SpeakerArr::kStereo),
            kResultFalse,
        ),
        (
            "multi-kMain kNotImplemented",
            FakeBus::main(SpeakerArr::kStereo),
            kNotImplemented,
        ),
        (
            "default-active kAux kResultFalse",
            FakeBus::default_active_aux(SpeakerArr::kStereo),
            kResultFalse,
        ),
    ];

    for (label, secondary_output, refusal) in cases {
        let state = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo), secondary_output],
        );
        state.activate_bus_result.store(refusal, Ordering::Release);

        let error = try_load(&state, COMBINED_CID)
            .err()
            .unwrap_or_else(|| panic!("{label}: plugin should be refused at load"));
        assert!(
            matches!(
                &error,
                Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                    name,
                    direction: BusDirection::Output,
                    bus_index: 1,
                    channels: 2,
                }) if name == "Fake Plugin"
            ),
            "{label}: unexpected error: {error}"
        );
        assert_eq!(
            state.set_active_calls.load(Ordering::Acquire),
            0,
            "{label}: component.setActive(1) must not run after bus deactivation refusal (err={error})"
        );
    }
}

/// Plugins with an already-inactive `kAux` sidechain whose `activateBus`
/// returns `kNotImplemented` must still load and render cleanly without
/// regressing.
#[test]
fn an_inactive_aux_bus_still_loads_when_activate_bus_returns_not_implemented() {
    let state = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    state
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);

    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.observed_inputs(), vec![fed(2), unfed(1)]);
    assert_eq!(state.observed_outputs(), vec![fed(2)]);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// A secondary output bus whose `getBusInfo` fails or reports an unknown
/// `busType`, while `getBusArrangement` still reports `channels > 0`, must fail
/// closed as default-active: if `activateBus(..., 0)` refuses deactivation,
/// loading fails with `UnstoppableSecondaryBus` before `setActive(1)`; if
/// deactivation succeeds, bus 1 is deactivated and loading succeeds cleanly.
#[test]
fn an_undescribed_or_unknown_type_secondary_bus_fails_closed_on_deactivation() {
    use crate::traits::AudioPortUnavailable;

    let cases = [
        (
            "getBusInfo fails",
            FakeBus::undescribed(SpeakerArr::kStereo),
            AudioPortUnavailable::UnreadableMetadata,
        ),
        (
            "unknown busType",
            FakeBus::unknown_type(SpeakerArr::kStereo, 99),
            AudioPortUnavailable::UnsupportedLayout,
        ),
    ];

    for (label, secondary_output, reason) in cases {
        let refusing = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo), secondary_output],
        );
        refusing
            .activate_bus_result
            .store(kResultFalse, Ordering::Release);

        let error = try_load(&refusing, COMBINED_CID)
            .err()
            .unwrap_or_else(|| panic!("{label}: refusing deactivation should refuse load"));
        assert!(
            matches!(
                &error,
                Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                    name,
                    direction: BusDirection::Output,
                    bus_index: 1,
                    channels: 2,
                }) if name == "Fake Plugin"
            ),
            "{label}: unexpected error: {error}"
        );
        assert_eq!(
            refusing.set_active_calls.load(Ordering::Acquire),
            0,
            "{label}: component.setActive(1) must not run after bus deactivation refusal"
        );

        let accepting = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo), secondary_output],
        );
        let mut wrapper = load(&accepting, COMBINED_CID);
        let ports = wrapper
            .audio_ports()
            .expect("the component's other ports were readable");
        assert_eq!(ports.len(), 3);
        assert_eq!(ports[2].channels, Some(2));
        assert_eq!(ports[2].availability, Err(reason), "{label}");
        render(&mut wrapper, 1.0, 8);

        assert_eq!(
            accepting.audio_bus_activations(),
            vec![
                (BusDirections_::kInput as int32, 0, true),
                (BusDirections_::kOutput as int32, 0, true),
                (BusDirections_::kOutput as int32, 1, false),
            ],
            "{label}: bus 1 must be explicitly deactivated"
        );
        assert_eq!(
            accepting.active_buses(BusDirections_::kOutput as int32),
            vec![true, false],
            "{label}"
        );
        assert_eq!(accepting.observed_outputs(), vec![fed(2), unfed(2)]);
        assert!(
            !accepting
                .active_null_buffer_violation
                .load(Ordering::Acquire),
            "{label}: an active bus with channels > 0 received a null channelBuffers32 pointer"
        );
    }
}

/// VST3 `setActive(0)` does not reset per-bus activation state. If output bus 0
/// was activated as `kMain` on initial load and a subsequent `kIoChanged` swaps
/// outputs to `[kAux(stereo, flags=0), kMain(stereo)]`, refusing to deactivate
/// bus 0 must fail `apply_component_restart()` with `UnstoppableSecondaryBus`
/// and leave the wrapper inactive rather than running `process` with an active
/// null bus.
#[test]
fn a_previously_activated_bus_that_becomes_aux_after_io_changed_must_deactivate() {
    let _service = service_change_hint_test_guard();
    use crate::traits::{AudioPortConnection, AudioPortDirection, AudioPortLayoutUnavailable};
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    // After `kIoChanged`, bus 0 becomes `kAux` with `flags = 0`, yet stays
    // active from the initial `activateBus(Output, 0, 1)`.
    let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    still_active_aux.active = true;
    state.buses.lock().expect("bus mutex").outputs =
        vec![still_active_aux, FakeBus::main(SpeakerArr::kStereo)];
    state
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    state.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("refusing to deactivate previously activated bus 0 must fail restart");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 0,
                channels: 2,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert!(
        !wrapper.activated,
        "wrapper must stay inactive after restart refusal"
    );
    assert_eq!(
        wrapper.audio_ports(),
        Err(AudioPortLayoutUnavailable::Inactive)
    );
    render(&mut wrapper, 1.0, 8);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );

    // Positive control: when deactivation succeeds, restart adopts bus 1 cleanly.
    let ok_state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut ok_wrapper = load(&ok_state, COMBINED_CID);
    let original_output = ok_wrapper
        .audio_ports()
        .unwrap()
        .iter()
        .find(|port| port.direction == AudioPortDirection::Output)
        .unwrap()
        .availability
        .as_ref()
        .unwrap()
        .clone();
    render(&mut ok_wrapper, 1.0, 8);

    ok_state.buses.lock().expect("bus mutex").outputs =
        vec![still_active_aux, FakeBus::main(SpeakerArr::kStereo)];
    ok_state.request_io_changed();

    assert_eq!(ok_wrapper.apply_component_restart().ok(), Some(true));
    assert!(ok_wrapper.activated);
    let output_ports: Vec<_> = ok_wrapper
        .audio_ports()
        .unwrap()
        .iter()
        .filter(|port| port.direction == AudioPortDirection::Output)
        .collect();
    assert!(output_ports
        .iter()
        .all(|port| port.availability.as_ref().unwrap() != &original_output));
    assert_eq!(
        output_ports[0].connection,
        AudioPortConnection::Disconnected
    );
    assert_eq!(output_ports[1].connection, AudioPortConnection::Programme);
    render(&mut ok_wrapper, 1.0, 8);
    assert_eq!(
        ok_state.active_buses(BusDirections_::kOutput as int32),
        vec![false, true]
    );
    assert_eq!(ok_state.observed_outputs(), vec![unfed(2), fed(2)]);
    assert!(
        !ok_state
            .active_null_buffer_violation
            .load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// Oversized multi-byte plugin names must not make a layout refusal line
/// unbounded, and normal-length names must pass through intact. Both
/// `take_service_change` and `take_layout_refusal_report` share the bound and
/// preserve the trailing block-handling suffix on valid UTF-8 boundaries.
#[test]
fn a_layout_refusal_with_an_oversized_plugin_name_is_bounded() {
    let trigger_unstoppable_bus_refusal = |plugin_name: &str| {
        let state = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo)],
        );
        let instance = Vst3Instance::create(
            None,
            &factory_for(&state),
            Vst3HostContext::new(),
            &COMBINED_CID,
            plugin_name,
        )
        .expect("the fake plugin instantiates");
        let mut wrapper = Vst3Wrapper::activated(instance, COMBINED_CID, 48_000.0)
            .expect("the fake plugin activates");
        render(&mut wrapper, 1.0, 8);

        let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
        still_active_aux.active = true;
        state.buses.lock().expect("bus mutex").outputs =
            vec![still_active_aux, FakeBus::main(SpeakerArr::kStereo)];
        state
            .activate_bus_result
            .store(kResultFalse, Ordering::Release);
        state.request_io_changed();

        wrapper
            .apply_component_restart()
            .expect_err("refusing to deactivate previously activated bus 0 must fail restart");
        wrapper
    };

    let oversized_name = "é".repeat(300);
    let mut oversized_wrapper = trigger_unstoppable_bus_refusal(&oversized_name);
    let expected_suffix = "; its blocks pass through unprocessed";

    match oversized_wrapper.take_service_change() {
        Some(crate::traits::ServiceChange::OutOfService { reason }) => {
            assert!(
                reason.len() <= MAX_LAYOUT_REFUSAL_LINE_BYTES,
                "service change reason length {} exceeds {}",
                reason.len(),
                MAX_LAYOUT_REFUSAL_LINE_BYTES
            );
            assert!(
                reason.ends_with(expected_suffix),
                "service change reason lost its suffix: {reason}"
            );
            assert!(
                reason.contains("..."),
                "oversized service change reason was not truncated with ellipsis: {reason}"
            );
        }
        other => panic!("expected OutOfService, got {other:?}"),
    }

    let report = oversized_wrapper
        .take_layout_refusal_report()
        .expect("expected a layout refusal report");
    assert!(
        report.len() <= MAX_LAYOUT_REFUSAL_LINE_BYTES,
        "layout refusal report length {} exceeds {}",
        report.len(),
        MAX_LAYOUT_REFUSAL_LINE_BYTES
    );
    assert!(
        report.ends_with(expected_suffix),
        "layout refusal report lost its suffix: {report}"
    );
    assert!(
        report.contains("..."),
        "oversized layout refusal report was not truncated with ellipsis: {report}"
    );

    let mut normal_wrapper = trigger_unstoppable_bus_refusal("Fake Plugin");
    match normal_wrapper.take_service_change() {
        Some(crate::traits::ServiceChange::OutOfService { reason }) => {
            assert!(
                !reason.contains("..."),
                "normal-length name should not be truncated: {reason}"
            );
            assert!(
                reason.contains("Fake Plugin"),
                "normal-length name should be preserved: {reason}"
            );
            assert!(
                reason.ends_with(expected_suffix),
                "normal-length reason should keep its suffix: {reason}"
            );
        }
        other => panic!("expected OutOfService for normal plugin, got {other:?}"),
    }
}

/// When a secondary bus fails BOTH `getBusInfo` and `getBusArrangement`, its
/// channel width is unknown (not confirmed empty), so refusing
/// `activateBus(..., 0)` must still fail closed with `UnstoppableSecondaryBus`
/// before `setActive(1)`, while confirmed zero-channel buses remain accepted.
#[test]
fn a_secondary_bus_failing_both_bus_info_and_arrangement_fails_closed_on_deactivation() {
    let refusing = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::undescribed_and_unarranged(),
        ],
    );
    refusing
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);

    let error = try_load(&refusing, COMBINED_CID)
        .err()
        .expect("unknown-width secondary bus refusing deactivation must refuse load");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 0,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert_eq!(
        refusing.set_active_calls.load(Ordering::Acquire),
        0,
        "component.setActive(1) must not run after bus deactivation refusal"
    );

    // Successful deactivation still cannot supply the missing ABI width.
    let accepting = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::undescribed_and_unarranged(),
        ],
    );
    let error = try_load(&accepting, COMBINED_CID)
        .err()
        .expect("a deactivated row still requires a known width");
    assert!(matches!(
        error,
        Vst3Error::BusLayout(BusLayoutError::UnknownAudioBusWidth {
            direction: BusDirection::Output,
            bus_index: 1,
            ..
        })
    ));
    assert_eq!(accepting.setup_calls.load(Ordering::Acquire), 0);
    assert_eq!(accepting.set_active_calls.load(Ordering::Acquire), 0);
    assert_eq!(
        accepting.audio_bus_activations(),
        vec![
            (BusDirections_::kInput as int32, 0, true),
            (BusDirections_::kOutput as int32, 0, true),
            (BusDirections_::kOutput as int32, 1, false),
        ]
    );
    assert_eq!(
        accepting.active_buses(BusDirections_::kOutput as int32),
        vec![true, false]
    );

    // Confirmed 0-channel secondary bus still loads when activateBus returns kNotImplemented.
    let confirmed_empty = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kEmpty),
        ],
    );
    confirmed_empty
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);
    let mut empty_wrapper = load(&confirmed_empty, COMBINED_CID);
    render(&mut empty_wrapper, 1.0, 8);
    assert_eq!(confirmed_empty.observed_outputs(), vec![fed(2), unfed(0)]);
}
