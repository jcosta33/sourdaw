use super::support::*;

// ── Per-note expression targeting (audit MD-2, review round 1) ─────────

// A cancelled humanized attack has no release tail. Observe the exact
// note/channel starting before a release fixture claims it is ringing.
fn render_until_target_attack_starts(engine: &mut LevainEngine, note: u8, channel: u8) {
    let humanize_frames =
        (engine.humanizer.config.timing_max * engine.humanizer.amount * SAMPLE_RATE).ceil()
            as usize;
    let ensemble_frames = engine
        .ensemble_timing
        .onset_delay_samples(note, SAMPLE_RATE) as usize;
    let max_blocks = (humanize_frames + ensemble_frames) / 128 + 2;
    for _ in 0..max_blocks {
        let output = render(engine, 1);
        let started = engine.voice_pool.voices.iter().any(|voice| {
            voice.active
                && voice.held
                && voice.note == note
                && voice.channel == channel
                && !voice.attack_is_pending()
                && voice.amp_env.current_level() > 0.0
        });
        if started {
            assert!(output.iter().any(|sample| sample.abs() > 1e-6));
            return;
        }
    }
    panic!("note {note} on channel {channel} never started within its onset bound");
}

#[test]
fn expression_skips_a_still_ringing_voice_at_the_same_pitch() {
    let mut engine = engine_with_sawtooth_zone();
    engine.note_on(60, 100);
    render_until_target_attack_starts(&mut engine, 60, 0);
    engine.note_off(60);
    engine.note_on(60, 100);

    let before = active_voices_at(&engine, 60);
    assert_eq!(
        before.len(),
        2,
        "the release tail and the retrigger must both be active"
    );
    assert_eq!((before[0].1, before[1].1), (false, true));

    engine.note_expression(60, 0, 12.0, 0.0, 0.0);

    assert_eq!(
        active_voices_at(&engine, 60),
        vec![(0, false, 0.0), (0, true, 12.0)],
        "only the held voice may take the bend; the ringing tail keeps its pitch"
    );
}

#[test]
fn expression_addressed_to_another_member_channel_is_ignored() {
    let mut engine = engine_with_sawtooth_zone();
    engine.note_on_with_channel(60, 100, 2);

    // Same pitch, wrong member channel — a note this voice does not own.
    engine.note_expression(60, 3, 12.0, 1.0, 1.0);

    assert_eq!(
        active_voices_at(&engine, 60),
        vec![(2, true, 0.0)],
        "a voice must only take expression addressed to its own channel"
    );

    engine.note_expression(60, 2, 12.0, 0.0, 0.0);
    assert_eq!(active_voices_at(&engine, 60), vec![(2, true, 12.0)]);
}

/// Levain collapses a second note-on at a pitch it is already sounding into
/// a legato transition, so unlike Fermenter it never holds two voices at one
/// pitch from two member channels — the surviving voice carries the newer
/// channel. Recorded because it is the reason the cross-channel coexistence
/// case is untestable here, not because it is desirable.
#[test]
fn a_same_pitch_note_on_hands_the_voice_to_the_new_member_channel() {
    let mut engine = engine_with_sawtooth_zone();
    engine.note_on_with_channel(60, 100, 2);
    engine.note_on_with_channel(60, 100, 3);

    let voices = active_voices_at(&engine, 60);
    assert_eq!(voices.len(), 1, "legato collapses the pair into one voice");
    assert_eq!(
        voices[0].0, 3,
        "the surviving voice carries the newer channel"
    );

    engine.note_expression(60, 3, 12.0, 0.0, 0.0);
    assert_eq!(active_voices_at(&engine, 60), vec![(3, true, 12.0)]);
}

#[test]
fn note_off_can_be_narrowed_to_one_member_channel() {
    let mut engine = engine_with_sawtooth_zone();
    // A retrigger over a ringing tail is how Levain ends up with two voices
    // at one pitch; give them distinct channels to narrow against.
    engine.note_on_with_channel(60, 100, 2);
    render_until_target_attack_starts(&mut engine, 60, 2);
    engine.note_off_on_channel(60, 2);
    engine.note_on_with_channel(60, 100, 3);
    render_until_target_attack_starts(&mut engine, 60, 3);

    engine.note_off_on_channel(60, 3);

    let held: Vec<(u8, bool)> = active_voices_at(&engine, 60)
        .into_iter()
        .map(|(channel, held, _)| (channel, held))
        .collect();
    assert_eq!(held, vec![(2, false), (3, false)]);
}

#[test]
fn channel_agnostic_note_off_still_releases_every_voice_at_the_pitch() {
    let mut engine = engine_with_sawtooth_zone();
    engine.note_on_with_channel(60, 100, 2);
    render_until_target_attack_starts(&mut engine, 60, 2);
    engine.note_off(60);
    engine.note_on_with_channel(60, 100, 3);
    render_until_target_attack_starts(&mut engine, 60, 3);

    // Channel-unaware callers (scheduled playback, panic) must not be able
    // to leave a voice hanging.
    engine.note_off(60);

    let held: Vec<bool> = active_voices_at(&engine, 60)
        .into_iter()
        .map(|(_, held, _)| held)
        .collect();
    assert_eq!(held, vec![false, false]);
}

#[test]
fn a_recycled_voice_starts_from_neutral_expression() {
    // One voice only, so the second note-on is guaranteed to steal and
    // re-trigger the very voice that carried the expression. Humanization
    // is off on both engines: its per-note tuning/timing/start offsets
    // are random per note by design, and the second note-on draws a
    // different offset than the baseline's first — this test compares two
    // notes' waveforms, so it must isolate the expression reset it is
    // about from that deliberate variation.
    let mut engine = engine_with_sawtooth_zone_voices(1);
    engine.set_param("humanize", 0.0);
    engine.note_on(60, 100);
    engine.note_expression(60, 0, 12.0, 1.0, 1.0);
    engine.note_off(60);
    engine.note_on(60, 100);
    let recycled = render(&mut engine, 24);

    let mut reference = engine_with_sawtooth_zone_voices(1);
    reference.set_param("humanize", 0.0);
    reference.note_on(60, 100);
    let baseline = render(&mut reference, 24);

    assert_eq!(
        zero_crossings(&recycled[2048..]),
        zero_crossings(&baseline[2048..]),
        "a stolen voice must not inherit the previous note's bend"
    );
    let ratio = rms(&recycled[2048..]) / rms(&baseline[2048..]);
    assert!(
        (0.95..=1.05).contains(&ratio),
        "a stolen voice must not inherit the previous note's pressure, got {ratio}x"
    );
}
