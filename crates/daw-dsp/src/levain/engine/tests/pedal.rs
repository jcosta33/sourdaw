use super::support::*;

/// F14 — `PedalDeferredRelease::release_pedal` computes staggered timing
/// per note and the callback discarded it as `_stagger`, so every
/// deferred note-off fired in the same instant the pedal lifted.
#[test]
fn pedal_release_staggers_deferred_note_offs() {
    let mut engine = engine_with_sawtooth_zone_voices(4);
    // Three overlapping notes on one zone would otherwise trigger the
    // (unrelated) legato engine's synthetic glide, which reuses a voice
    // rather than allocating one per note — isolate the pedal-stagger
    // behaviour this test targets.
    engine.set_param("legato_enabled", 0.0);
    engine.handle_cc(64, 127); // sustain pedal down
    engine.note_on(60, 100);
    engine.note_on(62, 100);
    engine.note_on(64, 100);
    engine.note_off(60);
    engine.note_off(62);
    engine.note_off(64);
    render(&mut engine, 1);

    let is_releasing = |engine: &LevainEngine, note: u8| {
        engine
            .voice_pool
            .voices
            .iter()
            .any(|v| v.active && v.note == note && v.amp_env.is_releasing())
    };
    assert!(!is_releasing(&engine, 60));
    assert!(!is_releasing(&engine, 62));
    assert!(!is_releasing(&engine, 64));

    engine.handle_cc(64, 0); // lift the pedal

    // The first deferred note-off (zero stagger) fires synchronously
    // with the CC message; the audit finding is that the others used to
    // as well, instead of waiting out their computed stagger.
    assert!(
        is_releasing(&engine, 60),
        "the first deferred note-off must fire immediately"
    );
    assert!(
        !is_releasing(&engine, 62) || !is_releasing(&engine, 64),
        "later deferred note-offs must be staggered rather than releasing \
         in the same instant as the first"
    );

    // The largest computed stagger is well under 30 ms; render past it.
    render(&mut engine, 20);
    assert!(is_releasing(&engine, 62));
    assert!(is_releasing(&engine, 64));
}

fn is_note_releasing(engine: &LevainEngine, note: u8) -> bool {
    engine
        .voice_pool
        .voices
        .iter()
        .any(|v| v.active && v.note == note && v.amp_env.is_releasing())
}

/// Sustain is a continuous position, not a halfway latch: a note-off
/// under CC64=63 defers, CC64=1 still holds, and only 0 lifts — firing
/// the deferred note-offs through the same staggered release path a
/// full-pedal lift uses.
#[test]
fn partial_sustain_position_holds_until_zero_then_releases_with_stagger() {
    let mut engine = engine_with_sawtooth_zone_voices(4);
    // Disable legato so three overlapping notes keep one voice each
    // (as in `pedal_release_staggers_deferred_note_offs`).
    engine.set_param("legato_enabled", 0.0);

    engine.handle_cc(64, 63); // a partial pedal position
    engine.note_on(60, 100);
    engine.note_on(62, 100);
    engine.note_on(64, 100);
    engine.note_off(60);
    engine.note_off(62);
    engine.note_off(64);
    render(&mut engine, 1);

    assert!(
        engine.expression.sustain_pedal,
        "a partial CC64 position must hold the pedal"
    );
    assert!(
        !is_note_releasing(&engine, 60) && !is_note_releasing(&engine, 62),
        "a note-off under a partial pedal position must defer"
    );

    engine.handle_cc(64, 1); // near-zero but still nonzero: still held
    render(&mut engine, 1);
    assert!(
        engine.expression.sustain_pedal,
        "CC64=1 is still a nonzero position and must hold the pedal"
    );
    assert!(
        !is_note_releasing(&engine, 60) && !is_note_releasing(&engine, 62),
        "the note-offs must stay deferred while any nonzero value holds"
    );

    engine.handle_cc(64, 0); // only 0 lifts the pedal

    assert!(
        !engine.expression.sustain_pedal,
        "only CC64=0 releases the pedal"
    );
    assert!(
        is_note_releasing(&engine, 60),
        "the first deferred note-off must fire immediately on the lift"
    );
    assert!(
        !is_note_releasing(&engine, 62) || !is_note_releasing(&engine, 64),
        "later deferred note-offs must be staggered rather than releasing \
         in the same instant as the first"
    );

    // The largest computed stagger is well under 30 ms; render past it.
    render(&mut engine, 20);
    assert!(is_note_releasing(&engine, 62));
    assert!(is_note_releasing(&engine, 64));
}

/// The pedal's falling edge fires exactly on a nonzero → 0 transition.
/// A descent between nonzero positions (127 → 63 → 1) crosses the old
/// `>= 64` latch threshold on the way and must not release anything.
#[test]
fn sustain_release_fires_only_on_the_nonzero_to_zero_edge() {
    let mut engine = engine_with_sawtooth_zone_voices(2);
    engine.set_param("legato_enabled", 0.0);
    engine.handle_cc(64, 127);
    engine.note_on(60, 100);
    engine.note_off(60);
    render(&mut engine, 1);
    assert!(
        !is_note_releasing(&engine, 60),
        "the pedal defers the note-off"
    );

    for value in [63, 1, 127] {
        engine.handle_cc(64, value);
        assert!(
            !is_note_releasing(&engine, 60),
            "CC64={value} is still a held position; the falling edge must \
             not fire between nonzero values"
        );
    }

    engine.handle_cc(64, 0);
    assert!(
        is_note_releasing(&engine, 60),
        "the deferred note-off must fire exactly when the value reaches 0"
    );
}

#[test]
fn fallback_sustain_deferred_note_off_releases_on_every_nonzero_to_zero_edge() {
    for seq in [&[127_u8, 0][..], &[127_u8, 63, 0][..]] {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.clear_zones();
        engine.handle_cc(64, seq[0]);
        engine.note_on(60, 100);
        render(&mut engine, 1);
        engine.note_off(60);
        render(&mut engine, 1);

        for &value in &seq[1..seq.len() - 1] {
            engine.handle_cc(64, value);
            render(&mut engine, 1);
        }

        assert!(
            engine.fallback.has_started_note(60),
            "fallback note 60 must remain held before CC64=0 for sequence {seq:?}"
        );
        assert!(
            engine.active_voice_count() > 0,
            "fallback voice must remain active before CC64=0 for sequence {seq:?}"
        );

        engine.handle_cc(64, 0);
        let tail = render(&mut engine, 1600);
        let final_block = &tail[tail.len() - 128..];
        assert!(
            !engine.fallback.has_started_note(60),
            "fallback note 60 must release after CC64=0 for sequence {seq:?}"
        );
        assert_eq!(
            engine.active_voice_count(),
            0,
            "fallback voices must drain to zero after CC64=0 for sequence {seq:?}"
        );
        assert_eq!(
            peak(final_block),
            0.0,
            "final block must be silent after fallback release for sequence {seq:?}"
        );
    }

    // Multi-note staggered pedal release with intermediate partial pedal step.
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.clear_zones();
    engine.handle_cc(64, 127);
    engine.note_on(60, 100);
    engine.note_on(64, 100);
    render(&mut engine, 1);
    engine.note_off(60);
    engine.note_off(64);
    render(&mut engine, 1);
    engine.handle_cc(64, 63);
    render(&mut engine, 1);

    assert!(
        engine.fallback.has_started_note(60) && engine.fallback.has_started_note(64),
        "both fallback notes must remain held before CC64=0"
    );
    assert!(
        engine.active_voice_count() > 0,
        "fallback voices must remain active before CC64=0"
    );

    engine.handle_cc(64, 0);
    let tail = render(&mut engine, 1600);
    let final_block = &tail[tail.len() - 128..];
    assert!(
        !engine.fallback.has_started_note(60),
        "first staggered fallback note 60 must release after CC64=0"
    );
    assert!(
        !engine.fallback.has_started_note(64),
        "staggered fallback note 64 must release after CC64=0"
    );
    assert_eq!(
        engine.active_voice_count(),
        0,
        "all staggered fallback voices must drain to zero after CC64=0"
    );
    assert_eq!(
        peak(final_block),
        0.0,
        "final block must be silent after staggered fallback release"
    );
}
