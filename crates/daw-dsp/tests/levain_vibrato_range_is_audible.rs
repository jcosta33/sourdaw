//! A Levain vibrato range knob must re-voice a sounding note.
//!
//! `expression_vibrato_depth_max`, `expression_vibrato_rate_min` and
//! `expression_vibrato_rate_max` write `VibratoLfo::config`, but the active
//! `depth` and `rate` came from `set_depth_cc()` (CC2 or `vibrato_depth`). A
//! range knob therefore left the sounding vibrato at its old depth and rate
//! until the next control message. These tests measure the rendered pitch: a
//! zero-crossing period trace gives the cents span and the modulation
//! frequency, so a knob that only writes a config field fails them.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping"
)]

use daw_dsp::levain::LevainInstance;

const SAMPLE_RATE: f32 = 48_000.0;
const BLOCK: usize = 128;
/// Two seconds at 48 kHz: enough for a 2 Hz vibrato to complete four cycles
/// and for the modulation scan to resolve every rate in this file.
const MEASURE_BLOCKS: usize = 750;
/// The first 100 ms of a measurement window is skipped so the attack and the
/// knob transition boundary are outside the pitch trace.
const SKIP_SAMPLES: usize = 4_800;
const SAMPLE_HZ: f32 = 440.0;
const ROOT_NOTE: u8 = 60;

/// A committed one-zone `violin-1` bank whose sine sample plays the root note
/// at 440 Hz.
fn vibrato_instance() -> LevainInstance {
    let mut instance = LevainInstance::new(SAMPLE_RATE, 32);
    instance.begin_sample_bank("violin-1");

    let frame_count = SAMPLE_RATE as u32;
    let pcm: Vec<f32> = (0..frame_count)
        .map(|frame| (frame as f32 / SAMPLE_RATE * SAMPLE_HZ * std::f32::consts::TAU).sin() * 0.5)
        .collect();
    let sample_id = instance
        .add_sample(pcm, frame_count, 1, SAMPLE_RATE)
        .expect("the loading bank is uniquely owned and within the ABI limits");
    instance.add_zone(
        0,
        sample_id,
        0,
        ROOT_NOTE,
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
        frame_count,
        0,
        0.0,
        0.001,
        0.1,
        1.0,
        0.3,
    );
    assert!(
        instance.build_zone_map(1, 1),
        "a single-zone map must build"
    );
    assert!(
        instance.commit_sample_bank(),
        "a built bank holding one sample must commit"
    );
    // No humanize: the fixture's vibrato depth and rate are the config's own,
    // not a randomized per-note scale. Onset delay 0 puts full depth on the
    // first block so a change is visible inside the measurement window.
    instance.set_param("legato_enabled", 0.0);
    instance.set_param("humanize", 0.0);
    instance.set_param("master_gain", 1.0);
    instance.set_param("expression_vibrato_onset_delay", 0.0);
    instance
}

/// Render and return the left channel.
fn render(instance: &mut LevainInstance, blocks: usize) -> Vec<f32> {
    let mut out = Vec::with_capacity(blocks * BLOCK);
    for _ in 0..blocks {
        let left_ptr = instance.process(BLOCK as u32);
        // SAFETY: `process` guarantees BLOCK valid f32s in the left buffer.
        let left = unsafe { std::slice::from_raw_parts(left_ptr, BLOCK) };
        out.extend_from_slice(left);
    }
    out
}

/// One point per audio cycle: `(seconds, cents from 440 Hz)`. Rising zero
/// crossings are linearly interpolated to a sample fraction, and consecutive
/// crossing times give the instantaneous period.
fn pitch_trace(samples: &[f32]) -> Vec<(f32, f32)> {
    let mut crossings = Vec::new();
    for index in 1..samples.len() {
        let before = samples[index - 1];
        let after = samples[index];
        if before < 0.0 && after >= 0.0 {
            crossings.push(index as f32 - 1.0 + (-before) / (after - before));
        }
    }
    let mut trace = Vec::new();
    for pair in crossings.windows(2) {
        if pair[1] < SKIP_SAMPLES as f32 {
            continue;
        }
        let hz = SAMPLE_RATE / (pair[1] - pair[0]);
        if (100.0..2000.0).contains(&hz) {
            trace.push((pair[1] / SAMPLE_RATE, 1200.0 * (hz / SAMPLE_HZ).log2()));
        }
    }
    trace
}

/// The 5th-to-95th percentile cents span of the pitch trace: the vibrato's
/// peak-to-peak excursion, immune to a stray crossing.
fn pitch_span_cents(samples: &[f32]) -> f32 {
    let mut cents: Vec<f32> = pitch_trace(samples)
        .into_iter()
        .map(|(_, cents)| cents)
        .collect();
    assert!(
        cents.len() > 100,
        "the measurement window held only {} audio cycles; there is no pitch to measure",
        cents.len()
    );
    cents.sort_by(|left, right| left.partial_cmp(right).expect("the pitch trace is finite"));
    let low = cents[(cents.len() as f32 * 0.05) as usize];
    let high = cents[(cents.len() as f32 * 0.95) as usize];
    high - low
}

/// Scan 0.5-16 Hz in 0.02 Hz steps for the dominant frequency of the cents
/// trace: the rate at which the vibrato modulates pitch.
fn modulation_rate_hz(samples: &[f32]) -> f32 {
    let trace = pitch_trace(samples);
    assert!(
        trace.len() > 100,
        "the measurement window held only {} audio cycles; there is no pitch to measure",
        trace.len()
    );
    let mean = trace.iter().map(|(_, cents)| *cents).sum::<f32>() / trace.len() as f32;
    let mut best_hz = 0.0_f32;
    let mut best_power = 0.0_f32;
    let mut hz = 0.5_f32;
    while hz <= 16.0 {
        let omega = std::f32::consts::TAU * hz;
        let mut real = 0.0_f32;
        let mut imaginary = 0.0_f32;
        for &(seconds, cents) in &trace {
            let phase = omega * seconds;
            let value = cents - mean;
            real += value * phase.cos();
            imaginary += value * phase.sin();
        }
        let power = real * real + imaginary * imaginary;
        if power > best_power {
            best_power = power;
            best_hz = hz;
        }
        hz += 0.02;
    }
    best_hz
}

#[test]
fn a_depth_max_change_reaches_the_sounding_vibrato() {
    let mut instance = vibrato_instance();
    // vibrato_depth 0.5 is CC2 63: the default range maps that to
    // 40 * 63/127 ~= 19.8 cents of depth (a ~38-cent pitch span).
    instance.set_param("vibrato_depth", 0.5);
    instance.note_on(ROOT_NOTE, 100);
    render(&mut instance, 30);

    let before = pitch_span_cents(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        (28.0..50.0).contains(&before),
        "the fixture's CC2 63 vibrato rendered a {before:.1}-cent pitch span; the measurement \
         is off-signal"
    );

    instance.set_param("expression_vibrato_depth_max", 10.0);
    let after = pitch_span_cents(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        (5.5..18.0).contains(&after),
        "expression_vibrato_depth_max=10 left the sounding note swinging {after:.1} cents \
         (was {before:.1}); the range knob never reached the active vibrato depth"
    );
    assert!(
        after < before * 0.5,
        "expression_vibrato_depth_max=10 barely moved the sounding vibrato: {before:.1} cents \
         before, {after:.1} cents after"
    );
}

#[test]
fn a_rate_max_change_reaches_the_sounding_vibrato() {
    let mut instance = vibrato_instance();
    // vibrato_depth 0.5 is CC2 63: the default 4..7 Hz range maps that to
    // 5.48 Hz. Shorten rate_max inside that ordered range to 4.5 Hz; the same
    // control then maps to 4 + 63/127 * (4.5 - 4) ~= 4.25 Hz.
    instance.set_param("vibrato_depth", 0.5);
    instance.note_on(ROOT_NOTE, 100);
    render(&mut instance, 30);

    let before = modulation_rate_hz(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        (4.8..6.2).contains(&before),
        "the fixture's 5.48 Hz vibrato measured {before:.2} Hz; the measurement is off-signal"
    );

    instance.set_param("expression_vibrato_rate_max", 4.5);
    let after = modulation_rate_hz(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        (3.6..4.9).contains(&after),
        "expression_vibrato_rate_max=4.5 left the sounding note modulating at {after:.2} Hz \
         (was {before:.2}); the range knob never reached the active vibrato rate"
    );
}

#[test]
fn a_rate_min_change_reaches_the_sounding_vibrato() {
    let mut instance = vibrato_instance();
    // vibrato_depth 0.5 becomes CC2 63, normalized 63/127: the default range
    // maps that to 4 + 63/127 * (7 - 4) ~= 5.48 Hz.
    instance.set_param("vibrato_depth", 0.5);
    instance.note_on(ROOT_NOTE, 100);
    render(&mut instance, 30);

    let before = modulation_rate_hz(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        (4.8..6.2).contains(&before),
        "the fixture's 5.48 Hz vibrato measured {before:.2} Hz; the measurement is off-signal"
    );

    instance.set_param("expression_vibrato_rate_min", 1.0);
    let after = modulation_rate_hz(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        (3.3..4.6).contains(&after),
        "expression_vibrato_rate_min=1 left the sounding note modulating at {after:.2} Hz \
         (was {before:.2}); the range knob never reached the active vibrato rate"
    );
}

#[test]
fn cc2_and_vibrato_depth_still_drive_the_active_vibrato() {
    let mut instance = vibrato_instance();
    instance.note_on(ROOT_NOTE, 100);
    render(&mut instance, 30);

    // The default CC2 is 0: no depth control means no vibrato, even though the
    // range's upper bounds are 40 cents and 7 Hz.
    let silent = pitch_span_cents(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        silent < 10.0,
        "with CC2 at its default 0 the note still swung {silent:.1} cents; the depth control \
         is not what drives the vibrato"
    );

    instance.handle_cc(2, 127);
    let cc2_measurement = render(&mut instance, MEASURE_BLOCKS);
    let cc2_span = pitch_span_cents(&cc2_measurement);
    let cc2_rate = modulation_rate_hz(&cc2_measurement);
    assert!(
        (65.0..95.0).contains(&cc2_span),
        "CC2 127 rendered a {cc2_span:.1}-cent pitch span, not the 40-cent depth the default \
         range maps it to"
    );
    assert!(
        (6.0..8.0).contains(&cc2_rate),
        "CC2 127 rendered a {cc2_rate:.2} Hz vibrato, not the 7 Hz the default range maps it to"
    );

    instance.set_param("vibrato_depth", 0.0);
    let off = pitch_span_cents(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        off < 10.0,
        "vibrato_depth 0 left a {off:.1}-cent pitch span on the sounding note"
    );

    instance.set_param("vibrato_depth", 1.0);
    let param_span = pitch_span_cents(&render(&mut instance, MEASURE_BLOCKS));
    assert!(
        (65.0..95.0).contains(&param_span),
        "vibrato_depth 1.0 rendered a {param_span:.1}-cent pitch span, not the 40-cent depth \
         the default range maps it to"
    );
}

#[test]
fn a_note_started_after_a_range_change_uses_the_new_range() {
    let mut instance = vibrato_instance();
    // Range changes land before any note: the next note must take the new
    // endpoints from the depth control already held, not the range that was
    // active when the control arrived.
    instance.set_param("vibrato_depth", 1.0);
    instance.set_param("expression_vibrato_depth_max", 10.0);
    instance.set_param("expression_vibrato_rate_max", 2.0);
    instance.note_on(ROOT_NOTE, 100);
    render(&mut instance, 30);

    let measurement = render(&mut instance, MEASURE_BLOCKS);
    let span = pitch_span_cents(&measurement);
    let rate = modulation_rate_hz(&measurement);
    assert!(
        (12.0..30.0).contains(&span),
        "a note started after expression_vibrato_depth_max=10 swung {span:.1} cents, not the \
         10-cent maximum the depth control now maps to"
    );
    assert!(
        (1.3..2.7).contains(&rate),
        "a note started after expression_vibrato_rate_max=2 modulated at {rate:.2} Hz, not the \
         2 Hz maximum the depth control now maps to"
    );
}
