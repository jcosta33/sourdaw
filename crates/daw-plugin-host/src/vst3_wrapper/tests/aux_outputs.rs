//! VST3 auxiliary output discovery, bus activation, sample isolation,
//! invalidation, and zero-allocation audio callback verification.

use super::*;
use crate::traits::{HostedAuxOutput, HostedAuxOutputBinding, Vst3AuxOutputBinding};

fn aux_instrument_state(reordered: bool) -> Arc<FakeState> {
    let outputs = if reordered {
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ]
    } else {
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kStereo),
        ]
    };
    let state = FakeState::with_buses(Vec::new(), outputs);
    state.event_input_buses.store(1, Ordering::Release);
    if reordered {
        *state.custom_output_names.lock().unwrap() =
            vec![Some("Main"), Some("Return B"), Some("Mono Return")];
        *state.aux_output_values.lock().unwrap() = vec![
            vec![0.125, -0.0625],
            vec![-0.09375, 0.03125],
            vec![0.09375],
        ];
    } else {
        *state.custom_output_names.lock().unwrap() =
            vec![Some("Main"), Some("Mono Return"), Some("Return B")];
        *state.aux_output_values.lock().unwrap() = vec![
            vec![0.125, -0.0625],
            vec![0.09375],
            vec![-0.09375, 0.03125],
        ];
    }
    state
}

#[test]
fn aux_outputs_resolve_by_name_and_reject_invalid_or_ambiguous_ports() {
    let forward = aux_instrument_state(false);
    let wrapper = load(&forward, INSTRUMENT_CID);
    let options = wrapper.routable_aux_outputs();
    assert_eq!(options.len(), 2);
    assert_eq!(options[0].port_name, "Mono Return");
    assert_eq!(options[0].channel_count, 1);
    assert_eq!(options[1].port_name, "Return B");
    assert_eq!(options[1].channel_count, 2);

    assert_eq!(
        wrapper.resolve_aux_output_by_name("Mono Return"),
        Some((1, 1, wrapper.aux_output_layout_generation()))
    );
    assert_eq!(
        wrapper.resolve_aux_output_by_name("Return B"),
        Some((2, 2, wrapper.aux_output_layout_generation()))
    );
    assert!(wrapper.resolve_aux_output_by_name("").is_none());
    assert!(wrapper.resolve_aux_output_by_name("Missing").is_none());
    assert!(wrapper.resolve_aux_output_by_name("Main").is_none());

    // Reordered outputs still resolve by stable name.
    let reordered = aux_instrument_state(true);
    let reordered_wrapper = load(&reordered, INSTRUMENT_CID);
    assert_eq!(
        reordered_wrapper.resolve_aux_output_by_name("Mono Return"),
        Some((2, 1, reordered_wrapper.aux_output_layout_generation()))
    );
    assert_eq!(
        reordered_wrapper.resolve_aux_output_by_name("Return B"),
        Some((1, 2, reordered_wrapper.aux_output_layout_generation()))
    );

    // Surround aux output and duplicate names are excluded.
    let ambiguous = FakeState::with_buses(
        Vec::new(),
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SIX_CHANNELS),
        ],
    );
    ambiguous.event_input_buses.store(1, Ordering::Release);
    *ambiguous.custom_output_names.lock().unwrap() = vec![
        Some("Main"),
        Some("Shared"),
        Some("Shared"),
        Some("Surround"),
    ];
    let ambiguous_wrapper = load(&ambiguous, INSTRUMENT_CID);
    assert!(ambiguous_wrapper.routable_aux_outputs().is_empty());
    assert!(ambiguous_wrapper
        .resolve_aux_output_by_name("Shared")
        .is_none());
    assert!(ambiguous_wrapper
        .resolve_aux_output_by_name("Surround")
        .is_none());

    // Non-instrument effects cannot route aux outputs.
    let effect_state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ],
    );
    *effect_state.custom_output_names.lock().unwrap() = vec![Some("Main"), Some("Mono Return")];
    let effect_wrapper = load(&effect_state, COMBINED_CID);
    assert!(effect_wrapper.routable_aux_outputs().is_empty());
    assert!(effect_wrapper
        .resolve_aux_output_by_name("Mono Return")
        .is_none());
}

#[test]
fn aux_outputs_isolate_main_mono_and_stereo_signals_and_zero_alloc_on_audio_thread() {
    let state = aux_instrument_state(false);
    let mut wrapper = load(&state, INSTRUMENT_CID);

    let mono_prep = wrapper
        .prepare_aux_output_by_name("Mono Return", &[])
        .expect("prepare mono aux")
        .expect("mono aux available");
    let mono_binding = mono_prep.binding();
    let stereo_prep = wrapper
        .prepare_aux_output_by_name("Return B", &[mono_prep.row()])
        .expect("prepare stereo aux")
        .expect("stereo aux available");
    let stereo_binding = stereo_prep.binding();

    assert!(wrapper.has_aux_output(mono_binding.token));
    assert!(wrapper.has_aux_output(stereo_binding.token));
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, true, true]
    );

    const FRAMES: usize = 64;
    let mut main_l = vec![0.0f32; FRAMES];
    let mut main_r = vec![0.0f32; FRAMES];
    let mut mono_l = vec![0.0f32; FRAMES];
    let mut mono_r = vec![0.0f32; FRAMES];
    let mut stereo_l = vec![0.0f32; FRAMES];
    let mut stereo_r = vec![0.0f32; FRAMES];
    let mut mono_invalid = false;
    let mut stereo_invalid = false;

    // Steady-state warmup block enters processing before measuring allocations.
    {
        let mut outputs: [&mut [f32]; 2] = [&mut main_l, &mut main_r];
        wrapper.process_with_aux_outputs(&[], &mut outputs, FRAMES, &[], &[], [None, None]);
    }
    assert!(!state.active_null_buffer_violation.load(Ordering::Acquire));

    {
        let mut outputs: [&mut [f32]; 2] = [&mut main_l, &mut main_r];
        let aux = [
            Some(HostedAuxOutput {
                binding: HostedAuxOutputBinding::Vst3(mono_binding),
                mix_enabled: true,
                activation_invalidated: &mut mono_invalid,
                left: &mut mono_l,
                right: &mut mono_r,
            }),
            Some(HostedAuxOutput {
                binding: HostedAuxOutputBinding::Vst3(stereo_binding),
                mix_enabled: true,
                activation_invalidated: &mut stereo_invalid,
                left: &mut stereo_l,
                right: &mut stereo_r,
            }),
        ];
        let before = allocation_count();
        wrapper.process_with_aux_outputs(&[], &mut outputs, FRAMES, &[], &[], aux);
        let after = allocation_count();
        assert_eq!(
            after - before,
            0,
            "VST3 aux output processing allocated on the audio thread"
        );
    }

    assert!(!mono_invalid);
    assert!(!stereo_invalid);
    assert!(!state.active_null_buffer_violation.load(Ordering::Acquire));
    assert!(main_l.iter().all(|s| *s == 0.125));
    assert!(main_r.iter().all(|s| *s == -0.0625));
    assert!(mono_l.iter().all(|s| *s == 0.09375));
    assert!(mono_r.iter().all(|s| *s == 0.09375));
    assert!(stereo_l.iter().all(|s| *s == -0.09375));
    assert!(stereo_r.iter().all(|s| *s == 0.03125));

    // Discard mono aux and verify bus deactivation + token invalidation.
    wrapper
        .discard_aux_output(mono_prep)
        .expect("discard mono aux");
    assert!(!wrapper.has_aux_output(mono_binding.token));
    assert!(wrapper.has_aux_output(stereo_binding.token));
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false, true]
    );

    // Reactivate for latency invalidates remaining active tokens.
    let gen_before = wrapper.aux_output_layout_generation();
    wrapper
        .reactivate_for_latency()
        .expect("reactivate for latency");
    assert!(!wrapper.has_aux_output(stereo_binding.token));
    assert!(wrapper.aux_output_layout_generation() > gen_before);
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false, false]
    );

    let mut invalid = false;
    stereo_l.fill(0.0);
    stereo_r.fill(0.0);
    let mut outputs: [&mut [f32]; 2] = [&mut main_l, &mut main_r];
    let aux = [
        Some(HostedAuxOutput {
            binding: HostedAuxOutputBinding::Vst3(Vst3AuxOutputBinding {
                token: stereo_binding.token,
                channels: stereo_binding.channels,
            }),
            mix_enabled: true,
            activation_invalidated: &mut invalid,
            left: &mut stereo_l,
            right: &mut stereo_r,
        }),
        None,
    ];
    wrapper.process_with_aux_outputs(&[], &mut outputs, FRAMES, &[], &[], aux);
    assert!(invalid);
    assert!(stereo_l.iter().all(|s| *s == 0.0));
    assert!(stereo_r.iter().all(|s| *s == 0.0));
}

#[test]
fn aux_outputs_release_displaced_slots_and_discard_restores_previous_buses() {
    let state = FakeState::with_buses(
        Vec::new(),
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kStereo),
        ],
    );
    state.event_input_buses.store(1, Ordering::Release);
    *state.custom_output_names.lock().unwrap() = vec![
        Some("Main"),
        Some("Aux 1"),
        Some("Aux 2"),
        Some("Aux 3"),
    ];
    let mut wrapper = load(&state, INSTRUMENT_CID);

    let aux1 = wrapper
        .prepare_aux_output_by_name("Aux 1", &[])
        .expect("prepare Aux 1")
        .expect("Aux 1 available");
    let aux1_token = aux1.binding().token;
    let aux2 = wrapper
        .prepare_aux_output_by_name("Aux 2", &[aux1.row()])
        .expect("prepare Aux 2")
        .expect("Aux 2 available");
    let aux2_row = aux2.row();
    let aux2_token = aux2.binding().token;
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, true, true, false]
    );
    assert!(wrapper.has_aux_output(aux1_token));
    assert!(wrapper.has_aux_output(aux2_token));

    // Preparing Aux 3 while retaining Aux 2 displaces Aux 1.
    let aux3 = wrapper
        .prepare_aux_output_by_name("Aux 3", &[aux2_row])
        .expect("prepare Aux 3")
        .expect("Aux 3 available");
    let aux3_token = aux3.binding().token;
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false, true, true]
    );
    assert!(!wrapper.has_aux_output(aux1_token));
    assert!(wrapper.has_aux_output(aux2_token));
    assert!(wrapper.has_aux_output(aux3_token));

    // Discarding Aux 3 restores Aux 1 + Aux 2 cleanly.
    wrapper
        .discard_aux_output(aux3)
        .expect("discard Aux 3");
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, true, true, false]
    );
    assert!(wrapper.has_aux_output(aux1_token));
    assert!(wrapper.has_aux_output(aux2_token));
    assert!(!wrapper.has_aux_output(aux3_token));
}
