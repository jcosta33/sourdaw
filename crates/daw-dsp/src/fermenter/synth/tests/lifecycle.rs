//! Construction bounds, tail horizon, and sleep/wake lifecycle tests.

use crate::fermenter::synth::{MasterSynth, RENDER_QUANTUM_FRAMES};
use crate::primitives::ProcessLifecycle;

#[test]
fn constructor_bounds_sample_rate_before_preallocating_voices() {
    assert_eq!(MasterSynth::new(f32::NAN, 1).sample_rate, 48_000.0);
    assert_eq!(MasterSynth::new(-1.0, 1).sample_rate, 48_000.0);
    assert_eq!(MasterSynth::new(1.0, 1).sample_rate, 8_000.0);
    assert_eq!(MasterSynth::new(1_000_000.0, 1).sample_rate, 384_000.0);
}

#[test]
fn muted_release_can_sleep_and_unmute_wakes_the_frozen_voice() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    synth.note_on(60, 100);
    synth.process_block(&mut left, &mut right, &[]);
    synth.note_off(60);
    synth.set_param("layer_mute", 1.0);

    for _ in 0..4_000 {
        synth.process_block(&mut left, &mut right, &[]);
        if synth.lifecycle() == ProcessLifecycle::Sleep {
            break;
        }
    }

    assert!(synth.active_voice_count() > 0);
    assert_eq!(synth.lifecycle(), ProcessLifecycle::Sleep);
    synth.set_param("layer_mute", 0.0);
    assert_eq!(synth.lifecycle(), ProcessLifecycle::Continue);
}

#[test]
fn solo_exclusion_can_sleep_and_unsolo_wakes_the_frozen_voice() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    synth.set_param("num_layers", 2.0);
    synth.note_on(60, 100);
    synth.process_block(&mut left, &mut right, &[]);
    synth.note_off(60);
    synth.set_param("active_layer", 1.0);
    synth.set_param("layer_solo", 1.0);

    for _ in 0..4_000 {
        synth.process_block(&mut left, &mut right, &[]);
        if synth.lifecycle() == ProcessLifecycle::Sleep {
            break;
        }
    }

    assert!(synth.active_voice_count() > 0);
    assert_eq!(synth.lifecycle(), ProcessLifecycle::Sleep);
    synth.set_param("layer_solo", 0.0);
    assert_eq!(synth.lifecycle(), ProcessLifecycle::Continue);
}

#[test]
fn lifecycle_observes_internal_audio_before_zero_master_gain() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    synth.master_gain.set(0.0);
    synth.master_gain.snap();
    synth.note_on(60, 100);

    synth.process_block(&mut left, &mut right, &[]);

    assert!(left.iter().chain(&right).all(|sample| *sample == 0.0));
    assert!(!synth.last_output_quiet);
}

#[test]
fn state_revealing_control_change_wakes_a_sleeping_processor() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    assert_eq!(synth.lifecycle(), ProcessLifecycle::Sleep);

    synth.set_param("master_gain", 0.0);

    assert_eq!(synth.lifecycle(), ProcessLifecycle::ContinueIfNotQuiet);
}

#[test]
fn serial_wet_effects_compose_their_tail_gap() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    synth.reverb_mix.set(1.0);
    synth.reverb_mix.snap();
    synth.delay_mix.set(1.0);
    synth.delay_mix.snap();
    synth.delay_time = 2_000.0;
    synth.chorus_mix.set(1.0);
    synth.chorus_mix.snap();

    let expected = RENDER_QUANTUM_FRAMES
        + synth.reverb.max_tail_gap_samples()
        + synth.delay.max_tail_gap_samples(synth.delay_time)
        + synth.chorus.max_tail_gap_samples();

    assert_eq!(synth.configured_tail_gap_samples(), expected);
}

#[test]
fn waking_a_frozen_delay_establishes_a_full_tail_horizon() {
    let mut synth = MasterSynth::new(48_000.0, 8);
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    synth.reverb_mix.set(0.0);
    synth.reverb_mix.snap();
    synth.delay_time = 2_000.0;
    synth.delay_mix.set(1.0);
    synth.delay_mix.snap();
    synth.note_on(60, 100);
    synth.process_block(&mut left, &mut right, &[]);
    synth.note_off(60);
    synth.delay_mix.set(0.0);
    synth.delay_mix.snap();

    for _ in 0..4_000 {
        synth.process_block(&mut left, &mut right, &[]);
        if synth.lifecycle() == ProcessLifecycle::Sleep {
            break;
        }
    }
    assert_eq!(synth.lifecycle(), ProcessLifecycle::Sleep);

    synth.set_param("delay_mix", 1.0);
    synth.delay_mix.snap();
    synth.process_block(&mut left, &mut right, &[]);

    assert!(matches!(synth.lifecycle(), ProcessLifecycle::Tail(_)));
    assert!(synth.tail_samples_remaining > RENDER_QUANTUM_FRAMES);
}
