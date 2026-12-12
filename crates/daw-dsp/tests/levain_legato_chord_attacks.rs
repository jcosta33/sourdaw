//! Overlapping chord tones must exercise production voice allocation and reuse.

#![allow(
    clippy::expect_used,
    clippy::panic,
    reason = "tests assert with descriptive messages"
)]

use daw_dsp::levain::LevainInstance;

const CHORD: [u8; 4] = [60, 64, 67, 71];
const SAMPLE_RATE: f32 = 48_000.0;
const SAMPLE_FRAMES: u32 = 4_800;
const BLOCK: usize = 128;

/// A committed, looped sample zone keeps every overlapping chord tone audible
/// while the production instance allocates or reuses its voices.
fn instance_with_sustained_zone() -> LevainInstance {
    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    instance.begin_sample_bank("levain-legato-chord-attacks");
    let pcm: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (frame as f32 / SAMPLE_RATE * 440.0 * std::f32::consts::TAU).sin() * 0.5)
        .collect();
    let sample_id = instance
        .add_sample(pcm, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("the test sample fits the bank");
    instance.add_zone(
        0,
        sample_id,
        0,
        60,
        0.0,
        0,
        127,
        0,
        127,
        0,
        1,
        0,
        false,
        1,
        0,
        SAMPLE_FRAMES,
        0,
        0.0,
        0.001,
        0.1,
        1.0,
        0.2,
    );
    assert!(instance.build_zone_map(1, 1));
    assert!(instance.commit_sample_bank());
    instance.set_param("humanize", 0.0);
    instance.set_param("ensemble_timing", 0.0);
    instance
}

fn render_peak(instance: &mut LevainInstance, blocks: usize) -> f32 {
    let mut peak = 0.0_f32;
    for _ in 0..blocks {
        let left_ptr = instance.process(BLOCK as u32);
        let right_ptr = instance.get_right_ptr();
        // SAFETY: `process` fills both instance-owned buffers with BLOCK valid frames.
        let left = unsafe { std::slice::from_raw_parts(left_ptr, BLOCK) };
        // SAFETY: the right buffer has the same instance-owned BLOCK-frame validity.
        let right = unsafe { std::slice::from_raw_parts(right_ptr, BLOCK) };
        for sample in left.iter().chain(right.iter()) {
            peak = peak.max(sample.abs());
        }
    }
    peak
}

#[test]
fn disabling_legato_gives_every_overlapping_chord_tone_an_independent_fresh_attack() {
    let mut instance = instance_with_sustained_zone();
    instance.set_param("legato_enabled", 0.0);

    for (index, note) in CHORD.into_iter().enumerate() {
        instance.note_on(note, 100);
        assert_eq!(
            instance.active_voices(),
            index as u32 + 1,
            "chord tone {note} did not allocate an independent production voice"
        );
        let peak = render_peak(&mut instance, 4);
        assert!(
            peak > 1e-3,
            "chord tone {note} produced no audible fresh attack"
        );
    }
}

#[test]
fn enabled_legato_reuses_the_prior_sounding_production_voice() {
    let mut instance = instance_with_sustained_zone();
    instance.set_param("legato_enabled", 1.0);
    instance.note_on(CHORD[0], 100);
    assert_eq!(instance.active_voices(), 1);
    assert!(
        render_peak(&mut instance, 4) > 1e-3,
        "the initial voice never became sounding"
    );

    for note in CHORD.into_iter().skip(1) {
        instance.note_on(note, 100);
        assert_eq!(
            instance.active_voices(),
            1,
            "chord tone {note} did not consume the prior sounding voice"
        );
        assert!(
            render_peak(&mut instance, 4) > 1e-3,
            "the reused voice became silent after chord tone {note}"
        );
    }
}

#[test]
fn repeated_notes_beyond_the_held_note_cap_keep_reusing_the_sounding_voice() {
    let mut instance = instance_with_sustained_zone();
    instance.set_param("legato_enabled", 1.0);

    for attack in 0..18 {
        instance.note_on(60, 100);
        assert_eq!(
            instance.active_voices(),
            1,
            "attack {attack} did not reuse the sounding voice"
        );
        assert!(
            render_peak(&mut instance, 4) > 1e-3,
            "the reused voice became silent after attack {attack}"
        );
    }
}
