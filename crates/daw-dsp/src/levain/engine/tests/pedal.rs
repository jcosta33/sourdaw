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

#[test]
fn deferred_pedal_release_does_not_silence_retriggered_pitch_and_fires_release_once_per_voice() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.set_param("legato_enabled", 0.0);
    let data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    let sample_id = engine
        .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let full_vel = VelRange { lo: 0, hi: 127 };
    engine.add_zone(wide_zone(0, sample_id, full_vel, false));
    engine.add_zone(wide_zone(1, sample_id, full_vel, true));
    engine.build_zone_map(1, 1).expect("zone map should build");

    let release_trigger_count = |engine: &LevainEngine, note: u8| {
        engine
            .voice_pool
            .voices
            .iter()
            .filter(|voice| voice.active && !voice.held && voice.note == note)
            .filter(|voice| {
                engine
                    .zone_map
                    .get_zone(voice.zone_id)
                    .is_some_and(|zone| zone.is_release)
            })
            .count()
    };

    engine.handle_cc(64, 127);
    engine.note_on(60, 100);
    let first_idx = engine
        .voice_pool
        .voices
        .iter()
        .position(|voice| voice.active && voice.held && voice.note == 60)
        .expect("first voice must be held");
    render(&mut engine, 400);
    engine.note_off(60);

    engine.note_on(60, 100);
    let second_idx = engine
        .voice_pool
        .voices
        .iter()
        .enumerate()
        .position(|(idx, voice)| {
            idx != first_idx && voice.active && voice.held && voice.note == 60
        })
        .expect("retriggered voice must allocate a separate held slot");
    render(&mut engine, 1);
    assert_eq!(release_trigger_count(&engine, 60), 0);

    engine.handle_cc(64, 0);
    render(&mut engine, 30);

    let first_voice = &engine.voice_pool.voices[first_idx];
    assert!(
        !first_voice.held && (!first_voice.active || first_voice.amp_env.is_releasing()),
        "lifting pedal must release the originally deferred voice"
    );
    let second_voice = &engine.voice_pool.voices[second_idx];
    assert!(
        second_voice.active && second_voice.held && !second_voice.amp_env.is_releasing(),
        "retriggered voice at the same pitch must remain active, held, and not releasing"
    );
    assert_eq!(
        release_trigger_count(&engine, 60),
        1,
        "exactly one release-trigger voice must fire on pedal lift even with a fresh retrigger"
    );
    assert!(
        rms(&render(&mut engine, 8)) > 1e-3,
        "retriggered voice must remain audible after deferred release fires"
    );

    render(&mut engine, 400);
    engine.note_off(60);
    let second_voice = &engine.voice_pool.voices[second_idx];
    assert!(
        !second_voice.held && second_voice.amp_env.is_releasing(),
        "releasing the retriggered note must now release the second voice"
    );
    assert_eq!(
        release_trigger_count(&engine, 60),
        2,
        "the second voice must fire its own release-trigger voice upon release"
    );
}

#[test]
fn staggered_pedal_release_does_not_silence_retriggered_pitch() {
    let mut engine = engine_with_sawtooth_zone_voices(8);
    engine.set_param("legato_enabled", 0.0);
    engine.handle_cc(64, 127);
    engine.note_on(60, 100);
    engine.note_on(62, 100);
    let first_62_idx = engine
        .voice_pool
        .voices
        .iter()
        .position(|voice| voice.active && voice.held && voice.note == 62)
        .expect("first 62 voice must be held");
    render(&mut engine, 1);
    engine.note_off(60);
    engine.note_off(62);

    engine.handle_cc(64, 0);
    assert_eq!(
        engine.pending_staggered_count, 1,
        "second deferred note must be queued in pending_staggered_releases"
    );

    engine.note_on(62, 100);
    let retriggered_62_idx = engine
        .voice_pool
        .voices
        .iter()
        .enumerate()
        .position(|(idx, voice)| {
            idx != first_62_idx && voice.active && voice.held && voice.note == 62
        })
        .expect("retriggered 62 must allocate a new held voice");

    render(&mut engine, 30);
    assert_eq!(engine.pending_staggered_count, 0);

    let first_62 = &engine.voice_pool.voices[first_62_idx];
    assert!(
        !first_62.held && (!first_62.active || first_62.amp_env.is_releasing()),
        "staggered release must release the original 62 voice"
    );
    let retriggered_62 = &engine.voice_pool.voices[retriggered_62_idx];
    assert!(
        retriggered_62.active && retriggered_62.held && !retriggered_62.amp_env.is_releasing(),
        "staggered pedal release must not silence the retriggered 62 voice"
    );
    assert!(
        rms(&render(&mut engine, 8)) > 1e-3,
        "retriggered 62 voice must remain audible"
    );
}

#[test]
fn fallback_deferred_pedal_release_does_not_silence_retriggered_pitch() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.clear_zones();
    engine.handle_cc(64, 127);
    engine.note_on(60, 100);
    render(&mut engine, 2);
    engine.note_off(60);
    engine.note_on(60, 100);
    render(&mut engine, 2);

    engine.handle_cc(64, 0);
    render(&mut engine, 1600);

    assert!(
        engine.fallback.has_started_note(60),
        "retriggered fallback note 60 must remain held after pedal lift"
    );
    assert_eq!(
        engine.active_voice_count(),
        1,
        "first fallback voice must drain while retriggered voice stays active"
    );
    assert!(
        rms(&render(&mut engine, 8)) > 1e-3,
        "retriggered fallback note must remain audible"
    );

    engine.note_off(60);
    let tail = render(&mut engine, 1600);
    assert!(!engine.fallback.has_started_note(60));
    assert_eq!(engine.active_voice_count(), 0);
    assert_eq!(peak(&tail[tail.len() - 128..]), 0.0);
}

#[test]
fn deferred_pedal_release_isolates_midi_channels() {
    let mut engine = engine_with_sawtooth_zone_voices(8);
    engine.set_param("legato_enabled", 0.0);
    engine.handle_cc(64, 127);
    engine.note_on_with_channel(60, 100, 0);
    engine.note_on_with_channel(60, 100, 1);
    render(&mut engine, 2);

    engine.note_off_on_channel(60, 0);
    engine.handle_cc(64, 0);
    render(&mut engine, 100);

    assert!(
        !engine
            .voice_pool
            .voices
            .iter()
            .any(|voice| voice.active && voice.note == 60 && voice.channel == 0),
        "channel-0 sample voice must release and drain after pedal lift"
    );
    let ch1_voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.note == 60 && voice.channel == 1)
        .expect("channel-1 sample voice must remain active");
    assert!(ch1_voice.held && !ch1_voice.amp_env.is_releasing());
    assert!(rms(&render(&mut engine, 8)) > 1e-3);

    let mut fallback = LevainEngine::new(SAMPLE_RATE, 8);
    fallback.clear_zones();
    fallback.handle_cc(64, 127);
    fallback.note_on_with_channel(60, 100, 0);
    fallback.note_on_with_channel(60, 100, 1);
    render(&mut fallback, 2);

    fallback.note_off_on_channel(60, 0);
    fallback.handle_cc(64, 0);
    render(&mut fallback, 1600);

    assert!(!fallback.fallback.has_started_note_matching(60, Some(0)));
    assert!(fallback.fallback.has_started_note_matching(60, Some(1)));
    assert_eq!(fallback.active_voice_count(), 1);
    assert!(rms(&render(&mut fallback, 8)) > 1e-3);
}

#[test]
fn deferred_and_staggered_release_queues_release_immediately_on_overflow() {
    // 1. PedalDeferredRelease overflow (> 128)
    let mut engine = engine_with_sawtooth_zone_voices(220);
    engine.set_param("legato_enabled", 0.0);
    engine.handle_cc(64, 127);
    for i in 0..200_usize {
        let note = 60 + (i % 48) as u8;
        let channel = (i / 48) as u8;
        engine.note_on_with_channel(note, 100, channel);
    }
    // Render past humanize timing_max (15 ms) so all 200 voices are sounding
    // before note-off; releasing an unheard pending attack deactivates it
    // instead of transitioning its envelope into Release.
    render(&mut engine, 8);
    for i in 0..200_usize {
        let note = 60 + (i % 48) as u8;
        let channel = (i / 48) as u8;
        engine.note_off_on_channel(note, channel);
    }

    let held_before_lift = engine
        .voice_pool
        .voices
        .iter()
        .filter(|voice| voice.active && voice.held)
        .count();
    let releasing_before_lift = engine
        .voice_pool
        .voices
        .iter()
        .filter(|voice| voice.active && voice.amp_env.is_releasing())
        .count();
    assert_eq!(held_before_lift, 128);
    assert_eq!(releasing_before_lift, 72);

    engine.handle_cc(64, 0);
    let tail = render(&mut engine, 100);
    assert_eq!(engine.active_voice_count(), 0);
    assert_eq!(peak(&tail[tail.len() - 128..]), 0.0);

    // 2. pending_staggered_releases overflow (> 128) via rapid pedal cycling
    let mut staggered_engine = engine_with_sawtooth_zone_voices(220);
    staggered_engine.set_param("legato_enabled", 0.0);
    staggered_engine.set_param("humanize", 0.0);

    staggered_engine.handle_cc(64, 127);
    for i in 0..100_usize {
        let note = 60 + (i % 48) as u8;
        let channel = (i / 48) as u8;
        staggered_engine.note_on_with_channel(note, 100, channel);
    }
    render_frames_in_blocks(&mut staggered_engine, 1, 1);
    for i in 0..100_usize {
        let note = 60 + (i % 48) as u8;
        let channel = (i / 48) as u8;
        staggered_engine.note_off_on_channel(note, channel);
    }
    staggered_engine.handle_cc(64, 0);
    assert_eq!(staggered_engine.pending_staggered_count, 99);

    staggered_engine.handle_cc(64, 127);
    for i in 100..200_usize {
        let note = 60 + (i % 48) as u8;
        let channel = (i / 48) as u8;
        staggered_engine.note_on_with_channel(note, 100, channel);
    }
    render_frames_in_blocks(&mut staggered_engine, 1, 1);
    for i in 100..200_usize {
        let note = 60 + (i % 48) as u8;
        let channel = (i / 48) as u8;
        staggered_engine.note_off_on_channel(note, channel);
    }
    staggered_engine.handle_cc(64, 0);
    assert_eq!(staggered_engine.pending_staggered_count, 128);

    let held_after_overflow = staggered_engine
        .voice_pool
        .voices
        .iter()
        .filter(|voice| voice.active && voice.held)
        .count();
    let releasing_after_overflow = staggered_engine
        .voice_pool
        .voices
        .iter()
        .filter(|voice| voice.active && voice.amp_env.is_releasing())
        .count();
    assert_eq!(held_after_overflow, 128);
    assert_eq!(releasing_after_overflow, 72);

    let tail = render(&mut staggered_engine, 100);
    assert_eq!(staggered_engine.pending_staggered_count, 0);
    assert_eq!(staggered_engine.active_voice_count(), 0);
    assert_eq!(peak(&tail[tail.len() - 128..]), 0.0);
}
