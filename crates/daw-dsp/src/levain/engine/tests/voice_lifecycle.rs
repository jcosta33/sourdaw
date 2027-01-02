use super::support::*;

/// Saturated pool drives a genuine steal and selects the releasing quiet note
/// rather than any of the loud held sounding notes.
#[test]
fn a_note_on_must_not_steal_a_sounding_voice_while_run_dry_ones_hold_the_pool() {
    const POOL: usize = 4;
    const RING_FRAMES: u32 = 48_000; // 1.0 s at 48 kHz

    let mut engine = engine_with_percussion_one_shot("marimba", POOL, RING_FRAMES);
    engine.set_param("legato_enabled", 0.0);

    // Fill pool with 3 loud sustaining notes held indefinitely
    engine.note_on(60, 100);
    engine.note_on(62, 100);
    engine.note_on(64, 100);
    render(&mut engine, 10);

    // Trigger 4th note at lower velocity and release it so it decays in release
    engine.note_on(65, 30);
    render(&mut engine, 5);
    engine.note_off(65);
    render(&mut engine, 20);

    // All 4 voices are active: pool is saturated
    assert_eq!(
        engine.voice_pool.active_count(),
        POOL,
        "all pool slots must be active to force a steal"
    );

    // Stolen voice index from allocate() must be voice 3 (note 65, releasing and quietest)
    let victim_idx = engine.voice_pool.allocate();
    assert_eq!(
        victim_idx, 3,
        "stealing candidate must be voice 3 (the releasing quiet note), not voices 0..2 (loud held notes)"
    );

    // Trigger 5th note on saturated pool: should steal voice 3
    engine.note_on(67, 100);

    assert_eq!(
        engine.voice_pool.voices[0].note, 60,
        "voice 0 must still hold note 60"
    );
    assert_eq!(
        engine.voice_pool.voices[1].note, 62,
        "voice 1 must still hold note 62"
    );
    assert_eq!(
        engine.voice_pool.voices[2].note, 64,
        "voice 2 must still hold note 64"
    );
    assert_eq!(
        engine.voice_pool.voices[3].note, 67,
        "voice 3 was stolen and must now hold note 67"
    );
}

#[test]
fn stop_cancels_staggered_pedal_release_before_retrigger() {
    let mut engine = engine_with_sawtooth_zone();
    engine.set_param("legato_enabled", 0.0);
    engine.handle_cc(64, 127);
    engine.note_on(60, 100);
    engine.note_on(62, 100);
    engine.note_off(60);
    engine.note_off(62);
    engine.handle_cc(64, 0);
    assert_eq!(engine.pending_staggered_count, 1);
    assert_eq!(engine.pending_staggered_releases[0].release.note, 62);
    let stagger_frames = engine.pending_staggered_releases[0].remaining_samples as usize;
    assert!(stagger_frames > 0);

    engine.all_notes_off();
    engine.note_on(62, 100);
    let fresh = engine
        .voice_pool
        .voices
        .iter()
        .position(|voice| voice.active && voice.note == 62 && !voice.amp_env.is_releasing())
        .expect("fresh note must be held");
    render(&mut engine, stagger_frames.div_ceil(128) + 1);
    let voice = &engine.voice_pool.voices[fresh];
    assert!(
        voice.active && !voice.amp_env.is_releasing(),
        "a release queued before Stop must not release the retriggered note"
    );
}

#[test]
fn stop_retrigger_keeps_two_layer_note_audible_through_cc1_changes() {
    let mut engine = two_velocity_layer_engine();
    engine.set_param("legato_enabled", 0.0);
    engine.handle_cc(64, 127);
    engine.note_on(58, 58);
    engine.note_on(60, 58);
    engine.note_off(58);
    engine.note_off(60);
    engine.handle_cc(64, 0);
    assert_eq!(engine.pending_staggered_count, 1);
    assert_eq!(engine.pending_staggered_releases[0].release.note, 60);
    let stagger = engine.pending_staggered_releases[0].remaining_samples as usize;
    assert!(stagger > 0);

    engine.all_notes_off();
    engine.note_on(60, 58);
    let fresh = engine
        .voice_pool
        .voices
        .iter()
        .position(|voice| voice.active && voice.note == 60 && !voice.amp_env.is_releasing())
        .expect("retrigger must create a held voice");
    assert!(engine.voice_pool.voices[fresh].playback[0].active);
    assert!(engine.voice_pool.voices[fresh].layer_secondary[0].active);
    render(&mut engine, stagger.div_ceil(128) + 100);
    assert!(engine
        .voice_pool
        .voices
        .iter()
        .enumerate()
        .all(|(index, voice)| index == fresh || !voice.active));

    for cc1 in [0, 28, 52, 72, 94, 82, 38, 20, 127] {
        engine.handle_cc(1, cc1);
        let output = render(&mut engine, 24);
        for samples in output.as_chunks::<480>().0 {
            assert!(rms(samples) > 1e-3, "held note fell silent at CC1 {cc1}");
        }
        let voice = &engine.voice_pool.voices[fresh];
        assert!(voice.active && !voice.amp_env.is_releasing());
    }
    settled_cc1(&mut engine, 0);
    let low = render(&mut engine, 50);
    settled_cc1(&mut engine, 127);
    let high = render(&mut engine, 50);
    let low_tone = tone_amplitude(&low[1600..], 110.0);
    let low_opposite = tone_amplitude(&low[1600..], 440.0);
    let high_tone = tone_amplitude(&high[1600..], 440.0);
    let high_opposite = tone_amplitude(&high[1600..], 110.0);
    assert!(low_tone > 0.02 && low_tone > low_opposite);
    assert!(high_tone > 0.02 && high_tone > high_opposite);

    engine.handle_cc(64, 127);
    engine.note_off(60);
    assert!(engine.voice_pool.voices[fresh].active);
    assert!(!engine.voice_pool.voices[fresh].amp_env.is_releasing());
    engine.handle_cc(64, 0);
    render(&mut engine, 100);
    assert!(!engine.voice_pool.voices[fresh].active);
    assert_eq!(engine.active_voice_count(), 0);
}

#[test]
fn all_notes_off_clears_release_tracker_and_pedal_deferred() {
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

    // ── 1. Release tracker is cleared on all_notes_off ────────────────
    engine.note_on(60, 100);
    render(&mut engine, 400);
    assert!(
        engine.active_voice_count() > 0,
        "voice should be sounding before all_notes_off"
    );

    // Transport stop.
    engine.all_notes_off();

    // Render remaining release decay so voice pool returns to idle.
    render(&mut engine, 200);
    assert_eq!(
        engine.active_voice_count(),
        0,
        "all sounding voices should have decayed to silence"
    );

    // A trailing note_off arriving after all_notes_off for the pre-reset note
    // must NOT fire a release trigger. If release_tracker.clear_all() was omitted,
    // note_start_times[60] would still be non-zero and trigger a release voice.
    engine.note_off(60);
    assert_eq!(
        engine.active_voice_count(),
        0,
        "all_notes_off must clear release_tracker so subsequent note_off cannot \
         fire release triggers from pre-reset note timestamps"
    );

    // ── 2. Pedal deferred queue is cleared on all_notes_off ───────────
    // Hold sustain pedal down, trigger and release notes so they are deferred.
    engine.handle_cc(64, 127);
    engine.note_on(60, 100);
    engine.note_off(60); // deferred
    engine.note_on(62, 100);
    engine.note_off(62); // deferred
    render(&mut engine, 1);

    // Transport stop while pedal is held.
    engine.all_notes_off();
    render(&mut engine, 200);
    assert_eq!(engine.active_voice_count(), 0);

    // Start a fresh note 60 while pedal is still down.
    engine.note_on(60, 100);
    render(&mut engine, 1);

    let is_releasing = |engine: &LevainEngine, note: u8| {
        engine
            .voice_pool
            .voices
            .iter()
            .any(|v| v.active && v.note == note && v.amp_env.is_releasing())
    };
    assert!(
        !is_releasing(&engine, 60),
        "newly triggered note 60 must be active and not releasing"
    );

    // Now release the sustain pedal.
    engine.handle_cc(64, 0);

    // If pedal_deferred.clear() was omitted from all_notes_off, the stale
    // deferred release for note 60 would now execute and prematurely release note 60.
    assert!(
        !is_releasing(&engine, 60),
        "lifting pedal after all_notes_off must not fire stale deferred note-offs \
         and release newly held notes"
    );

    // If pedal_deferred.clear() was omitted, note 62 would also be queued into
    // pending_staggered_releases.
    assert_eq!(
        engine.pending_staggered_count, 0,
        "all_notes_off must clear pedal_deferred so no staggered releases are queued on pedal lift"
    );

    // Render past any stagger window and verify note 60 is still held, not released.
    render(&mut engine, 30);
    assert!(
        !is_releasing(&engine, 60),
        "new note 60 must remain held and sounding across blocks"
    );
}
