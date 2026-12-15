//! Regression tests for H13 — a single non-finite input sample (`NaN`,
//! `+Inf`, `-Inf`) must not permanently latch `ScoringEngine` or
//! `ScoringInstance` filter states (`DcBlocker`, `Bandpass`, `RmsTracker`,
//! `PolyStringTracker`).
//!
//! Every recovery case warms the tuner on one pitch, injects a single
//! non-finite sample, then switches to a *different* pitch so a stale latched
//! reading from warmup cannot pass the assertion.

#![allow(clippy::unwrap_used, reason = "tests assert by unwrapping")]

use std::f32::consts::TAU;

use scoring::{ScoringEngine, ScoringInstance};

const SAMPLE_RATE: f32 = 44_100.0;
const FRAMES: usize = 128;

fn feed_engine_sine(engine: &mut ScoringEngine, freq: f32, seconds: f32) {
    let blocks = (SAMPLE_RATE * seconds) as usize / FRAMES;
    let mut n = 0usize;
    for _ in 0..blocks {
        let mut left = [0.0_f32; FRAMES];
        let mut right = [0.0_f32; FRAMES];
        for i in 0..FRAMES {
            let s = (TAU * freq * n as f32 / SAMPLE_RATE).sin() * 0.8;
            left[i] = s;
            right[i] = s;
            n += 1;
        }
        engine.process(&mut left, &mut right);
    }
}

fn feed_instance_sine(instance: &mut ScoringInstance, freq: f32, seconds: f32) {
    let blocks = (SAMPLE_RATE * seconds) as usize / FRAMES;
    let mut n = 0usize;
    for _ in 0..blocks {
        let mut left = [0.0_f32; FRAMES];
        let mut right = [0.0_f32; FRAMES];
        for i in 0..FRAMES {
            let s = (TAU * freq * n as f32 / SAMPLE_RATE).sin() * 0.8;
            left[i] = s;
            right[i] = s;
            n += 1;
        }
        let _ = instance.process(&left, &right, FRAMES as u32);
    }
}

fn write_instance_inputs(instance: &mut ScoringInstance, left: &[f32], right: &[f32]) {
    // SAFETY: `get_left_ptr` addresses the instance's preallocated 1024-sample
    // `out_left` buffer; `FRAMES` (128) is within bounds and no other
    // reference aliases it while this exclusive borrow is live.
    unsafe { std::slice::from_raw_parts_mut(instance.get_left_ptr(), FRAMES) }
        .copy_from_slice(left);
    // SAFETY: `get_right_ptr` addresses the separate preallocated 1024-sample
    // `out_right` buffer; `FRAMES` (128) is within bounds and no other
    // reference aliases it while this exclusive borrow is live.
    unsafe { std::slice::from_raw_parts_mut(instance.get_right_ptr(), FRAMES) }
        .copy_from_slice(right);
}

fn read_instance_outputs(instance: &mut ScoringInstance) -> (&[f32], &[f32]) {
    let left_ptr = instance.get_left_ptr();
    let right_ptr = instance.get_right_ptr();
    // SAFETY: `left_ptr` addresses the instance's preallocated 1024-sample
    // `out_left` buffer; `FRAMES` (128) is in bounds and the slice is tied to
    // the exclusive borrow of `instance`.
    let left = unsafe { std::slice::from_raw_parts(left_ptr, FRAMES) };
    // SAFETY: `right_ptr` addresses the separate preallocated 1024-sample
    // `out_right` buffer; `FRAMES` (128) is in bounds and the slice is tied to
    // the exclusive borrow of `instance`.
    let right = unsafe { std::slice::from_raw_parts(right_ptr, FRAMES) };
    (left, right)
}

#[test]
fn chromatic_engine_recovers_after_non_finite_input() {
    for poison in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        for (poison_left, poison_right) in [(true, true), (true, false), (false, true)] {
            let mut engine = ScoringEngine::new(SAMPLE_RATE);

            // Warm up on A4 (440 Hz) so filter states carry live energy.
            feed_engine_sine(&mut engine, 440.0, 1.5);
            assert!(engine.active, "warmup failed to lock on A4");
            assert_eq!(engine.midi_note, 69, "warmup misread A4");

            // Inject a single non-finite sample into the audio block.
            let mut left = [0.25_f32; FRAMES];
            let mut right = [0.25_f32; FRAMES];
            if poison_left {
                left[17] = poison;
            }
            if poison_right {
                right[17] = poison;
            }
            engine.process(&mut left, &mut right);

            assert!(
                left.iter().chain(right.iter()).all(|s| s.is_finite()),
                "ScoringEngine::process emitted non-finite output for poison={poison:?} \
                 (left={poison_left}, right={poison_right})"
            );

            // Switch to A3 (220 Hz) so a frozen warmup reading cannot pass.
            feed_engine_sine(&mut engine, 220.0, 2.0);

            assert!(
                engine.active,
                "chromatic engine died after poison={poison:?} \
                 (left={poison_left}, right={poison_right}): freq={}, conf={}",
                engine.frequency, engine.confidence
            );
            assert!(
                engine.frequency.is_finite()
                    && engine.cents.is_finite()
                    && engine.confidence.is_finite(),
                "chromatic telemetry non-finite after poison={poison:?}: \
                 freq={}, cents={}, conf={}",
                engine.frequency,
                engine.cents,
                engine.confidence
            );
            let err_cents = 1200.0 * (engine.frequency / 220.0).log2().abs();
            assert!(
                err_cents < 30.0,
                "chromatic engine failed to lock 220 Hz after poison={poison:?}: \
                 got {:.2} Hz ({:.1} cents off)",
                engine.frequency,
                err_cents
            );
            assert_eq!(
                engine.midi_note, 57,
                "chromatic engine reported wrong note after poison={poison:?}"
            );
        }
    }
}

#[test]
fn instance_scrubs_non_finite_input_counts_flushes_and_recovers_pitch() {
    for poison in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        for use_in_place in [false, true] {
            let mut instance = ScoringInstance::new(SAMPLE_RATE);
            instance.set_param("instrument", 0.0);
            instance.set_param("poly", 1.0);

            // Warm up on A4 (440 Hz): finite input must flush nothing.
            feed_instance_sine(&mut instance, 440.0, 1.5);
            assert_eq!(
                instance.get_nan_flush_count(),
                0.0,
                "finite warmup should not increment nan_flush_count"
            );
            assert!(instance.is_active());
            assert_eq!(instance.get_midi_note(), 69);

            // Feed one poisoned block with one non-finite sample on each channel.
            let mut left = [0.25_f32; FRAMES];
            let mut right = [0.25_f32; FRAMES];
            left[11] = poison;
            right[63] = poison;

            if use_in_place {
                write_instance_inputs(&mut instance, &left, &right);
                instance.process_in_place(FRAMES as u32);
            } else {
                instance.process(&left, &right, FRAMES as u32);
            }

            {
                let (out_l, out_r) = read_instance_outputs(&mut instance);
                assert!(
                    out_l.iter().chain(out_r.iter()).all(|s| s.is_finite()),
                    "ScoringInstance emitted non-finite output for poison={poison:?} \
                     (in_place={use_in_place})"
                );
                assert_eq!(out_l[11], 0.0, "poisoned left sample must scrub to 0.0");
                assert_eq!(out_r[63], 0.0, "poisoned right sample must scrub to 0.0");
            }
            assert_eq!(
                instance.get_nan_flush_count(),
                2.0,
                "nan_flush_count must count the two scrubbed samples for poison={poison:?} \
                 (in_place={use_in_place})"
            );

            // Recover on A2 (110 Hz, MIDI 45, guitar string 1).
            feed_instance_sine(&mut instance, 110.0, 3.0);

            assert_eq!(
                instance.get_nan_flush_count(),
                2.0,
                "no further flushes should occur on clean recovery blocks (poison={poison:?})"
            );
            assert!(
                instance.is_active(),
                "ScoringInstance chromatic path died after poison={poison:?} \
                 (in_place={use_in_place})"
            );
            assert_eq!(
                instance.get_midi_note(),
                45,
                "ScoringInstance chromatic note wrong after poison={poison:?}"
            );
            let err_cents = 1200.0 * (instance.get_frequency() / 110.0).log2().abs();
            assert!(
                err_cents < 30.0,
                "ScoringInstance frequency {:.2} Hz off by {:.1} cents after poison={poison:?}",
                instance.get_frequency(),
                err_cents
            );
            assert!(
                instance.is_poly_string_active(1),
                "ScoringInstance poly A2 string died after poison={poison:?} \
                 (in_place={use_in_place})"
            );
            assert!(
                instance.get_poly_string_cents(1).is_finite()
                    && instance.get_poly_string_cents(1).abs() < 30.0,
                "ScoringInstance poly A2 cents {} out of tolerance after poison={poison:?}",
                instance.get_poly_string_cents(1)
            );
        }
    }
}
