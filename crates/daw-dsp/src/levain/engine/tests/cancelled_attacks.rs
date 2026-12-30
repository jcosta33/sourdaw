use super::support::*;

#[test]
fn a_cancelled_fresh_bowed_attack_never_emits_ghost_pcm() {
    for stop_all in [false, true] {
        let mut engine = ensemble_engine(true);
        engine.set_instrument("violin-1");
        engine.note_on_with_channel(67, 100, 3);
        assert!(render(&mut engine, 1).iter().all(|sample| *sample == 0.0));
        if stop_all {
            engine.all_notes_off();
        } else {
            engine.note_off_on_channel(67, 3);
        }
        assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
        assert_eq!(engine.active_voice_count(), 0);
    }
}

#[test]
fn a_bowed_attack_cancelled_after_its_last_silent_frame_never_starts() {
    for stop_all in [false, true] {
        let mut engine = ensemble_engine(true);
        engine.set_instrument("violin-1");
        engine.set_param("legato_enabled", 0.0);
        engine.set_param("attack_spread", 3.23);
        assert_eq!(
            engine.ensemble_timing.onset_delay_samples(67, SAMPLE_RATE),
            128
        );
        engine.note_on_with_channel(67, 100, 3);
        assert!(render(&mut engine, 1).iter().all(|sample| *sample == 0.0));
        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active)
            .unwrap();
        assert!(voice.attack_is_pending());
        assert_eq!(voice.amp_env.current_level(), 0.0);
        if stop_all {
            engine.all_notes_off();
        } else {
            engine.note_off_on_channel(67, 3);
        }
        assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
        assert_eq!(engine.active_voice_count(), 0);
    }
}

#[test]
fn cancelling_a_pending_attack_preserves_an_independent_sounding_release_tail() {
    fn prepared() -> LevainEngine {
        let mut engine = ensemble_engine(true);
        engine.set_instrument("violin-1");
        engine.set_param("legato_enabled", 0.0);
        engine.note_on(60, 100);
        render(&mut engine, 8);
        engine.note_off(60);
        engine
    }
    let mut reference = prepared();
    let mut pending = prepared();
    pending.note_on_with_channel(67, 100, 3);
    assert_eq!(render(&mut pending, 1), render(&mut reference, 1));
    pending.note_off_on_channel(67, 3);
    let actual = render(&mut pending, 8);
    let expected = render(&mut reference, 8);
    assert!(expected.iter().any(|sample| sample.abs() > 1e-6));
    assert_eq!(actual, expected);
}

#[test]
fn cancelling_a_pending_same_pitch_attack_preserves_the_released_voice_tail() {
    fn prepared(tail_channel: u8) -> LevainEngine {
        let mut engine = ensemble_engine(true);
        engine.set_instrument("violin-1");
        engine.set_param("legato_enabled", 0.0);
        engine.set_param("attack_spread", 3.23);
        assert_eq!(
            engine.ensemble_timing.onset_delay_samples(67, SAMPLE_RATE),
            128
        );
        engine.note_on_with_channel(67, 100, tail_channel);
        assert!(render(&mut engine, 8)
            .iter()
            .any(|sample| sample.abs() > 1e-6));
        engine.note_off_on_channel(67, tail_channel);
        render(&mut engine, 1);
        engine
    }

    for tail_channel in [2, 3] {
        for off_channel in [None, Some(3)] {
            let mut reference = prepared(tail_channel);
            let mut pending = prepared(tail_channel);
            pending.note_on_with_channel(67, 100, 3);
            assert_eq!(render(&mut pending, 1), render(&mut reference, 1));
            assert!(pending.voice_pool.voices.iter().any(|voice| {
                voice.active && voice.held && voice.note == 67 && voice.attack_is_pending()
            }));
            assert!(pending.voice_pool.voices.iter().any(|voice| {
                voice.active && !voice.held && voice.note == 67 && !voice.attack_is_pending()
            }));
            match off_channel {
                Some(channel) => pending.note_off_on_channel(67, channel),
                None => pending.note_off(67),
            }
            let actual = render(&mut pending, 8);
            let expected = render(&mut reference, 8);
            assert!(expected.iter().any(|sample| sample.abs() > 1e-6));
            assert_eq!(
                actual, expected,
                "tail channel {tail_channel}, note-off channel {off_channel:?}: \
                 an unheard attack must not restart the prior note's bow release"
            );
            assert_eq!(pending.active_voice_count(), reference.active_voice_count());
        }
    }
}

#[test]
fn a_pending_same_pitch_attack_does_not_suppress_a_held_voices_bowed_release() {
    fn prepared() -> LevainEngine {
        let mut engine = ensemble_engine(true);
        engine.set_instrument("violin-1");
        engine.set_param("legato_enabled", 0.0);
        engine.set_param("attack_spread", 3.23);
        engine.note_on_with_channel(67, 100, 3);
        render(&mut engine, 8);
        engine
    }

    let mut reference = prepared();
    let mut pending = prepared();
    pending.note_on_with_channel(67, 100, 3);
    assert_eq!(render(&mut pending, 1), render(&mut reference, 1));
    assert!(pending.voice_pool.voices.iter().any(|voice| {
        voice.active && voice.held && voice.note == 67 && !voice.attack_is_pending()
    }));
    assert!(pending.voice_pool.voices.iter().any(|voice| {
        voice.active && voice.held && voice.note == 67 && voice.attack_is_pending()
    }));

    pending.note_off_on_channel(67, 3);
    reference.note_off_on_channel(67, 3);

    let actual = render(&mut pending, 8);
    let expected = render(&mut reference, 8);
    assert!(expected.iter().any(|sample| sample.abs() > 1e-6));
    assert_eq!(
        actual, expected,
        "a sounded held note still needs its release when another attack is pending"
    );
    assert_eq!(pending.active_voice_count(), reference.active_voice_count());
}

#[test]
fn an_ensemble_onset_does_not_depend_on_what_the_engine_played_before() {
    // A fresh engine is what an offline render starts from; a live engine
    // has a history of notes behind it. Both must place the attack alike.
    let fresh = render_lone_note(64, true);

    let mut seasoned = ensemble_engine(true);
    for note in [60_u8, 62, 67, 64, 71] {
        seasoned.note_on(note, 90);
        render(&mut seasoned, 3);
        seasoned.note_off(note);
    }
    render(&mut seasoned, 200);
    assert_eq!(
        seasoned.active_voice_count(),
        0,
        "every earlier note must have died away before the comparison note"
    );
    seasoned.note_on(64, 100);
    let replayed = render(&mut seasoned, 12);

    assert!(onset_frame(&fresh).is_some_and(|frame| frame > 0));
    assert_eq!(onset_frame(&replayed), onset_frame(&fresh));
    assert_eq!(
        replayed, fresh,
        "a note must render identically whatever the engine played before it"
    );
}
