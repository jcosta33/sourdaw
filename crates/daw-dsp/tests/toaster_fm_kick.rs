use daw_dsp::toaster::{engine::ToasterEngine, pad::FM_KICK_WIRE_ID};
use std::f64::consts::TAU;

const BLOCK: usize = 128;
const KICK_808_WIRE_ID: u32 = 13;
const SOUND_LOCK_ID: u32 = 16;

fn engine_for(rate: u32, wire_id: u32) -> ToasterEngine {
    let mut engine = ToasterEngine::new(rate as f32, 1);
    engine.set_param("reverb_mix", 0.0);
    engine.set_param("delay_mix", 0.0);
    engine.set_pad_param(0, "engine_type", wire_id as f32);
    engine.set_pad_param(0, "decay", 0.36);
    engine.set_pad_param(0, "tone", 0.6);
    engine
}

fn hit(engine: &mut ToasterEngine, rate: u32, note: u8, release: bool) -> Vec<f32> {
    let blocks = (rate as usize).div_ceil(BLOCK);
    let mut pcm = Vec::with_capacity(blocks * BLOCK);
    engine.note_on(0, 100.0, note);
    let mut right = [0.0; BLOCK];
    for index in 0..blocks {
        if release && index == 16 {
            engine.note_off(0);
        }
        let mut left = [0.0; BLOCK];
        engine.process_block(&mut left, &mut right);
        pcm.extend(left);
    }
    assert!(pcm.iter().all(|sample| sample.is_finite()));
    pcm
}

fn window(pcm: &[f32], rate: u32, start_ms: usize, end_ms: usize) -> &[f32] {
    let frame = |ms| ms * rate as usize / 1000;
    &pcm[frame(start_ms)..frame(end_ms)]
}

fn peak(pcm: &[f32]) -> f32 {
    pcm.iter().map(|sample| sample.abs()).fold(0.0, f32::max)
}

fn upward_crossings(pcm: &[f32]) -> Vec<usize> {
    pcm.windows(2)
        .enumerate()
        .filter_map(|(index, pair)| (pair[0] <= 0.0 && pair[1] > 0.0).then_some(index))
        .collect()
}

fn assert_same_pcm(actual: &[f32], expected: &[f32], context: &str) {
    assert_eq!(actual.len(), expected.len());
    let difference = actual
        .iter()
        .zip(expected)
        .position(|(a, b)| a.to_bits() != b.to_bits());
    assert_eq!(difference, None, "{context}: first PCM mismatch");
}

fn period_frequency(pcm: &[f32], rate: u32) -> f64 {
    let crossings = upward_crossings(pcm);
    assert!(crossings.len() >= 2, "expected a complete cycle");
    let periods = crossings.len() - 1;
    let elapsed = crossings[periods] - crossings[0];
    f64::from(rate) * periods as f64 / elapsed as f64
}

fn magnitude(pcm: &[f32], rate: u32, hz: f64) -> f64 {
    let (real, imaginary) =
        pcm.iter()
            .enumerate()
            .fold((0.0, 0.0), |(real, imaginary), (index, &sample)| {
                let position = index as f64;
                let hann = 0.5 - 0.5 * (TAU * position / pcm.len() as f64).cos();
                let (sin, cos) = (TAU * hz * position / f64::from(rate)).sin_cos();
                let value = f64::from(sample) * hann;
                (real + value * cos, imaginary + value * sin)
            });
    real.hypot(imaginary)
}

#[test]
fn fm_kick_requires_an_exact_wire_id() {
    for rate in [44_100, 48_000, 96_000] {
        let render = |wire_id| {
            let mut engine = engine_for(rate, 0);
            engine.set_pad_param(0, "engine_type", wire_id);
            hit(&mut engine, rate, 60, false)
        };
        let wire_id = FM_KICK_WIRE_ID as f32;
        let fm_kick = render(wire_id);
        let generic_kick = render(0.0);
        let unknown = render(99.0);
        let fractional = render(wire_id + 0.5);

        assert!(peak(&fm_kick) > 0.01, "{rate} Hz: FM Kick must sound");
        assert_ne!(
            fm_kick, generic_kick,
            "{rate} Hz: exact FM Kick must differ from Kick"
        );
        assert_same_pcm(
            &unknown,
            &generic_kick,
            "unknown wire must fall back to Kick",
        );
        assert_same_pcm(
            &fractional,
            &generic_kick,
            "fractional FM Kick wire must fall back to Kick",
        );
    }
}

#[test]
fn fm_kick_sweeps_into_a_low_pitched_body_and_tracks_tune_and_midi() {
    for rate in [44_100, 48_000] {
        let mut engine = engine_for(rate, FM_KICK_WIRE_ID);
        engine.set_pad_param(0, "mod_amount", 0.0);
        let root = hit(&mut engine, rate, 60, false);
        let octave = hit(&mut engine, rate, 72, false);
        engine.set_pad_param(0, "tune", 12.0);
        let tuned = hit(&mut engine, rate, 60, false);
        assert_same_pcm(
            &tuned,
            &octave,
            "Tune and MIDI must transpose by the same octave",
        );

        let sweep = period_frequency(window(&root, rate, 0, 20), rate);
        let body = period_frequency(window(&root, rate, 100, 260), rate);
        let octave_body = period_frequency(window(&octave, rate, 100, 260), rate);
        assert!((52.0..56.0).contains(&body), "{rate} Hz: carrier {body}");
        assert!(
            sweep > body * 1.65,
            "{rate} Hz: attack pitch {sweep}, body {body}"
        );
        assert!((octave_body / body - 2.0).abs() < 0.02);
    }
}

#[test]
fn fm_kick_preserves_adjacent_high_notes_with_maximum_tune() {
    for rate in [44_100, 48_000] {
        let mut engine = engine_for(rate, FM_KICK_WIRE_ID);
        engine.set_pad_param(0, "tune", 24.0);
        engine.set_pad_param(0, "tone", 0.0);

        let lower = hit(&mut engine, rate, 78, false);
        let higher = hit(&mut engine, rate, 79, false);
        assert!(
            lower != higher,
            "{rate} Hz: adjacent FM Kick pitches collapsed"
        );

        for (note, pcm) in [(78, &lower), (79, &higher)] {
            let measured = period_frequency(window(pcm, rate, 140, 260), rate);
            let expected = 54.0 * 2.0_f64.powf((f64::from(note) - 60.0 + 24.0) / 12.0);
            assert!(
                (measured - expected).abs() < 1.0,
                "{rate} Hz, note {note}: expected {expected:.2} Hz, heard {measured:.2} Hz"
            );
        }
    }
}

#[test]
fn fm_kick_bounds_the_bright_attack_at_the_highest_supported_pitch() {
    for rate in [44_100, 48_000] {
        let mut engine = engine_for(rate, FM_KICK_WIRE_ID);
        engine.set_pad_param(0, "tune", 24.0);
        engine.set_pad_param(0, "tone", 1.0);
        let pcm = hit(&mut engine, rate, 127, false);
        let attack_peak = peak(window(&pcm, rate, 0, 20));
        assert_eq!(pcm[0], 0.0);
        assert!(
            (0.12..0.5).contains(&attack_peak),
            "{rate} Hz: the high attack must sound with headroom, peak {attack_peak}"
        );
        let dry_attack = period_frequency(window(&pcm, rate, 0, 5), rate);
        assert!(dry_attack < f64::from(rate) * 0.46);
        let measured = period_frequency(window(&pcm, rate, 140, 260), rate);
        let expected = 54.0 * 2.0_f64.powf((127.0 - 60.0 + 24.0) / 12.0);
        assert!(
            (measured - expected).abs() < 5.0,
            "{rate} Hz: expected highest body {expected:.2} Hz, heard {measured:.2} Hz"
        );
    }
}

#[test]
fn fm_kick_tone_adds_two_fm_sidebands_that_decay_faster_than_the_body() {
    for rate in [44_100, 48_000] {
        let mut engine = engine_for(rate, FM_KICK_WIRE_ID);
        let stock = hit(&mut engine, rate, 60, false);
        engine.set_pad_param(0, "tone", 0.25);
        let dark = hit(&mut engine, rate, 60, false);
        engine.set_pad_param(0, "mod_amount", 0.0);
        let unmodulated = hit(&mut engine, rate, 60, false);

        assert_eq!(stock[0], 0.0, "{rate} Hz: attack must start at zero");
        assert!(peak(window(&stock, rate, 0, 5)) > 0.12);
        assert!(
            stock
                .windows(2)
                .all(|pair| (pair[1] - pair[0]).abs() < 0.06),
            "{rate} Hz: discontinuity in the kick envelope"
        );

        let early = window(&stock, rate, 37, 137);
        let late = window(&stock, rate, 170, 270);
        let carrier = magnitude(early, rate, 54.0);
        let late_carrier = magnitude(late, rate, 54.0);
        // (3.5 − 1) and (3.5 + 1) times the settled carrier. Neither is
        // a harmonic of 54 Hz, and Drive and the common Crunch are off.
        for hz in [135.0, 243.0] {
            let sideband = magnitude(early, rate, hz);
            let dry_band = magnitude(window(&unmodulated, rate, 37, 137), rate, hz);
            let dark_band = magnitude(window(&dark, rate, 37, 137), rate, hz);
            let late_band = magnitude(late, rate, hz);
            assert!(
                sideband > carrier * 0.025,
                "{rate} Hz: {hz} Hz sideband was too weak"
            );
            assert!(
                sideband > dry_band * 6.0,
                "{rate} Hz: {hz} Hz is present without modulation"
            );
            assert!(
                sideband > dark_band * 1.7,
                "{rate} Hz: Tone failed to open the {hz} Hz sideband"
            );
            assert!(late_band / late_carrier < 0.1 * sideband / carrier);
        }
    }
}

fn authored_depth_hit(rate: u32, shaping: f32, tone: f32, amount: Option<f32>) -> Vec<f32> {
    let mut engine = engine_for(rate, FM_KICK_WIRE_ID);
    engine.set_param("percussion_shaping", shaping);
    engine.set_pad_param(0, "tone", tone);
    if let Some(amount) = amount {
        engine.set_pad_param(0, "mod_amount", amount);
    }
    hit(&mut engine, rate, 60, false)
}

#[test]
fn fm_kick_shapes_an_authored_depth_around_center_tone() {
    for rate in [44_100, 48_000] {
        let dry = authored_depth_hit(rate, 0.0, 0.0, None);
        let center = authored_depth_hit(rate, 0.0, 0.5, Some(2.0));
        let full = authored_depth_hit(rate, 0.0, 1.0, None);

        assert!(peak(&dry) > 0.1);
        assert!(center != dry && center != full);
        assert_same_pcm(
            &authored_depth_hit(rate, 1.0, 0.0, Some(2.0)),
            &dry,
            "Tone zero must remove shaped FM depth",
        );
        assert_same_pcm(
            &authored_depth_hit(rate, 1.0, 1.0, Some(2.0)),
            &full,
            "Tone one must open the full shaped FM depth",
        );
        for (tone, depth) in [(0.25, 1.0), (0.5, 2.0), (0.75, 2.2)] {
            assert_same_pcm(
                &authored_depth_hit(rate, 1.0, tone, Some(2.0)),
                &authored_depth_hit(rate, 0.0, 0.5, Some(depth)),
                &format!("{rate} Hz: shaped Tone {tone} must render depth {depth}"),
            );
        }
        assert_same_pcm(
            &authored_depth_hit(rate, 1.0, 0.5, Some(8.0)),
            &full,
            "the shaped center must clamp authored depth to the kick maximum",
        );
        assert_same_pcm(
            &authored_depth_hit(rate, 1.0, 0.25, Some(8.0)),
            &authored_depth_hit(rate, 0.0, 0.5, None),
            "shaping must use the clamped anchor",
        );

        for tone in [0.0, 0.25, 0.5, 0.75, 1.0] {
            assert_same_pcm(
                &authored_depth_hit(rate, 0.0, tone, Some(2.0)),
                &center,
                "legacy authored depth stays fixed across Tone",
            );
            assert_same_pcm(
                &authored_depth_hit(rate, 1.0, tone, None),
                &authored_depth_hit(rate, 0.0, tone, None),
                "without an authored depth, Tone uses the existing map",
            );
        }
    }
}

#[test]
fn fm_kick_keeps_legacy_zero_dry_and_can_open_shaped_zero() {
    for rate in [44_100, 48_000] {
        let dry = authored_depth_hit(rate, 0.0, 0.0, None);
        let full = authored_depth_hit(rate, 0.0, 1.0, None);
        for tone in [0.0, 0.25, 0.5, 0.75, 1.0] {
            assert_same_pcm(
                &authored_depth_hit(rate, 0.0, tone, Some(0.0)),
                &dry,
                "legacy zero depth overrides any Tone",
            );
        }
        assert_same_pcm(
            &authored_depth_hit(rate, 1.0, 0.5, Some(0.0)),
            &dry,
            "an authored zero anchor at center Tone must be dry",
        );
        assert!(full != dry);
        assert_same_pcm(
            &authored_depth_hit(rate, 1.0, 1.0, Some(0.0)),
            &full,
            "bright Tone must open a shaped zero anchor",
        );
    }
}

#[test]
fn fm_kick_retriggers_and_releases_to_silence() {
    for rate in [44_100, 48_000] {
        let mut engine = engine_for(rate, FM_KICK_WIRE_ID);
        let first = hit(&mut engine, rate, 60, false);
        let repeated = hit(&mut engine, rate, 60, false);
        let released = hit(&mut engine, rate, 60, true);

        assert_same_pcm(
            &first,
            &repeated,
            "repeat hit must start with a fresh voice",
        );
        assert!(peak(window(&first, rate, 270, 330)) > 0.005);
        assert_eq!(peak(window(&first, rate, 850, 1000)), 0.0);
        assert!(peak(window(&released, rate, 20, 40)) > 0.08);
        assert_eq!(peak(window(&released, rate, 90, 1000)), 0.0);
    }
}

#[test]
fn fm_kick_wire_id_applies_as_a_sound_lock_for_one_hit() {
    let rate = 48_000;
    let mut locked_pad = engine_for(rate, KICK_808_WIRE_ID);
    locked_pad.set_pad_param_lock_by_id(0, SOUND_LOCK_ID, FM_KICK_WIRE_ID as f32);
    let locked = hit(&mut locked_pad, rate, 60, true);
    let expected = hit(&mut engine_for(rate, FM_KICK_WIRE_ID), rate, 60, true);
    assert_same_pcm(&locked, &expected, "sound lock must select FM Kick");
    assert!(peak(window(&locked, rate, 20, 40)) > 0.08);

    let mut expected_pad = engine_for(rate, FM_KICK_WIRE_ID);
    hit(&mut expected_pad, rate, 60, true);
    expected_pad.set_pad_param(0, "engine_type", KICK_808_WIRE_ID as f32);
    let restored = hit(&mut locked_pad, rate, 60, true);
    let expected_808 = hit(&mut expected_pad, rate, 60, true);
    assert_same_pcm(
        &restored,
        &expected_808,
        "the next hit must return to the 808",
    );
    assert!(
        restored != locked,
        "the 808 and FM kick must sound different"
    );
}
