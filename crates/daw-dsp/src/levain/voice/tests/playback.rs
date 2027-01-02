use super::super::super::humanize::NoteHumanization;
use super::super::super::mic::MAX_MIC_POSITIONS;
use super::super::super::types::{LoopMode, SampleRef};
use super::super::super::zone::SamplePool;
use super::super::{LevainVoice, NoteOnEvent, NoteZones, SamplePlayback};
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

// -----------------------------------------------------------------------
// Stereo sample playback
// -----------------------------------------------------------------------

fn stereo_sample_ref(sample_id: u32, frames: u32) -> SampleRef {
    SampleRef {
        sample_id,
        root_key: 60,
        tune_cents: 0,
        start: 0,
        end: frames,
        loop_mode: LoopMode::NoLoop,
        loop_start: 0,
        loop_end: frames,
        loop_crossfade: 0,
    }
}

fn tone_correlation(samples: &[f32], hz: f32, sample_rate: f32) -> f32 {
    let omega = std::f32::consts::TAU * hz / sample_rate;
    let (mut sine, mut cosine) = (0.0_f32, 0.0_f32);
    for (idx, sample) in samples.iter().enumerate() {
        let phase = omega * idx as f32;
        sine += sample * phase.sin();
        cosine += sample * phase.cos();
    }
    2.0 * (sine * sine + cosine * cosine).sqrt() / samples.len() as f32
}

#[test]
fn stereo_playback_preserves_distinct_left_and_right_waveforms() {
    const RATE: f32 = 48_000.0;
    const FRAMES: u32 = 24_000;

    let mut data = Vec::with_capacity(FRAMES as usize * 2);
    for frame in 0..FRAMES {
        let t = frame as f32 / RATE;
        data.push((std::f32::consts::TAU * 220.0 * t).sin());
        data.push((std::f32::consts::TAU * 660.0 * t).sin());
    }

    let mut pool = SamplePool::new();
    let sample_id = pool
        .add(data, FRAMES, 2, RATE)
        .expect("stereo test sample should fit the pool");
    let mut playback = SamplePlayback::new();
    playback.configure_with_pool(&stereo_sample_ref(sample_id, FRAMES), 60, 1.0, &pool, RATE);

    let mut left = Vec::with_capacity(FRAMES as usize);
    let mut right = Vec::with_capacity(FRAMES as usize);
    for _ in 0..FRAMES {
        let (l, r) = playback.read_sample(&pool);
        left.push(l);
        right.push(r);
    }

    let l_220 = tone_correlation(&left, 220.0, RATE);
    let l_660 = tone_correlation(&left, 660.0, RATE);
    let r_220 = tone_correlation(&right, 220.0, RATE);
    let r_660 = tone_correlation(&right, 660.0, RATE);

    assert!(
        l_220 > 0.9 && l_660 < 0.01,
        "left: 220={l_220}, 660={l_660}"
    );
    assert!(
        r_660 > 0.9 && r_220 < 0.01,
        "right: 220={r_220}, 660={r_660}"
    );
    assert!((rendered_hz(&left, RATE) - 220.0).abs() < 220.0 * 0.05);
    assert!((rendered_hz(&right, RATE) - 660.0).abs() < 660.0 * 0.05);
}

#[test]
fn stereo_playback_keeps_single_channel_and_anticorrelated_content_isolated() {
    const RATE: f32 = 48_000.0;
    const FRAMES: u32 = 512;

    // L-only
    let mut l_only_data = Vec::with_capacity(FRAMES as usize * 2);
    // R-only
    let mut r_only_data = Vec::with_capacity(FRAMES as usize * 2);
    // Anti-correlated L = -R
    let mut anti_data = Vec::with_capacity(FRAMES as usize * 2);
    for frame in 0..FRAMES {
        let s = (std::f32::consts::TAU * 220.0 * frame as f32 / RATE).sin();
        l_only_data.extend_from_slice(&[s, 0.0]);
        r_only_data.extend_from_slice(&[0.0, s]);
        anti_data.extend_from_slice(&[s, -s]);
    }

    let mut pool = SamplePool::new();
    let l_id = pool.add(l_only_data, FRAMES, 2, RATE).unwrap();
    let r_id = pool.add(r_only_data, FRAMES, 2, RATE).unwrap();
    let anti_id = pool.add(anti_data, FRAMES, 2, RATE).unwrap();

    let mut l_play = SamplePlayback::new();
    l_play.configure_with_pool(&stereo_sample_ref(l_id, FRAMES), 60, 1.0, &pool, RATE);
    let mut l_peak = 0.0_f32;
    for _ in 0..FRAMES {
        let (l, r) = l_play.read_sample(&pool);
        l_peak = l_peak.max(l.abs());
        assert_eq!(r, 0.0, "L-only sample leaked into right channel");
    }
    assert!(l_peak > 0.9);

    let mut r_play = SamplePlayback::new();
    r_play.configure_with_pool(&stereo_sample_ref(r_id, FRAMES), 60, 1.0, &pool, RATE);
    let mut r_peak = 0.0_f32;
    for _ in 0..FRAMES {
        let (l, r) = r_play.read_sample(&pool);
        r_peak = r_peak.max(r.abs());
        assert_eq!(l, 0.0, "R-only sample leaked into left channel");
    }
    assert!(r_peak > 0.9);

    let mut anti_play = SamplePlayback::new();
    anti_play.configure_with_pool(&stereo_sample_ref(anti_id, FRAMES), 60, 1.0, &pool, RATE);
    let mut anti_peak = 0.0_f32;
    for _ in 0..FRAMES {
        let (l, r) = anti_play.read_sample(&pool);
        anti_peak = anti_peak.max(l.abs());
        assert!(
            (l + r).abs() < 1e-6,
            "anti-correlated pair drifted: l={l}, r={r}"
        );
    }
    assert!(anti_peak > 0.9);
}

#[test]
fn stereo_forward_loop_crossfade_blends_channels_independently() {
    const RATE: f32 = 48_000.0;
    const FRAMES: u32 = 64;

    let mut data = Vec::with_capacity(FRAMES as usize * 2);
    for frame in 0..FRAMES {
        if frame < 16 {
            // Pre-roll: L=1.0, R=0.0
            data.extend_from_slice(&[1.0, 0.0]);
        } else {
            // Loop body: L=0.0, R=0.8
            data.extend_from_slice(&[0.0, 0.8]);
        }
    }

    let mut pool = SamplePool::new();
    let sample_id = pool.add(data, FRAMES, 2, RATE).unwrap();
    let mut sample_ref = stereo_sample_ref(sample_id, FRAMES);
    sample_ref.loop_mode = LoopMode::Forward;
    sample_ref.loop_start = 16;
    sample_ref.loop_end = FRAMES;
    sample_ref.loop_crossfade = 8;

    let mut playback = SamplePlayback::new();
    playback.configure_with_pool(&sample_ref, 60, 1.0, &pool, RATE);
    // Crossfade window is [56, 64); frame 60 sits at progress = 0.5 and
    // crossfades with shadow frame 60 - 48 = 12 in the pre-roll.
    playback.seek_to(60.0);
    let (l, r) = playback.read_sample(&pool);
    assert!((l - 0.5).abs() < 1e-6, "expected L=0.5, got {l}");
    assert!((r - 0.4).abs() < 1e-6, "expected R=0.4, got {r}");
}

#[test]
fn mono_playback_returns_identical_stereo_pair() {
    const RATE: f32 = 48_000.0;
    const FRAMES: u32 = 256;

    let data: Vec<f32> = (0..FRAMES)
        .map(|frame| (std::f32::consts::TAU * 220.0 * frame as f32 / RATE).sin())
        .collect();

    let mut pool = SamplePool::new();
    let sample_id = pool.add(data, FRAMES, 1, RATE).unwrap();
    let mut playback = SamplePlayback::new();
    playback.configure_with_pool(&stereo_sample_ref(sample_id, FRAMES), 60, 0.75, &pool, RATE);

    let mut peak = 0.0_f32;
    for _ in 0..FRAMES {
        let (l, r) = playback.read_sample(&pool);
        assert_eq!(l, r, "mono playback must return identical L and R");
        peak = peak.max(l.abs());
    }
    assert!(peak > 0.7);
}

#[test]
fn stereo_transposed_playback_interpolates_channels_independently() {
    const RATE: f32 = 48_000.0;
    const FRAMES: u32 = 24_000;

    let mut data = Vec::with_capacity(FRAMES as usize * 2);
    for frame in 0..FRAMES {
        let t = frame as f32 / RATE;
        data.push((std::f32::consts::TAU * 220.0 * t).sin());
        data.push((std::f32::consts::TAU * 660.0 * t).sin());
    }

    let mut pool = SamplePool::new();
    let sample_id = pool
        .add(data, FRAMES, 2, RATE)
        .expect("stereo test sample should fit the pool");
    let mut playback = SamplePlayback::new();
    // +7 semitones (midi_note 67 vs root_key 60) drives fractional playback
    // positions so cubic_hermite runs on non-integer frames for both channels.
    playback.configure_with_pool(&stereo_sample_ref(sample_id, FRAMES), 67, 1.0, &pool, RATE);
    assert!((playback.speed - 2.0_f64.powf(7.0 / 12.0)).abs() < 1e-9);

    let mut left = Vec::new();
    let mut right = Vec::new();
    while playback.active && left.len() < FRAMES as usize {
        let (l, r) = playback.read_sample(&pool);
        left.push(l);
        right.push(r);
    }

    let expected_l_hz = 220.0 * 2.0_f32.powf(7.0 / 12.0);
    let expected_r_hz = 660.0 * 2.0_f32.powf(7.0 / 12.0);
    let measured_l_hz = rendered_hz(&left, RATE);
    let measured_r_hz = rendered_hz(&right, RATE);

    assert!(
        (measured_l_hz - expected_l_hz).abs() < expected_l_hz * 0.05,
        "expected left ~{expected_l_hz:.1} Hz, got {measured_l_hz:.1} Hz"
    );
    assert!(
        (measured_r_hz - expected_r_hz).abs() < expected_r_hz * 0.05,
        "expected right ~{expected_r_hz:.1} Hz, got {measured_r_hz:.1} Hz"
    );

    let l_target = tone_correlation(&left, expected_l_hz, RATE);
    let l_bleed = tone_correlation(&left, expected_r_hz, RATE);
    let r_target = tone_correlation(&right, expected_r_hz, RATE);
    let r_bleed = tone_correlation(&right, expected_l_hz, RATE);
    assert!(
        l_target > 0.9 && l_bleed < 0.02,
        "left lost separation: target={l_target}, bleed={l_bleed}"
    );
    assert!(
        r_target > 0.9 && r_bleed < 0.02,
        "right lost separation: target={r_target}, bleed={r_bleed}"
    );
}
