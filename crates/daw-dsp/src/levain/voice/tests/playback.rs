use super::super::super::humanize::NoteHumanization;
use super::super::super::mic::MAX_MIC_POSITIONS;
use super::super::super::types::LoopMode;
use super::super::{LevainVoice, NoteOnEvent, NoteZones};
use super::support::*;

#[test]
fn a_single_mic_keeps_its_humanized_source_frame_offset_at_each_output_rate() {
    let (pool, mut zone) = silent_headed_sample(64, 256);
    zone.sample.start = 17;
    let humanize = NoteHumanization {
        start_offset: 37,
        timing_offset: 0.002,
        ..NoteHumanization::default()
    };
    for output_rate in [44_100.0, 48_000.0, 96_000.0] {
        let mut voice = LevainVoice::new(output_rate);
        voice.trigger(
            NoteOnEvent::new(60, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        voice.apply_note_humanization(&humanize, output_rate, &pool);
        assert_eq!(
            voice.playback[0].position,
            f64::from(zone.sample.start + 37)
        );
        assert_eq!(voice.pending_samples, (0.002 * output_rate).round() as u32);
        assert_eq!(voice.humanize_tune_semitones, 0.0);
        assert_eq!(voice.vibrato_depth_scale, 1.0);
    }
}

// -----------------------------------------------------------------------
// Source-rate vs output-rate playback (issue #3715)
// -----------------------------------------------------------------------

/// The audit's own probe: a half-second 440 Hz recording decoded at
/// 44.1 kHz must spend 22,050 output frames at a 44.1 kHz engine, 24,000
/// at 48 kHz and 48,000 at 96 kHz — and measure 440 Hz at all three. The
/// pre-fix voice advanced one source frame per output frame, so the 48 kHz
/// render ended after 22,050 frames at ~479 Hz.
#[test]
fn half_second_source_spends_half_a_second_of_output_at_every_engine_rate() {
    for (output_rate, expected_frames) in [
        (44_100.0_f32, 22_050_usize),
        (48_000.0, 24_000),
        (96_000.0, 48_000),
    ] {
        let (pool, zone) = tonal_sample(44_100.0, 0.5, 440.0, 69);
        let mut voice = LevainVoice::new(output_rate);
        voice.trigger(
            NoteOnEvent::new(69, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );

        let rendered = render_until_playback_spent(&mut voice, &pool, expected_frames * 2);
        // One frame of slack: the playhead crosses `end` mid-frame, and the
        // speed's f32 rounding can move that crossing by one tick. The
        // pre-fix bug misses by 1,950 or 26,000 frames, not by one.
        assert!(
            (rendered.len() as i64 - expected_frames as i64).abs() <= 1,
            "at {output_rate} Hz output the 22,050-frame source must take ~{expected_frames} output frames, took {}",
            rendered.len()
        );

        let hz = rendered_hz(&rendered, output_rate);
        assert!(
            (hz - 440.0).abs() < 440.0 * 0.05,
            "at {output_rate} Hz output the root-key render measured {hz:.1} Hz, not 440"
        );
    }
}

/// The rate ratio composes with the note-to-root transposition instead of
/// being replaced by it: +3 semitones must render ~523.25 Hz and last
/// source_frames / (2^(3/12) · 44100/48000) output frames at 48 kHz.
#[test]
fn transposition_composes_with_the_rate_ratio() {
    let (pool, zone) = tonal_sample(44_100.0, 0.5, 440.0, 69);
    let output_rate = 48_000.0;
    let mut voice = LevainVoice::new(output_rate);
    voice.trigger(
        NoteOnEvent::new(72, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );

    let expected_speed = 2.0_f64.powf(3.0 / 12.0) * (44_100.0 / 48_000.0);
    assert!(
        (voice.playback[0].base_speed - expected_speed).abs() < 1e-9,
        "base speed {} must be the transposition times the rate ratio {expected_speed}",
        voice.playback[0].base_speed
    );

    let expected_frames = 22_050.0 / expected_speed;
    let rendered = render_until_playback_spent(&mut voice, &pool, 100_000);
    // Half a frame of drift each way: the crossing tick rounds, the bug
    // does not. Pre-fix this render ran 22,050 frames — 8% short.
    assert!(
        (rendered.len() as f64 - expected_frames).abs() <= 1.0,
        "a +3-semitone note must shorten by the transposition alone: expected ~{expected_frames} output frames, took {}",
        rendered.len()
    );
}

/// A forward loop wraps once per source loop length divided by the total
/// speed: with the ratio folded in, a 44.1 kHz loop on a 48 kHz engine
/// takes 24,000 output frames per pass, not 22,050.
#[test]
fn loop_period_stretches_with_the_rate_ratio() {
    let (pool, mut zone) = tonal_sample(44_100.0, 0.5, 220.0, 69);
    zone.sample.loop_mode = LoopMode::Forward;
    zone.sample.loop_start = 0;
    zone.sample.loop_end = 22_050;
    let output_rate = 48_000.0;
    let mut voice = LevainVoice::new(output_rate);
    voice.trigger(
        NoteOnEvent::new(69, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );

    let ratio = 44_100.0 / 48_000.0;
    // Halfway through one loop pass: 12,000 output frames have consumed
    // exactly 11,025 source frames.
    for _ in 0..12_000 {
        voice.tick(&pool);
    }
    assert!(
        (voice.playback[0].position - 11_025.0).abs() < 0.01,
        "after 12,000 output frames the playhead must sit at source frame 11,025, got {}",
        voice.playback[0].position
    );
    // One full pass: 24,000 output frames wrap onto the loop start.
    for _ in 0..12_000 {
        voice.tick(&pool);
    }
    assert!(
        voice.playback[0].position < ratio * 2.0,
        "after 24,000 output frames the loop must have wrapped, playhead at {}",
        voice.playback[0].position
    );
}

/// Every secondary stream configures through the same route as the
/// primary, so the legato crossfade, the true-legato transition and the
/// CC1 dynamic layer all carry the ratio. Pre-fix, a legato slur at 48 kHz
/// slurred sharp even when the primary note was correct.
#[test]
fn secondary_streams_inherit_the_rate_ratio() {
    let (pool, zone) = tonal_sample(44_100.0, 0.5, 440.0, 69);
    let (_pool_alt, zone_alt) = tonal_sample(44_100.0, 0.5, 440.0, 71);
    let output_rate = 48_000.0;
    let ratio = 44_100.0 / 48_000.0;

    // Crossfade legato: the incoming primary reconfigures against the pool.
    let mut voice = LevainVoice::new(output_rate);
    voice.trigger(
        NoteOnEvent::new(69, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    voice.start_crossfade(&NoteZones::single(zone_alt), 71, 0.05, output_rate, &pool);
    // zone_alt's root is 71 and the slur targets note 71: pitch-neutral, so
    // the ratio is the whole base speed.
    let expected = ratio;
    assert!(
        (voice.playback[0].base_speed - expected).abs() < 1e-9,
        "crossfade-legato primary base speed {} missing the ratio",
        voice.playback[0].base_speed
    );

    // True-legato transition sample in the secondary stream.
    let mut voice = LevainVoice::new(output_rate);
    voice.trigger(
        NoteOnEvent::new(69, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    let mut transitions = [None; MAX_MIC_POSITIONS];
    transitions[0] = Some(zone_alt.sample);
    let crossfade_out = [0.05; MAX_MIC_POSITIONS];
    voice.start_legato_transition(&transitions, &crossfade_out, 71, output_rate, &pool);
    assert!(
        (voice.crossfade_playback[0].base_speed - expected).abs() < 1e-9,
        "true-legato transition base speed {} missing the ratio",
        voice.crossfade_playback[0].base_speed
    );

    // CC1 dynamic layer stream.
    let mut voice = LevainVoice::new(output_rate);
    voice.trigger(
        NoteOnEvent::new(69, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    voice.set_dynamic_layer(0, &zone_alt, &zone, 71, &pool);
    assert!(
        (voice.layer_secondary[0].base_speed - expected).abs() < 1e-9,
        "dynamic-layer base speed {} missing the ratio",
        voice.layer_secondary[0].base_speed
    );
}
