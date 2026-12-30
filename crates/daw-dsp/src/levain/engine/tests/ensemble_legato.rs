use super::support::*;

fn ensemble_legato_engine(recorded_transition: bool, loop_mode: LoopMode) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    let data = (0..SAMPLE_FRAMES)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    let sample_id = engine
        .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
    zone.sample.loop_mode = loop_mode;
    engine.add_zone(zone);
    engine.build_zone_map(1, 1).expect("zone map should build");
    if recorded_transition {
        engine.add_legato_transition(LegatoTransition {
            interval: 2,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id,
            mic: None,
            crossfade_out_ms: 20.0,
        });
    }
    engine.set_param("humanize", 0.0);
    engine.set_param("ensemble_timing", 1.0);
    engine
}

#[test]
fn a_delayed_same_pitch_attack_replaces_its_predecessor_on_the_new_member_channel() {
    for at_last_silent_frame in [false, true] {
        let mut engine = ensemble_legato_engine(false, LoopMode::Forward);
        engine.set_param("attack_spread", 3.23);
        engine.note_on_with_channel(67, 100, 2);
        if at_last_silent_frame {
            assert!(render(&mut engine, 1).iter().all(|sample| *sample == 0.0));
        }
        engine.note_on_with_channel(67, 100, 3);
        assert_eq!(engine.active_voice_count(), 1);
        assert_eq!(active_voices_at(&engine, 67), vec![(3, true, 0.0)]);
        engine.note_expression(67, 2, -12.0, 0.0, 0.0);
        engine.note_expression(67, 3, 12.0, 0.0, 0.0);
        assert_eq!(active_voices_at(&engine, 67), vec![(3, true, 12.0)]);
        engine.note_off_on_channel(67, 2);
        assert_eq!(active_voices_at(&engine, 67), vec![(3, true, 12.0)]);
        engine.note_off_on_channel(67, 3);
        assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
        assert_eq!(engine.active_voice_count(), 0);
    }
}

#[test]
fn queued_legato_replacements_keep_one_voice_and_member_channel_ownership() {
    for recorded_transition in [false, true] {
        let mut reference = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
        reference.note_on_with_channel(64, 100, 4);
        let expected = render(&mut reference, 8);

        let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
        engine.note_on_with_channel(60, 100, 2);
        engine.note_on_with_channel(62, 100, 3);
        engine.note_on_with_channel(64, 100, 4);
        // Each queued replacement rebinds its held slot to the active
        // voice, so the third note replaces the second on that same voice.
        assert_eq!(engine.active_voice_count(), 1);
        assert_eq!(active_voices_at(&engine, 60), vec![]);
        assert_eq!(active_voices_at(&engine, 62), vec![]);
        assert_eq!(active_voices_at(&engine, 64), vec![(4, true, 0.0)]);
        engine.note_off_on_channel(60, 2);
        assert_eq!(engine.active_voice_count(), 1);
        engine.note_off_on_channel(62, 3);
        assert_eq!(engine.active_voice_count(), 1);
        assert_eq!(render(&mut engine, 8), expected);
        engine.note_expression(64, 2, -12.0, 0.0, 0.0);
        engine.note_expression(64, 3, -6.0, 0.0, 0.0);
        assert_eq!(active_voices_at(&engine, 64), vec![(4, true, 0.0)]);
        engine.note_expression(64, 4, 12.0, 0.0, 0.0);
        assert_eq!(active_voices_at(&engine, 64), vec![(4, true, 12.0)]);
    }
}

#[test]
fn cancelling_a_queued_bowed_replacement_leaves_no_unheard_predecessor_or_burst() {
    for recorded_transition in [false, true] {
        let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
        engine.set_instrument("violin-1");
        engine.note_on_with_channel(60, 100, 2);
        engine.note_on_with_channel(62, 100, 3);
        assert_eq!(engine.active_voice_count(), 1);
        engine.note_off_on_channel(60, 2);
        engine.note_off_on_channel(62, 3);
        assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
        assert_eq!(engine.active_voice_count(), 0);
    }
}

#[test]
fn an_unheard_replaced_bowed_note_does_not_leave_a_deferred_release() {
    for recorded_transition in [false, true] {
        let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
        engine.set_instrument("violin-1");
        engine.note_on_with_channel(60, 100, 2);
        engine.note_on_with_channel(62, 100, 3);
        engine.handle_cc(64, 127);
        engine.note_off_on_channel(60, 2);
        assert!(!engine.pedal_deferred.has_deferred());
        engine.note_off_on_channel(62, 3);
        assert!(engine.pedal_deferred.has_deferred());
        engine.handle_cc(64, 0);
        assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
        assert_eq!(engine.active_voice_count(), 0);
    }
}

fn sounding_bowed_legato_engine(recorded_transition: bool) -> LevainEngine {
    let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
    engine.set_instrument("violin-1");
    engine.set_param("ensemble_timing", 0.0);
    engine.note_on_with_channel(60, 100, 2);
    render(&mut engine, 8);
    engine.note_on_with_channel(62, 100, 3);
    render(&mut engine, 8);
    engine
}

#[test]
fn a_heard_bowed_legato_destination_keeps_its_realism_release() {
    for recorded_transition in [false, true] {
        let mut actual = sounding_bowed_legato_engine(recorded_transition);
        let mut without_burst = sounding_bowed_legato_engine(recorded_transition);
        actual.note_off_on_channel(62, 3);
        without_burst.voice_pool.release_note(62);
        let expected = render(&mut without_burst, 8);
        let released = render(&mut actual, 8);
        assert!(released
            .iter()
            .zip(&expected)
            .any(|(sample, reference)| (sample - reference).abs() > 1e-6));
    }
}

#[test]
fn a_repeated_bowed_note_off_does_not_restart_the_existing_legato_release_tail() {
    for recorded_transition in [false, true] {
        let mut once = sounding_bowed_legato_engine(recorded_transition);
        let mut twice = sounding_bowed_legato_engine(recorded_transition);
        once.note_off_on_channel(62, 3);
        twice.note_off_on_channel(62, 3);
        assert_eq!(render(&mut twice, 1), render(&mut once, 1));
        twice.note_off_on_channel(62, 3);
        let expected = render(&mut once, 8);
        assert!(expected.iter().any(|sample| sample.abs() > 1e-6));
        assert_eq!(render(&mut twice, 8), expected);
    }
}

#[test]
fn a_heard_fallback_note_keeps_its_bowed_realism_release() {
    fn prepared() -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.clear_zones();
        engine.set_instrument("violin-1");
        engine.note_on(60, 100);
        assert!(render(&mut engine, 8)
            .iter()
            .any(|sample| sample.abs() > 1e-6));
        assert!(engine.fallback.has_started_note(60));
        assert!(!engine.fallback.has_started_note(62));
        engine
    }

    let mut actual = prepared();
    let mut without_burst = prepared();
    actual.note_off(60);
    without_burst.fallback.note_off(60);
    let expected = render(&mut without_burst, 8);
    assert!(!actual.fallback.has_started_note(60));
    assert!(render(&mut actual, 8)
        .iter()
        .zip(&expected)
        .any(|(sample, reference)| (sample - reference).abs() > 1e-6));
}

#[test]
fn seeded_humanized_queued_notes_keep_one_continuous_legato_voice() {
    let mut engine = engine_with_sawtooth_zone_voices(64);
    engine.set_instrument("violin-1");
    for index in 0..64 {
        engine.note_on((21 + index * 87 / 64) as u8, 100);
    }
    assert_eq!(engine.active_voice_count(), 1);
    render(&mut engine, 128);
    assert_eq!(engine.active_voice_count(), 1);
}

#[test]
fn a_spent_legato_source_starts_a_complete_fresh_attack_on_both_transition_routes() {
    for recorded_transition in [false, true] {
        let mut fresh = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
        fresh.note_on(62, 100);
        let expected = render(&mut fresh, 8);

        let mut spent = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
        spent.note_on(60, 100);
        let predecessor = render(&mut spent, 42);
        assert!(predecessor[41 * 128..].iter().all(|sample| *sample == 0.0));
        assert_eq!(spent.active_voice_count(), 0);
        spent.note_on(62, 100);
        let actual = render(&mut spent, 8);

        assert!(onset_frame(&expected).is_some_and(|frame| frame > 0));
        assert_eq!(
            actual, expected,
            "a spent held source must give the same fresh attack as an isolated note; \
             recorded transition: {recorded_transition}"
        );
    }
}

#[test]
fn an_unheard_legato_source_cannot_skip_the_next_notes_fresh_attack() {
    for recorded_transition in [false, true] {
        let mut fresh = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
        fresh.set_param("attack_spread", 3.23);
        fresh.note_on(69, 100);
        let expected = render(&mut fresh, 8);

        let mut pending = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
        pending.set_param("attack_spread", 3.23);
        assert_eq!(
            pending.ensemble_timing.onset_delay_samples(67, SAMPLE_RATE),
            128
        );
        pending.note_on(67, 100);
        assert!(render(&mut pending, 1).iter().all(|sample| *sample == 0.0));
        pending.note_on(69, 100);
        pending.note_off(67);

        assert!(onset_frame(&expected).is_some_and(|frame| frame > 0));
        assert_eq!(
            render(&mut pending, 8),
            expected,
            "a source at its last silent frame has no sounding line to continue; \
             recorded transition: {recorded_transition}"
        );
    }
}

#[test]
fn an_unheard_replacement_still_owns_the_next_synthetic_glide() {
    let mut engine = ensemble_legato_engine(false, LoopMode::Forward);
    engine.set_param("attack_spread", 3.23);
    assert_eq!(
        engine.ensemble_timing.onset_delay_samples(67, SAMPLE_RATE),
        128
    );
    engine.note_on(67, 100);
    assert!(render(&mut engine, 1).iter().all(|sample| *sample == 0.0));
    engine.note_on(69, 100);
    assert_eq!(engine.active_voice_count(), 1);
    assert!(render(&mut engine, 8)
        .iter()
        .any(|sample| sample.abs() > 1e-6));

    engine.note_on(71, 100);

    assert_eq!(
        engine.active_voice_count(),
        1,
        "the third note must follow the replacement voice that actually sounded"
    );
    assert!(render(&mut engine, 8)
        .iter()
        .any(|sample| sample.abs() > 1e-6));
}

#[test]
fn a_fresh_legato_fallback_starts_bowed_realism_on_its_audible_frame() {
    fn prepared(recorded_transition: bool, ensemble_timing: bool) -> LevainEngine {
        let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
        engine.note_on(60, 100);
        render(&mut engine, 42);
        assert_eq!(engine.active_voice_count(), 0);
        // The spent predecessor was neutral, so no earlier bow burst
        // or resonant tail can obscure the new attack's onset.
        engine.set_instrument("violin-1");
        engine.set_param("ensemble_timing", if ensemble_timing { 1.0 } else { 0.0 });
        engine
    }

    for recorded_transition in [false, true] {
        let mut off = prepared(recorded_transition, false);
        off.note_on(62, 100);
        let undelayed = render(&mut off, 8);
        let mut on = prepared(recorded_transition, true);
        let delay = on.ensemble_timing.onset_delay_samples(62, SAMPLE_RATE) as usize;
        on.note_on(62, 100);
        let delayed = render(&mut on, 8);

        assert!(delayed[..delay].iter().all(|sample| *sample == 0.0));
        assert!(undelayed.iter().any(|sample| sample.abs() > 1e-6));
        assert_eq!(
            &delayed[delay..],
            &undelayed[..undelayed.len() - delay],
            "the bow burst must move with the sample attack; \
             recorded transition: {recorded_transition}"
        );
    }
}

#[test]
fn a_sounding_legato_source_keeps_both_transition_routes_continuous() {
    fn prepared(recorded_transition: bool) -> LevainEngine {
        let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
        engine.set_param("ensemble_timing", 0.0);
        engine.note_on(60, 100);
        assert!(render(&mut engine, 8)
            .iter()
            .any(|sample| sample.abs() > 1e-6));
        engine
    }

    for recorded_transition in [false, true] {
        let mut off = prepared(recorded_transition);
        off.note_on(62, 100);
        let expected = render(&mut off, 8);
        let mut on = prepared(recorded_transition);
        on.set_param("ensemble_timing", 1.0);
        on.note_on(62, 100);
        let incoming = on
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.note == 62)
            .expect("the slur must have an incoming voice");
        assert!(incoming.crossfading);
        assert!(!incoming.attack_is_pending());
        let actual = render(&mut on, 8);

        assert!(expected[..128].iter().any(|sample| sample.abs() > 1e-6));
        assert_eq!(
            actual, expected,
            "ensemble timing must leave a sounding slur continuous; \
             recorded transition: {recorded_transition}"
        );
    }
}

#[test]
fn ensemble_timing_delays_each_attack_by_its_pitch_offset_sample_for_sample() {
    let spread_ms = ensemble_engine(true).ensemble_timing.attack_spread_ms;
    let spread_frames = (spread_ms / 1000.0 * SAMPLE_RATE) as usize;
    let notes = [48_u8, 55, 60, 64, 67, 72];
    let mut delays = Vec::with_capacity(notes.len());
    for note in notes {
        let off = render_lone_note(note, false);
        let on = render_lone_note(note, true);
        assert_eq!(
            onset_frame(&off),
            Some(0),
            "with ensemble timing off note {note} must start on its own frame"
        );
        let delay = onset_frame(&on).expect("a delayed note must still sound");
        assert!(
            delay < spread_frames,
            "note {note} waited {delay} frames, past the {spread_ms} ms spread"
        );
        assert_eq!(
            delay as u32,
            ensemble_engine(true)
                .ensemble_timing
                .onset_delay_samples(note, SAMPLE_RATE),
            "note {note} must start exactly on its declared onset offset"
        );
        assert_eq!(
            &on[delay..],
            &off[..off.len() - delay],
            "the delayed attack of note {note} must be the undelayed one moved, not a different sound"
        );
        delays.push(delay);
    }
    let mut distinct = delays.clone();
    distinct.sort_unstable();
    distinct.dedup();
    assert!(
        distinct.len() > notes.len() / 2,
        "notes struck together must land at different moments, got {delays:?}"
    );
}

#[test]
fn bowed_and_wind_realism_start_with_the_fresh_ensemble_attack() {
    for instrument in ["violin-1", "flute"] {
        let mut off = ensemble_engine(false);
        off.set_instrument(instrument);
        off.set_param("legato_enabled", 0.0);
        off.note_on(64, 100);
        let undelayed = render(&mut off, 12);
        let mut on = ensemble_engine(true);
        on.set_instrument(instrument);
        on.set_param("legato_enabled", 0.0);
        let delay = on.ensemble_timing.onset_delay_samples(64, SAMPLE_RATE) as usize;
        on.note_on(64, 100);
        let delayed = render(&mut on, 12);
        assert!(delayed[..delay].iter().all(|sample| *sample == 0.0));
        assert_eq!(&delayed[delay..], &undelayed[..undelayed.len() - delay]);
    }
}
