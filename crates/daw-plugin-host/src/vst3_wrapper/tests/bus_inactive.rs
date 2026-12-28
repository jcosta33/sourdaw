//! Inactive-bus and deactivation edge cases.

use super::*;

#[test]
fn fallback_bus_width_is_read_after_arrangement_negotiation() {
    let buses = |aux| {
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus {
                arrangement_result: kNotImplemented,
                ..FakeBus::aux(aux)
            },
        ]
    };
    let state = FakeState::with_buses(buses(SIX_CHANNELS), buses(SpeakerArr::kMono));
    state.refuses_arrangements.store(true, Ordering::Release);
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: buses(SpeakerArr::kMono),
        outputs: buses(SIX_CHANNELS),
    });

    let mut wrapper = load(&state, COMBINED_CID);
    {
        let settled = state.buses.lock().expect("bus mutex");
        assert_eq!(settled.inputs[1].channels(), 1);
        assert_eq!(settled.outputs[1].channels(), 6);
    }
    render(&mut wrapper, 0.25, 8);
    assert_eq!(state.observed_outputs(), [fed(2), unfed(6)]);
    assert_eq!(state.observed_inputs(), [fed(2), unfed(1)]);
}

#[test]
fn a_pre_negotiation_width_cannot_replace_missing_settled_metadata() {
    let inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
    let main = FakeBus::main(SpeakerArr::kStereo);
    let aux = FakeBus {
        arrangement_result: kNotImplemented,
        ..FakeBus::aux(SpeakerArr::kMono)
    };
    let state = FakeState::with_buses(inputs.clone(), vec![main, aux]);
    state.refuses_arrangements.store(true, Ordering::Release);
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs,
        outputs: vec![
            main,
            FakeBus {
                describe_result: kNotImplemented,
                ..aux
            },
        ],
    });

    let error = try_load(&state, COMBINED_CID)
        .err()
        .expect("the settled bus must report a width");
    assert!(matches!(
        error,
        Vst3Error::BusLayout(BusLayoutError::UnknownAudioBusWidth {
            direction: BusDirection::Output,
            bus_index: 1,
            ..
        })
    ));
    assert_eq!(state.setup_calls.load(Ordering::Acquire), 0);
    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 0);
}

#[test]
fn inactive_bus_width_uses_the_accepted_arrangement_or_a_bounded_raw_count() {
    for (raw, arrangement, arrangement_result, expected) in [
        (64, SpeakerArrangement::MAX, kResultFalse, 64),
        (65, SIX_CHANNELS, kResultOk, 6),
    ] {
        let state = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![
                FakeBus::main(SpeakerArr::kStereo),
                FakeBus {
                    reported_channels: Some(raw),
                    arrangement_result,
                    ..FakeBus::aux(arrangement)
                },
            ],
        );
        state.refuses_arrangements.store(true, Ordering::Release);
        let mut wrapper = load(&state, COMBINED_CID);
        render(&mut wrapper, 0.25, 8);
        let observed = state.observed_outputs();
        assert_eq!(observed, vec![fed(2), unfed(expected)]);
        if expected == 64 {
            assert_eq!(observed[1].silence_flags, u64::MAX);
        }
    }

    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus {
                reported_channels: Some(65),
                arrangement_result: kResultFalse,
                ..FakeBus::aux(SpeakerArrangement::MAX)
            },
        ],
    );
    let error = try_load(&state, COMBINED_CID)
        .err()
        .expect("the host cannot describe a 65-channel inactive row");
    assert!(matches!(
        error,
        Vst3Error::BusLayout(BusLayoutError::UnrepresentableAudioBusWidth {
            direction: BusDirection::Output,
            bus_index: 1,
            channels: 65,
            ..
        })
    ));
    assert_eq!(state.setup_calls.load(Ordering::Acquire), 0);
    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 0);
}

#[test]
fn an_audio_bus_count_above_64_is_refused_before_processing_setup() {
    let outputs = |count| {
        let mut buses = vec![FakeBus::aux(SpeakerArr::kMono); count];
        buses[0] = FakeBus::main(SpeakerArr::kStereo);
        buses
    };
    let state = FakeState::with_buses(vec![FakeBus::main(SpeakerArr::kStereo)], outputs(64));
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 0.25, 8);
    let observed = state.observed_outputs();
    assert_eq!(observed.len(), 64);
    assert_eq!(observed[0], fed(2));
    assert!(observed[1..].iter().all(|row| *row == unfed(1)));

    let too_many = FakeState::with_buses(vec![FakeBus::main(SpeakerArr::kStereo)], outputs(65));
    let changed = FakeState::with_buses(vec![FakeBus::main(SpeakerArr::kStereo)], outputs(64));
    *changed
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: vec![FakeBus::main(SpeakerArr::kStereo)],
        outputs: outputs(65),
    });
    for state in [too_many, changed] {
        let error = try_load(&state, COMBINED_CID)
            .err()
            .expect("the host must refuse instead of truncating to 64 rows");
        assert!(matches!(
            error,
            Vst3Error::BusLayout(BusLayoutError::InvalidAudioBusCount {
                direction: BusDirection::Output,
                count: 65,
                ..
            })
        ));
        assert_eq!(state.setup_calls.load(Ordering::Acquire), 0);
        assert_eq!(state.set_active_calls.load(Ordering::Acquire), 0);
    }
}

/// A confirmed 0-channel `kMain` secondary output bus whose deactivation
/// returns `kNotImplemented` is tolerated while empty, yet remains active in
/// the plugin. If a subsequent `kIoChanged` widens it to a 2-channel `kAux`
/// (`flags = 0`) while still active, `apply_component_restart()` must require
/// deactivation and refuse if `activateBus(..., 0)` fails.
#[test]
fn a_zero_channel_default_active_bus_that_widens_to_aux_on_io_changed_must_deactivate() {
    let _service = service_change_hint_test_guard();
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kEmpty),
        ],
    );
    state
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    // Bus 1 was never deactivated (`active: true`) and widens to stereo `kAux` (`flags = 0`).
    let mut widened_still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    widened_still_active_aux.active = true;
    state.buses.lock().expect("bus mutex").outputs =
        vec![FakeBus::main(SpeakerArr::kStereo), widened_still_active_aux];
    state.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("widened previously default-active bus 1 refusing deactivation must fail");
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
        "unexpected error: {error}"
    );
    assert!(
        !wrapper.activated,
        "wrapper must stay inactive after restart refusal"
    );
    render(&mut wrapper, 1.0, 8);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );

    // Positive control: once deactivation returns kResultOk, restart succeeds cleanly.
    state
        .activate_bus_result
        .store(kResultOk, Ordering::Release);
    state.request_io_changed();
    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));
    assert!(wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false]
    );
    assert_eq!(state.observed_outputs(), vec![fed(2), unfed(2)]);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// When an earlier error aborts a `kIoChanged` pass before output bus 1 is
/// deactivated — either `UnfeedableMainBus` during negotiation or
/// `UnstoppableSecondaryBus` on an input bus — output bus 1's `default_active`
/// bit must already be recorded so a follow-up `kIoChanged` relabeling that
/// still-active bus to `kAux` (`flags = 0`) still requires deactivation.
#[test]
fn a_default_active_bus_skipped_by_an_earlier_restart_error_still_requires_deactivation() {
    let _service = service_change_hint_test_guard();
    // Subcase 1: `UnfeedableMainBus` on input aborts before `activate_audio_buses` runs.
    let unfeedable_case = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&unfeedable_case, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    {
        let mut buses = unfeedable_case.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SIX_CHANNELS)];
        buses.outputs = vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ];
    }
    unfeedable_case
        .refuses_arrangements
        .store(true, Ordering::Release);
    unfeedable_case.request_io_changed();
    assert!(matches!(
        wrapper.apply_component_restart(),
        Err(Vst3Error::BusLayout(BusLayoutError::UnfeedableMainBus {
            direction: BusDirection::Input,
            channels: 6,
            ..
        }))
    ));
    assert!(!wrapper.activated);

    // Follow-up `kIoChanged`: input returns to stereo; still-active output bus 1
    // is relabeled `kAux` (`flags = 0`) and refuses deactivation.
    let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    still_active_aux.active = true;
    {
        let mut buses = unfeedable_case.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
        buses.outputs = vec![FakeBus::main(SpeakerArr::kStereo), still_active_aux];
    }
    unfeedable_case
        .refuses_arrangements
        .store(false, Ordering::Release);
    unfeedable_case
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    unfeedable_case.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("output bus 1 from aborted negotiation pass must still require deactivation");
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
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert!(
        !unfeedable_case
            .active_null_buffer_violation
            .load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );

    // Subcase 2: `UnstoppableSecondaryBus` on input bus 1 aborts before output
    // `activate_audio_buses` runs, while output bus 1 was `default_active`.
    let input_abort_case = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&input_abort_case, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    {
        let mut buses = input_abort_case.buses.lock().expect("bus mutex");
        buses.inputs = vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ];
        buses.outputs = vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ];
    }
    input_abort_case
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    input_abort_case.request_io_changed();
    assert!(matches!(
        wrapper.apply_component_restart(),
        Err(Vst3Error::BusLayout(
            BusLayoutError::UnstoppableSecondaryBus {
                direction: BusDirection::Input,
                bus_index: 1,
                channels: 2,
                ..
            }
        ))
    ));
    assert!(!wrapper.activated);

    // Follow-up `kIoChanged`: input drops bus 1, output relabels still-active
    // bus 1 to `kAux` (`flags = 0`) and still refuses deactivation.
    {
        let mut buses = input_abort_case.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
        buses.outputs = vec![FakeBus::main(SpeakerArr::kStereo), still_active_aux];
    }
    input_abort_case.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("output bus 1 skipped by input-bus refusal must still require deactivation");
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
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert!(
        !input_abort_case
            .active_null_buffer_violation
            .load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// A `ChangedAudioBusCount` refusal returns before the settled rows can be
/// described, but every row the settled counts report may already be active.
/// Seed all of them so a follow-up `kIoChanged` that relabels a still-active
/// row `kAux` (`flags = 0`) still requires deactivation rather than processing
/// it with the inactive null-slot table.
#[test]
fn a_changed_bus_count_refusal_still_requires_deactivation_of_a_settled_bus() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    // The first `kIoChanged` pass grows outputs 1 -> 2 inside
    // `setBusArrangements`, so the settled count is refused.
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: vec![FakeBus::main(SpeakerArr::kStereo)],
        outputs: vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    });
    state.request_io_changed();
    let error = wrapper
        .apply_component_restart()
        .expect_err("a changed output bus count must refuse the restart");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::ChangedAudioBusCount {
                direction: BusDirection::Output,
                declared: 1,
                settled: 2,
                ..
            })
        ),
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);

    // Follow-up `kIoChanged`: both outputs are declared again, and the
    // still-active output bus 1 is relabeled `kAux` (`flags = 0`) and refuses
    // deactivation.
    let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    still_active_aux.active = true;
    {
        let mut buses = state.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
        buses.outputs = vec![FakeBus::main(SpeakerArr::kStereo), still_active_aux];
    }
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = None;
    state
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    state.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("the settled active output bus 1 must still require deactivation");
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
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// An `InvalidAudioBusCount` refusal returns before any settled rows can be
/// described, so all 64 row bits in both directions must be seeded
/// conservatively. A follow-up `kIoChanged` that relabels a still-active row
/// `kAux` (`flags = 0`) must still require deactivation rather than processing
/// it with the inactive null-slot table.
#[test]
fn an_invalid_audio_bus_count_refusal_still_requires_deactivation_of_a_settled_bus() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    // The first `kIoChanged` pass grows outputs 1 -> 65 inside
    // `setBusArrangements`, which is outside the host's supported bus count.
    let mut grown_outputs = vec![FakeBus::aux(SpeakerArr::kMono); 65];
    grown_outputs[0] = FakeBus::main(SpeakerArr::kStereo);
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: vec![FakeBus::main(SpeakerArr::kStereo)],
        outputs: grown_outputs,
    });
    state.request_io_changed();
    let error = wrapper
        .apply_component_restart()
        .expect_err("an output bus count above 64 must refuse the restart");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::InvalidAudioBusCount {
                direction: BusDirection::Output,
                count: 65,
                ..
            })
        ),
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);

    // Follow-up `kIoChanged`: both outputs are declared again, and the
    // still-active output bus 1 is relabeled `kAux` (`flags = 0`) and refuses
    // deactivation.
    let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    still_active_aux.active = true;
    {
        let mut buses = state.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
        buses.outputs = vec![FakeBus::main(SpeakerArr::kStereo), still_active_aux];
    }
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = None;
    state
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    state.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("the settled active output bus 1 must still require deactivation");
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
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// Once a secondary bus is explicitly deactivated with `kResultOk`, its bit in
/// `active_output_buses` must be cleared so a later `kIoChanged` that turns it
/// into an inactive `kAux` (`flags = 0`) whose `activateBus` returns
/// `kNotImplemented` still restarts cleanly instead of refusing as if the bus
/// were still active.
#[test]
fn a_deactivated_secondary_bus_that_becomes_inactive_aux_on_io_changed_stays_accepted() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false]
    );

    state.buses.lock().expect("bus mutex").outputs = vec![
        FakeBus::main(SpeakerArr::kStereo),
        FakeBus::aux(SpeakerArr::kStereo),
    ];
    state
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);
    state.request_io_changed();

    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));
    assert!(wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert_eq!(state.observed_outputs(), vec![fed(2), unfed(2)]);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// Calling `activate_audio_buses` directly without a prior `negotiate_bus_layout`
/// pass must still seed every `default_active` bus bit into `previously_active`
/// up front, including a tolerated 0-channel bus and any `default_active` bus
/// appearing after an early deactivation refusal.
#[test]
fn activate_audio_buses_seeds_default_active_bits_without_prior_negotiation() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kEmpty),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    state
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);
    let component = ComWrapper::new(FakeCombined {
        state: Arc::clone(&state),
    })
    .to_com_ptr::<IComponent>()
    .expect("IComponent");

    let tolerated_empty_secondary = [
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 0,
            is_main: false,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut active_mask = 0u64;
    // SAFETY: `component` is a live inactive fake component and `buses` matches its layout.
    let result = unsafe {
        activate_audio_buses(
            &component,
            BusDirection::Output,
            &tolerated_empty_secondary,
            permitted_programme_row(&tolerated_empty_secondary).map(ProgrammeBinding::legacy),
            &mut active_mask,
            "Fake Plugin",
        )
    };
    assert!(result.is_ok(), "unexpected error: {result:?}");
    assert_eq!(
        active_mask, 0b11,
        "default-active bus 1 must stay seeded when deactivation returns kNotImplemented"
    );

    let early_refusal_before_bus_2 = [
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: false,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: false,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut active_mask = 0u64;
    // SAFETY: `component` is a live inactive fake component and `buses` matches its layout.
    let error = unsafe {
        activate_audio_buses(
            &component,
            BusDirection::Output,
            &early_refusal_before_bus_2,
            permitted_programme_row(&early_refusal_before_bus_2).map(ProgrammeBinding::legacy),
            &mut active_mask,
            "Fake Plugin",
        )
    }
    .expect_err("bus 1 refusal must return UnstoppableSecondaryBus");
    assert!(
        matches!(
            &error,
            BusLayoutError::UnstoppableSecondaryBus {
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 2,
                ..
            }
        ),
        "unexpected error: {error}"
    );
    assert_eq!(
        active_mask, 0b111,
        "default-active bus 2 must be seeded before bus 1 returns early"
    );
}

/// Even if a forged `BusGeometry` slice violates the single-main or
/// `HOST_CHANNELS` invariant, `point_buses_at_scratch` never hands `scratch`
/// to a second main bus or to any bus wider than `HOST_CHANNELS`.
#[test]
fn point_buses_at_scratch_guards_against_duplicate_and_oversized_main_buses() {
    let mut ch0 = [0.0f32; 4];
    let mut ch1 = [0.0f32; 4];
    let mut scratch_ptrs = [ch0.as_mut_ptr(), ch1.as_mut_ptr()];
    let scratch = scratch_ptrs.as_mut_ptr();

    // Duplicate 2-channel main buses: only bus 0 gets scratch.
    let dup_stereo = [
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut buffers = ProcessBusBuffers::new(&dup_stereo);
    // SAFETY: `scratch` addresses `HOST_CHANNELS` live channel pointers.
    unsafe {
        point_buses_at_scratch(
            &mut buffers,
            permitted_programme_row(&dup_stereo).map(ProgrammeBinding::legacy),
            scratch,
        )
    };
    assert_eq!(buffers.descriptors[0].numChannels, 2);
    assert_eq!(buffers.descriptors[0].silenceFlags, 0);
    // SAFETY: reading the pointer union field written by `point_buses_at_scratch`.
    let programme = unsafe { buffers.descriptors[0].__field0.channelBuffers32 };
    assert_eq!(programme, scratch);
    assert_eq!(buffers.descriptors[1].numChannels, 2);
    assert_eq!(buffers.descriptors[1].silenceFlags, silent_channel_flags(2));
    assert_inactive_table(&buffers.descriptors[1]);

    // 2-channel main followed by 6-channel main: bus 1 gets a six-slot inactive table.
    let stereo_then_surround = [
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 6,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut buffers = ProcessBusBuffers::new(&stereo_then_surround);
    // SAFETY: `scratch` addresses `HOST_CHANNELS` live channel pointers.
    unsafe {
        point_buses_at_scratch(
            &mut buffers,
            permitted_programme_row(&stereo_then_surround).map(ProgrammeBinding::legacy),
            scratch,
        )
    };
    assert_eq!(buffers.descriptors[0].silenceFlags, 0);
    // SAFETY: reading the pointer union field written by `point_buses_at_scratch`.
    let programme = unsafe { buffers.descriptors[0].__field0.channelBuffers32 };
    assert_eq!(programme, scratch);
    assert_eq!(buffers.descriptors[1].numChannels, 6);
    assert_eq!(buffers.descriptors[1].silenceFlags, silent_channel_flags(6));
    assert_inactive_table(&buffers.descriptors[1]);

    // Oversized main bus (6 channels) followed by a duplicate 2-channel main bus:
    // neither receives scratch.
    let oversized_then_stereo = [
        BusGeometry {
            channels: 6,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut buffers = ProcessBusBuffers::new(&oversized_then_stereo);
    // SAFETY: `scratch` addresses `HOST_CHANNELS` live channel pointers.
    unsafe {
        point_buses_at_scratch(
            &mut buffers,
            permitted_programme_row(&oversized_then_stereo).map(ProgrammeBinding::legacy),
            scratch,
        )
    };
    assert_eq!(buffers.descriptors[0].numChannels, 6);
    assert_eq!(buffers.descriptors[0].silenceFlags, silent_channel_flags(6));
    assert_inactive_table(&buffers.descriptors[0]);
    assert_eq!(buffers.descriptors[1].numChannels, 2);
    assert_eq!(buffers.descriptors[1].silenceFlags, silent_channel_flags(2));
    assert_inactive_table(&buffers.descriptors[1]);
    // SAFETY: the descriptor contains an initialized 32-bit table pointer.
    let first = unsafe { buffers.descriptors[0].__field0.channelBuffers32 };
    // SAFETY: the second descriptor also contains an initialized 32-bit table pointer.
    let second = unsafe { buffers.descriptors[1].__field0.channelBuffers32 };
    assert_ne!(first, second);

    // Exact boundary above HOST_CHANNELS (HOST_CHANNELS + 1 = 3): refused and
    // given an inactive table without using the 2-pointer scratch array.
    let one_over_host = [BusGeometry {
        channels: HOST_CHANNELS + 1,
        is_main: true,
        default_active: true,
        channels_known: true,
    }];
    let mut buffers = ProcessBusBuffers::new(&one_over_host);
    // SAFETY: `scratch` addresses `HOST_CHANNELS` live channel pointers.
    unsafe {
        point_buses_at_scratch(
            &mut buffers,
            permitted_programme_row(&one_over_host).map(ProgrammeBinding::legacy),
            scratch,
        )
    };
    assert_eq!(
        buffers.descriptors[0].numChannels,
        (HOST_CHANNELS + 1) as int32
    );
    assert_eq!(
        buffers.descriptors[0].silenceFlags,
        silent_channel_flags(HOST_CHANNELS + 1)
    );
    assert_inactive_table(&buffers.descriptors[0]);
}

fn assert_inactive_table(bus: &AudioBusBuffers) {
    // SAFETY: these descriptors were filled by point_buses_at_scratch.
    let table = unsafe { bus.__field0.channelBuffers32 };
    assert!(!table.is_null());
    // SAFETY: the non-null table was allocated for the descriptor's confirmed width.
    let slots = unsafe { std::slice::from_raw_parts(table, bus.numChannels as usize) };
    assert!(slots.iter().all(|slot| slot.is_null()));
}
