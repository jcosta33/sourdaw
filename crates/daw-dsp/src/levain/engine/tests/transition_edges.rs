use super::support::*;

/// End-to-end: no authored `crossfadeOutMs`, however absurd, may leave a
/// voice stuck part-way into its own zone. Two independent mechanisms now
/// hold this — the outgoing stream running dry completes the hand-over,
/// and `crossfade_rate_for` floors the ramp increment — and this asserts
/// the property rather than either mechanism, so it stays honest if one of
/// them is later replaced. The floor itself is pinned directly by
/// `a_crossfade_rate_always_advances_the_ramp`.
#[test]
fn an_absurd_authored_crossfade_out_still_completes() {
    /// 1e9 ms — eleven days. Its unfloored rate is 2.08e-14, six orders of
    /// magnitude under the ULP near 1.0, so the accumulator never moves.
    const ABSURD_MS: f32 = 1_000_000_000.0;
    /// 175 s at 48 kHz is the longest fade `f32::EPSILON` can express;
    /// 200 s of rendering clears it with margin.
    const BLOCKS: usize = 75_000;

    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    let sustain_data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    let transition_data: Vec<f32> = (0..SAMPLE_FRAMES).map(|_| 0.5_f32).collect();
    let sustain_sample = engine
        .add_sample(sustain_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("sustain sample should fit the bank");
    let transition_sample = engine
        .add_sample(transition_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("transition sample should fit the bank");

    engine.add_zone(wide_zone(
        0,
        sustain_sample,
        VelRange { lo: 0, hi: 127 },
        false,
    ));
    engine.build_zone_map(1, 1).expect("zone map should build");
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: transition_sample,
        mic: None,
        crossfade_out_ms: ABSURD_MS,
    });

    engine.note_on(60, 100);
    render(&mut engine, 4);
    engine.note_on(64, 100);
    render(&mut engine, BLOCKS);

    let slurred = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.note == 64)
        .expect("the slurred note must still be sounding");
    assert!(
        !slurred.crossfading,
        "an authored crossfade must finish: the voice is still crossfading \
         after {} s of audio, stuck at crossfade_amount {}",
        BLOCKS as f32 * 128.0 / SAMPLE_RATE,
        slurred.crossfade_amount
    );
}

/// End-to-end form of #1891: an authored attack far past the f32 ramp
/// limit must still hand the voice an audible level once the floored
/// increment completes (1/EPSILON = 65,536 blocks at 128), instead of
/// holding the voice inaudible for as long as the stream plays.
#[test]
fn an_absurd_authored_attack_still_becomes_audible() {
    /// Its raw increment is 2.4e-14, nine orders of magnitude under the
    /// ULP near 1.0, so the unfloored ramp never moves.
    const ABSURD_ATTACK_SECS: f32 = 1_000_000_000.0;
    /// The floored ramp completes at 1/EPSILON samples = 65,536 blocks;
    /// a little over measures the note in full-level sustain.
    const BLOCKS: usize = 66_000;
    /// Peak measured over the last 1,000 blocks — 2.7 s of audio.
    const TAIL_BLOCKS: usize = 1_000;

    let mut engine = engine_with_sawtooth_envelope(
        8,
        AdsrParams {
            attack: ABSURD_ATTACK_SECS,
            decay: 0.001,
            sustain: 1.0,
            release: 0.2,
        },
        SAMPLE_FRAMES,
    );
    engine.note_on(60, 100);
    let rendered = render(&mut engine, BLOCKS);

    let tail_peak = rendered[rendered.len() - TAIL_BLOCKS * 128..]
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
    assert!(
        tail_peak > 0.05,
        "an authored attack the f32 ramp could not express must still complete: \
         the note peaked at {tail_peak} after {} s of audio",
        BLOCKS as f32 * 128.0 / SAMPLE_RATE
    );
}

/// Single-bin magnitude, so one note's fundamental can be tracked through
/// a texture without pulling in an FFT.
fn tone_magnitude(samples: &[f32], freq_hz: f32) -> f32 {
    let omega = std::f32::consts::TAU * freq_hz / SAMPLE_RATE;
    let coeff = 2.0 * omega.cos();
    let mut s1 = 0.0_f32;
    let mut s2 = 0.0_f32;
    for &value in samples {
        let s0 = value + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
    }
    (s1 * s1 + s2 * s2 - coeff * s1 * s2).abs().sqrt() / samples.len() as f32
}

/// `LegatoEngine` stores the voice index a held note was given when its key
/// went down, and the glide arm trusted that index on nothing but `active`.
/// Freeing a run-dry voice with the key still held made the index
/// recyclable *during* the hold: the next note-on takes the slot, and the
/// remembered index then addresses a different, sounding note. Gliding it
/// drags that note to the new pitch, so a slur silences an unrelated note
/// mid-sound. Reachable on shipped banks — a non-looping zone held past the
/// end of its recording is every `loopMode: "none"` percussion sustain and
/// every pizzicato or spiccato note written longer than its sample.
#[test]
fn a_slur_must_not_glide_a_voice_that_no_longer_holds_the_note_it_was_stored_for() {
    /// 3 s at 48 kHz, long enough that the higher note is still ringing
    /// throughout the measurement window after its own pitch-up speed.
    const RING_FRAMES: u32 = 144_000;
    /// Blocks of 128 frames. The first note's recording is dry by 3 s.
    const BLOCKS_UNTIL_DRY: usize = 1_170; // 3.12 s
    const BLOCKS_BETWEEN: usize = 38; // ~0.1 s
    const BLOCKS_MEASURED: usize = 110; // ~0.29 s
    /// 200 Hz at the root key, transposed by the zone's own pitch
    /// correction: 13 semitones up for note 73, 2 for note 62.
    const HIGH_HZ: f32 = 423.86;
    const SLUR_HZ: f32 = 224.49;

    // Choir scales release by 1.0, so the free timing is the only variable.
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.begin_sample_bank("soprano");
    let data: Vec<f32> = (0..RING_FRAMES)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    let sample_id = engine
        .add_sample(data, RING_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
    zone.sample.end = RING_FRAMES;
    zone.sample.loop_mode = LoopMode::NoLoop;
    engine.add_zone(zone);
    engine.build_zone_map(1, 1).expect("zone map should build");
    engine.commit_sample_bank();

    // Key down and never lifted. Its recording runs out underneath it.
    engine.note_on(60, 100);
    render(&mut engine, BLOCKS_UNTIL_DRY);

    // Takes the slot note 60 just freed, and is 13 semitones away, so it
    // is outside the glide interval and triggers as a normal note.
    engine.note_on(73, 100);
    let before = render(&mut engine, BLOCKS_BETWEEN);
    let high_before = tone_magnitude(&before, HIGH_HZ);
    assert!(
        high_before > 1e-3,
        "the high note must be audible before the slur for this to measure \
         anything: magnitude {high_before}"
    );

    // Two semitones from the still-held note 60, so `find_closest_held`
    // picks 60 over 73 and the glide arm gets 60's stale voice index.
    engine.note_on(62, 100);
    let after = render(&mut engine, BLOCKS_MEASURED);
    let high_after = tone_magnitude(&after, HIGH_HZ);
    let slur_after = tone_magnitude(&after, SLUR_HZ);

    assert!(
        slur_after > 1e-3,
        "the slurred note must sound: magnitude {slur_after}"
    );
    assert!(
        high_after > high_before * 0.5,
        "the slur must leave the unrelated high note ringing: its \
         fundamental fell from {high_before} to {high_after} \
         ({:.1} dB) while the slurred note reads {slur_after}",
        20.0 * (high_after / high_before).log10()
    );
}

/// The RT invariant behind `crossfade_rate_for`, tested where it lives
/// rather than through the engine. Completing the crossfade when the
/// outgoing stream runs dry means an authored `crossfadeOutMs` can no
/// longer reach the stall through `start_legato_transition` — the
/// transition stream is always `NoLoop` and always ends — but the floor is
/// still what guarantees the ramp advances, and `start_crossfade` hands it
/// a stream that may loop indefinitely.
///
/// The stall is not hypothetical: `tick` accumulates this rate into an
/// `f32` in `[0, 1)`, and an `f32` add is a no-op once the addend drops
/// below half the accumulator's ULP.
#[test]
fn a_crossfade_rate_always_advances_the_ramp() {
    /// Requested fade lengths in seconds, spanning the built-in glide
    /// times, plausible authored values, and lengths whose unfloored rate
    /// underflows outright.
    const REQUESTED_SECS: [f32; 8] = [0.0, 0.02, 0.15, 5.0, 300.0, 1_000.0, 10_000.0, 1_000_000.0];

    for requested in REQUESTED_SECS {
        let rate = crossfade_rate_for(requested, SAMPLE_RATE);
        // The binding case is an accumulator just under 1.0, where the ULP
        // is largest. If the add moves the value there, it moves it
        // everywhere below.
        let worst_case = 1.0_f32 - f32::EPSILON;
        assert!(
            worst_case + rate > worst_case,
            "a {requested} s crossfade produced rate {rate:e}, which does \
             not advance an f32 accumulator near 1.0 — the ramp would \
             stall there and the voice would never finish crossfading"
        );
    }
}

/// Equal power is the right law for two live streams and the wrong one for
/// a live stream against silence. A transition recording is a short
/// gesture, so any fade longer than it left `gain_old` weighting a stream
/// reading 0.0 while `gain_new` held the arriving note under unity for the
/// rest of the ramp — not a slow arrival but a hole in the line, measured
/// at 29 dB below the default with a 100 ms recording under a 30 s fade.
/// It bit the built-in 40-150 ms defaults too, wherever a bank's recording
/// was shorter than the fade.
#[test]
fn a_fade_longer_than_its_transition_recording_still_reaches_full_level() {
    /// The transition recording is `SAMPLE_FRAMES` long — 100 ms, or 37
    /// blocks — so this window opens well after it has run out.
    const BLOCKS_AFTER_THE_RECORDING_ENDS: usize = 300;

    fn line_level_once_the_recording_is_gone(crossfade_out_ms: f32) -> f32 {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        let sustain_data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let transition_period = 6u32;
        let transition_data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % transition_period) as f32 / transition_period as f32 * 2.0 - 1.0)
            .collect();
        let sustain_sample = engine
            .add_sample(sustain_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("sustain sample should fit the bank");
        let transition_sample = engine
            .add_sample(transition_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("transition sample should fit the bank");
        engine.add_zone(wide_zone(
            0,
            sustain_sample,
            VelRange { lo: 0, hi: 127 },
            false,
        ));
        engine.build_zone_map(1, 1).expect("zone map should build");
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: transition_sample,
            mic: None,
            crossfade_out_ms,
        });

        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_on(64, 100);
        render(&mut engine, 37);
        rms(&render(&mut engine, BLOCKS_AFTER_THE_RECORDING_ENDS))
    }

    // The 40 ms fast default finishes inside the recording, so this is the
    // line at its intended level.
    let default_fade = line_level_once_the_recording_is_gone(0.0);
    // Five seconds: the recording is 100 ms, so the remaining 98% of the
    // ramp used to run against silence.
    let long_fade = line_level_once_the_recording_is_gone(5_000.0);

    assert!(
        long_fade > default_fade * 0.8,
        "once the transition recording is gone the arriving note must be at \
         its own level: RMS {long_fade} under a 5 s fade against \
         {default_fade} under the default, {:.1} dB apart",
        20.0 * (long_fade / default_fade).log10()
    );
}

/// F14 — `loop_crossfade` is stored on every voice and was never read, so
/// a loop whose start and end aren't waveform-continuous clicks on every
/// repeat despite the doc promising a seam crossfade.
#[test]
fn loop_crossfade_smooths_the_seam_instead_of_clicking() {
    fn render_stepped_loop(loop_crossfade: u32) -> Vec<f32> {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 4);
        let loop_len = 480u32; // 10 ms at 48 kHz
        let loop_start = 240u32; // pre-roll the fade blends against
        let total = loop_start + loop_len;
        // A ramp that is continuous everywhere except the wrap from just
        // under +1.0 back to -1.0 isolates the loop-seam discontinuity:
        // it is the *only* click in the waveform, so `max_delta` below
        // measures the seam and nothing else. The ramp keeps its slope
        // through the pre-roll before `loop_start` — the fade consumes
        // that material, so it must lead into the loop continuously.
        let data: Vec<f32> = (0..total)
            .map(|i| (i as f32 - loop_start as f32) / loop_len as f32 * 2.0 - 1.0)
            .collect();
        let sample_id = engine
            .add_sample(data, total, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        engine.add_zone(Zone {
            id: 0,
            key: KeyRange { lo: 0, hi: 127 },
            vel: VelRange { lo: 0, hi: 127 },
            articulation: 0,
            rr_pos: 0,
            rr_len: 1,
            mic: 0,
            is_release: false,
            sample: SampleRef {
                sample_id,
                root_key: 60,
                tune_cents: 0,
                start: 0,
                end: total,
                loop_mode: LoopMode::Forward,
                loop_start,
                loop_end: total,
                loop_crossfade,
            },
            amp_env: AdsrParams {
                attack: 0.0001,
                decay: 0.0001,
                sustain: 1.0,
                release: 0.2,
            },
            gain_db: 0.0,
        });
        engine.build_zone_map(1, 1).expect("zone map should build");
        engine.note_on(60, 100);
        render(&mut engine, 40)
    }

    fn max_delta(samples: &[f32]) -> f32 {
        samples
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0.0_f32, f32::max)
    }

    let click_without = max_delta(&render_stepped_loop(0)[1024..]);
    let click_with = max_delta(&render_stepped_loop(96)[1024..]);

    assert!(
        click_with < click_without * 0.5,
        "loop_crossfade must smooth the seam discontinuity: \
         {click_without} -> {click_with}"
    );
    // A correct fade spreads the wrap's 2.0 discontinuity across its
    // 96-frame span, so the residual per-sample step is bounded by the
    // spread step plus the ramp's own slope. A shadow read anchored at
    // `loop_start + offset` instead hands over to the wrapped playhead
    // with a step of span × slope (0.4) — an order of magnitude above
    // this bound — while still passing the ratio check above.
    let residual_bound = (2.0 / 96.0 + 2.0 / 480.0) * 1.5;
    assert!(
        click_with < residual_bound,
        "the crossfaded seam still stepped by {click_with} against a correct-fade \
         residual bound of {residual_bound}; the shadow read is not converging on \
         loop_start"
    );
}
