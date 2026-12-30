use super::support::*;

// ── #1848: modelled release and crossfade legato, for banks that ship
//    no recorded release or interval samples ──────────────────────────

/// One zone whose sample is loud for `loud_frames` and then silent, looped
/// over its whole length — the shape every shipped Levain sustain zone has
/// (`loopStart` 0, `loopEnd` = frame count), with the silent half standing
/// in for the point past which there is nothing left to play.
fn engine_with_half_silent_loop(release: f32, loud_frames: u32) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    let data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| {
            if frame >= loud_frames {
                return 0.0;
            }
            (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0
        })
        .collect();
    let sample_id = engine
        .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
    zone.amp_env.release = release;
    engine.add_zone(zone);
    engine
        .build_zone_map(1, 1)
        .expect("test zone map should build");
    engine
}

/// A forward loop is SFZ's `loop_sustain`, not `loop_continuous`: the loop
/// runs while the note is held, and "during the release phase, there's no
/// looping". Every shipped bank loops the *whole* sustain sample with a
/// zero-frame seam crossfade, so a release that kept looping wraps the
/// playhead back onto the recording's own attack under the release fade.
#[test]
fn release_leaves_the_sustain_loop_instead_of_wrapping_into_the_attack() {
    // Loud for the first eighth of the sample, silent after. A note-off
    // taken inside the silent part must stay silent; only a wrap back to
    // frame 0 can make it sound again.
    let loud_frames = SAMPLE_FRAMES / 8;
    let mut engine = engine_with_half_silent_loop(5.0, loud_frames);

    engine.note_on(60, 100);
    let held = render(&mut engine, 4);
    assert!(
        peak(&held) > 0.1,
        "the held note must sound before the release is measured; got {}",
        peak(&held)
    );

    engine.note_off(60);
    // Render past the loop end (SAMPLE_FRAMES = 4800 frames = 37.5 blocks),
    // then measure the window a wrap would land the loud eighth in.
    render(&mut engine, 34);
    let after_the_loop_end = render(&mut engine, 4);

    assert!(
        peak(&after_the_loop_end) < peak(&held) * 0.02,
        "a released voice must run out of the sustain loop and stop, not \
         wrap back onto the sample's own attack: peak after the loop end \
         is {} against {} while held",
        peak(&after_the_loop_end),
        peak(&held)
    );
}

/// Crossfade legato with no interval sample: the incoming zone must enter
/// at the outgoing voice's own playhead, not at frame 0, or every slur
/// re-articulates the target zone's recorded onset.
#[test]
fn crossfade_legato_enters_the_new_zone_past_its_recorded_onset() {
    // Loud onset over the first half, quiet body after — an exaggerated
    // stand-in for a sustain sample's attack transient.
    const ONSET_FRAMES: u32 = SAMPLE_FRAMES / 2;
    const BODY_LEVEL: f32 = 0.15;

    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    let data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| {
            let level = if frame < ONSET_FRAMES {
                1.0
            } else {
                BODY_LEVEL
            };
            ((frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0) * level
        })
        .collect();
    let sample_id = engine
        .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    engine.add_zone(wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false));
    engine
        .build_zone_map(1, 1)
        .expect("test zone map should build");

    // Hold 60 until its playhead is well inside the quiet body (24 blocks
    // = 3072 frames, past the 2400-frame onset).
    engine.note_on(60, 100);
    render(&mut engine, 20);
    let body = render(&mut engine, 4);

    // Slur to 64. No transition sample is registered, so this is the
    // crossfade-legato fallback.
    engine.note_on(64, 100);
    // Eight blocks covers the 30 ms fast-legato crossfade almost entirely
    // while leaving the matched playhead short of the loop end.
    let slur = render(&mut engine, 8);

    assert!(
        peak(&slur) < peak(&body) * 3.0,
        "a crossfade slur must not re-articulate the target zone's onset: \
         peak across the transition is {} against {} for the body the \
         outgoing voice was already sounding, and the onset in this sample \
         is {:.1}x the body",
        peak(&slur),
        peak(&body),
        1.0 / BODY_LEVEL
    );
}

/// A long non-looping zone, so the release envelope — not the end of the
/// sample — is what the tail measures.
///
/// Loaded through the staged-bank path (`begin_sample_bank` …
/// `commit_sample_bank`), because that is the only route the worklet
/// actually drives: nothing in `src/` calls `LevainInstance::set_instrument`,
/// so an instrument-derived behaviour wired only to that export would never
/// reach a player.
fn engine_with_long_dry_zone(instrument_id: &str) -> LevainEngine {
    engine_with_dry_zone_of(instrument_id, 96_000) // 2 s at 48 kHz
}

fn engine_with_dry_zone_of(instrument_id: &str, long_frames: u32) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.begin_sample_bank(instrument_id);
    let data: Vec<f32> = (0..long_frames)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    let sample_id = engine
        .add_sample(data, long_frames, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
    zone.sample.end = long_frames;
    zone.sample.loop_mode = LoopMode::NoLoop;
    // The release every shipped manifest carries for a sustaining
    // articulation, emitted by `scripts/download-levain-samples.ts` from
    // articulation type alone.
    zone.amp_env.release = 0.5;
    engine.add_zone(zone);
    engine
        .build_zone_map(1, 1)
        .expect("test zone map should build");
    assert!(
        engine.commit_sample_bank(),
        "the staged test bank should commit"
    );
    engine
}

/// A marimba is not a horn. Percussion and choir are the two families whose
/// realism preset is neutral (`Instrument::Other` — no body, sympathetic,
/// bow or breath contribution), so the difference between these two renders
/// is the modelled release and nothing else.
#[test]
fn release_time_follows_the_instrument_family() {
    fn tail_rms(instrument_id: &str) -> f32 {
        let mut engine = engine_with_long_dry_zone(instrument_id);
        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_off(60);
        render(&mut engine, 320); // ~0.85 s of release
        rms(&render(&mut engine, 8))
    }

    let percussion = tail_rms("marimba");
    let choir = tail_rms("soprano");

    assert!(
        percussion > choir * 3.0,
        "an undamped percussion bar must ring on where a breath-stopped \
         voice does not: marimba tail RMS {percussion} against soprano \
         {choir} at the same point in the release"
    );
}

/// Timpani is the one percussion instrument here whose note-off is a
/// physical damp — the player's hand on the head — where a marimba or
/// glockenspiel bar is undamped and rings on regardless. Folding it into
/// the struck-bar 4.6 would stretch every existing timpani part's note-off
/// from ~2.3 s to ~10.4 s of ring. Its own recordings already say it is the
/// shortest of the three (1.74 s against 2.31 and 2.50).
#[test]
fn timpani_damps_faster_than_an_undamped_struck_bar() {
    /// 8 s, so the recording still has audio to shape 3 s into the release
    /// and the voice is not freed by running dry instead.
    const LONG_FRAMES: u32 = 384_000;
    /// ~3 s of release at 128 frames a block, where a 1.75 s and a 2.3 s
    /// time constant are 3.6 dB apart rather than the 1 dB they differ by
    /// in the first second.
    const RELEASE_BLOCKS: usize = 1_125;

    fn tail_rms(instrument_id: &str) -> f32 {
        let mut engine = engine_with_dry_zone_of(instrument_id, LONG_FRAMES);
        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_off(60);
        render(&mut engine, RELEASE_BLOCKS);
        rms(&render(&mut engine, 8))
    }

    let timpani = tail_rms("timpani");
    let marimba = tail_rms("marimba");
    let choir = tail_rms("soprano");

    assert!(
        timpani < marimba * 0.8,
        "a damped drum must stop sooner than an undamped bar: timpani tail \
         RMS {timpani} against marimba {marimba} at the same point"
    );
    assert!(
        timpani > choir * 10.0,
        "it is still percussion, not the neutral default: timpani tail RMS \
         {timpani} against soprano {choir}"
    );
}

/// The family model has to survive on the shape it was measured from. All
/// three shipped percussion banks are non-looping one-shots, so a release
/// model that only reached looping zones would leave the 4.6 tuned against
/// recordings it can no longer affect. Freeing a run-dry voice does not
/// cost this: the slot is reclaimed only once the recording has nothing
/// left to read, which is after the whole window measured here.
#[test]
fn the_family_release_still_shapes_a_percussion_one_shot() {
    const RING_FRAMES: u32 = 110_400; // 2.3 s, the measured marimba ringdown
    const BLOCKS_AFTER_OFF: usize = 375; // 1.0 s, well inside the recording

    fn tail_rms(instrument_id: &str) -> f32 {
        let mut engine = engine_with_percussion_one_shot(instrument_id, 8, RING_FRAMES);
        engine.note_on(60, 100);
        render(&mut engine, 38);
        engine.note_off(60);
        render(&mut engine, BLOCKS_AFTER_OFF);
        rms(&render(&mut engine, 8))
    }

    let percussion = tail_rms("marimba");
    let choir = tail_rms("soprano");

    assert!(
        percussion > choir * 3.0,
        "letting go of a mallet must not damp the bar: marimba one-shot \
         tail RMS {percussion} against soprano {choir} one second after \
         note-off, with the recording still playing in both"
    );
}
