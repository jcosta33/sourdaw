use super::support::*;

fn add_tone_sample(engine: &mut LevainEngine, frequency: f32) -> u32 {
    let data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (std::f32::consts::TAU * frequency * frame as f32 / SAMPLE_RATE).sin() * 0.5)
        .collect();
    engine
        .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test tone should fit the bank")
}

/// #8745 — `trigger()` clears the dynamic layer, so a recorded true-legato
/// transition into a layered note must re-attach the incoming note's
/// adjacent layer after the transition setup.
#[test]
fn true_legato_transition_reattaches_the_incoming_dynamic_layer() {
    let mut engine = two_velocity_layer_engine();
    let transition_data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (std::f32::consts::TAU * 2000.0 * frame as f32 / SAMPLE_RATE).sin())
        .collect();
    let transition_sample = engine
        .add_sample(transition_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("transition sample should fit the bank");
    engine.add_legato_transition(LegatoTransition {
        interval: 12,
        transition_type: TransitionType::Portamento,
        dynamic: Dynamic::FF,
        sample_id: transition_sample,
        mic: None,
        crossfade_out_ms: 0.0,
    });
    settled_cc1(&mut engine, 127);
    engine.note_on(60, 58);
    render(&mut engine, 4);
    engine.note_on(72, 58);

    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held && voice.note == 72)
        .expect("the true-transition note was triggered");
    assert_eq!(
        voice.crossfade_playback[0].sample_id, transition_sample,
        "the looked-up transition sample must be the active hand-over stream"
    );
    assert!(
        voice.layer_active,
        "a true-legato note must re-attach its incoming adjacent layer after trigger"
    );
    assert!(voice.layer_secondary[0].active);
    assert_eq!(voice.layer_secondary[0].sample_id, 1);
    assert!(
        (voice.layer_secondary[0].base_speed - 2.0).abs() < 1e-9,
        "the re-attached layer must transpose to note 72: {}",
        voice.layer_secondary[0].base_speed
    );

    // The 0.04 s transition hand-over and the departing voice's 0.2 s
    // release are over before the sustain is measured.
    render(&mut engine, 100);
    let rendered = render(&mut engine, 40);
    let window = &rendered[..4800];
    let incoming_layer = tone_amplitude(window, 880.0);
    let incoming_primary = tone_amplitude(window, 220.0);
    let stale = tone_amplitude(window, 440.0);
    assert!(
        incoming_layer > 0.02,
        "the true-legato note's re-attached 880 Hz layer must sound: {incoming_layer}"
    );
    assert!(
        incoming_layer > 4.0 * incoming_primary && incoming_layer > 4.0 * stale,
        "at CC1 127 the re-attached upper layer must lead the incoming primary \
         and the old tone: 880 Hz {incoming_layer}, 220 Hz {incoming_primary}, \
         440 Hz {stale}"
    );
}

/// #8745 — the normal (non-legato) overlapping note remains a fresh
/// trigger: its adjacent layer follows the primary's elapsed recorded
/// time, which with this fixture's humanize=0 is the zone's own recording
/// start rather than a glided position; the outgoing note stays held.
#[test]
fn non_legato_overlap_still_gets_a_fresh_layer_attack() {
    let mut engine = two_velocity_layer_engine();
    engine.set_param("legato_enabled", 0.0);
    settled_cc1(&mut engine, 64);
    engine.note_on(60, 58);
    render(&mut engine, 4);
    engine.note_on(72, 58);

    assert_eq!(
        engine.active_voice_count(),
        2,
        "a non-legato overlap allocates a fresh incoming voice"
    );
    let fresh = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held && voice.note == 72)
        .expect("the non-legato note was triggered");
    assert!(fresh.layer_active);
    assert_eq!(fresh.zone_id, 0);
    assert_eq!(fresh.layer_secondary[0].sample_id, 1);
    assert!(
        fresh.layer_secondary[0].position < 1e-9,
        "a fresh non-legato note begins its layer at the zone start, got {}",
        fresh.layer_secondary[0].position
    );
    assert!(
        engine
            .voice_pool
            .voices
            .iter()
            .any(|voice| voice.active && voice.held && voice.note == 60),
        "the outgoing non-legato note remains held in its own voice"
    );
}

/// F7 — a true-legato transition triggered the sustain zone and then
/// crossfaded it against itself (`start_crossfade(&zone, ...)` with the
/// same `zone` just triggered), so a recorded transition sample could
/// never sound.
#[test]
fn true_legato_transition_plays_the_looked_up_transition_sample() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);

    let sustain_data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    // 8 kHz — far enough from the 200 Hz sustain tone that the two are
    // unmistakable by zero-crossing rate alone.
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
        interval: 4, // 64 - 60
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF, // cc1_to_dynamic(0.5), the engine's default
        sample_id: transition_sample,
        mic: None,
        crossfade_out_ms: 0.0, // unauthored: the adaptive default applies
    });

    // Hold 60, then slur into 64 well inside the legato engine's 100 ms
    // fast threshold at velocity 100 (>= the Slurred/Portamento split),
    // so `note_on` derives exactly the (interval, dynamic, type) this
    // transition was registered under.
    engine.note_on(60, 100);
    render(&mut engine, 4);
    engine.note_on(64, 100);

    let rendered = render(&mut engine, 1);
    let crossings = zero_crossings(&rendered);
    let self_crossfade_estimate = (2.0 * 200.0 * 128.0 / SAMPLE_RATE).round();
    assert!(
        crossings as f32 > self_crossfade_estimate * 4.0,
        "the true-legato transition sample must sound immediately after the \
         slur; got {crossings} zero crossings in the first block, versus \
         roughly {self_crossfade_estimate} for a 200 Hz sustain zone \
         crossfaded against itself"
    );
}

/// `crossfadeOutMs` is a manifest field this PR validates and documents,
/// so it has to reach the audio. The hand-over from the transition
/// recording into the new sustain zone is the one half of the authored
/// pair this voice pool can actually time; an authored value replaces the
/// speed-derived `crossfade_times` default, and `0.0` leaves that default
/// alone so every bank shipped today behaves exactly as before.
#[test]
fn an_authored_crossfade_out_lengthens_the_transition_hand_over() {
    /// Blocks after the slur at which the 40 ms fast default is long over
    /// (15 blocks) but a 200 ms authored fade is barely a quarter through.
    const SETTLED_BLOCKS: usize = 20;

    fn crossings_after_the_default_would_have_finished(crossfade_out_ms: f32) -> usize {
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
        render(&mut engine, SETTLED_BLOCKS);
        zero_crossings(&render(&mut engine, 4))
    }

    // 0.0 is "unauthored": the fast-legato 40 ms default, finished well
    // before the measurement window, so this reads as the 200 Hz sustain.
    let default_fade = crossings_after_the_default_would_have_finished(0.0);
    // 200 ms: still roughly three quarters weighted onto the 8 kHz
    // transition recording when the window opens.
    let authored_fade = crossings_after_the_default_would_have_finished(200.0);

    assert!(
        authored_fade > default_fade * 4,
        "an authored crossfadeOutMs must lengthen the hand-over out of the \
         transition recording: {authored_fade} zero crossings against \
         {default_fade} for the speed-derived default, measured over the \
         same window {SETTLED_BLOCKS} blocks after the slur"
    );
}

/// Each microphone position plays the recorded transition authored for
/// that position, and hands over to its own sustain. Hard panning isolates
/// the two positions, so a borrowed recording would show up as the other
/// channel's tone.
#[test]
fn a_two_mic_bank_plays_each_channels_own_transition_and_hands_over_to_its_sustain() {
    let wide = KeyRange { lo: 0, hi: 127 };
    let full = VelRange { lo: 0, hi: 127 };
    let mut engine = layered_engine(
        2,
        &[
            (0, 330.0, full, wide, SAMPLE_FRAMES),
            (1, 550.0, full, wide, SAMPLE_FRAMES),
        ],
    );
    engine.set_param("mic_0_pan", -1.0);
    engine.set_param("mic_1_pan", 1.0);
    let mic_0_transition = add_tone_sample(&mut engine, 1_300.0);
    let mic_1_transition = add_tone_sample(&mut engine, 2_100.0);
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: mic_0_transition,
        mic: Some(0),
        crossfade_out_ms: 200.0,
    });
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: mic_1_transition,
        mic: Some(1),
        crossfade_out_ms: 200.0,
    });

    engine.note_on(60, 100);
    render(&mut engine, 4);
    engine.note_on(64, 100);
    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held && voice.note == 64)
        .expect("the slurred note is sounding");
    assert_eq!(voice.crossfade_playback[0].sample_id, mic_0_transition);
    assert_eq!(voice.crossfade_playback[1].sample_id, mic_1_transition);

    let (left, right) = render_stereo(&mut engine, 8);
    assert!(
        tone_amplitude(&left, 1_300.0) > 0.02,
        "mic 0's own transition must sound on its channel"
    );
    assert!(
        tone_amplitude(&right, 2_100.0) > 0.02,
        "mic 1's own transition must sound on its channel"
    );
    assert!(
        tone_amplitude(&left, 2_100.0) < 0.02,
        "mic 0 must not play mic 1's recording"
    );
    assert!(
        tone_amplitude(&right, 1_300.0) < 0.02,
        "mic 1 must not play mic 0's recording"
    );

    render(&mut engine, 200);
    let (left, right) = render_stereo(&mut engine, 40);
    let mic_0_sustain = 330.0_f32 * 2.0_f32.powf(4.0 / 12.0);
    let mic_1_sustain = 550.0_f32 * 2.0_f32.powf(4.0 / 12.0);
    assert!(
        tone_amplitude(&left, mic_0_sustain) > 0.02,
        "mic 0 must hand over to its own sustain"
    );
    assert!(
        tone_amplitude(&right, mic_1_sustain) > 0.02,
        "mic 1 must hand over to its own sustain"
    );
    assert!(tone_amplitude(&left, mic_1_sustain) < 0.005);
    assert!(tone_amplitude(&right, mic_0_sustain) < 0.005);
}

/// A third sounding position that authors no transition keeps its sustain
/// from the first sample of the slur; it neither goes silent during the
/// other positions' hand-over nor borrows a neighbouring recording.
#[test]
fn a_third_sounding_mic_without_a_transition_keeps_its_sustain() {
    let wide = KeyRange { lo: 0, hi: 127 };
    let full = VelRange { lo: 0, hi: 127 };
    let mut engine = layered_engine(
        3,
        &[
            (0, 330.0, full, wide, SAMPLE_FRAMES),
            (1, 550.0, full, wide, SAMPLE_FRAMES),
            (2, 770.0, full, wide, SAMPLE_FRAMES),
        ],
    );
    engine.set_param("mic_0_pan", -1.0);
    engine.set_param("mic_1_pan", 1.0);
    let mic_0_transition = add_tone_sample(&mut engine, 1_300.0);
    let mic_1_transition = add_tone_sample(&mut engine, 2_100.0);
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: mic_0_transition,
        mic: Some(0),
        crossfade_out_ms: 80.0,
    });
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: mic_1_transition,
        mic: Some(1),
        crossfade_out_ms: 80.0,
    });

    engine.note_on(60, 100);
    render(&mut engine, 4);
    engine.note_on(64, 100);
    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held && voice.note == 64)
        .expect("the slurred note is sounding");
    assert_eq!(voice.crossfade_playback[0].sample_id, mic_0_transition);
    assert_eq!(voice.crossfade_playback[1].sample_id, mic_1_transition);
    assert!(
        !voice.crossfade_playback[2].active,
        "the third position has no transition recording to play"
    );
    assert!(
        voice.playback[2].active,
        "the third position still sounds its sustain"
    );

    let (left, right) = render_stereo(&mut engine, 16);
    let mic_2_sustain = 770.0_f32 * 2.0_f32.powf(4.0 / 12.0);
    assert!(
        tone_amplitude(&left, mic_2_sustain) > 0.02,
        "the third position's sustain must sound on the left during the hand-over"
    );
    assert!(
        tone_amplitude(&right, mic_2_sustain) > 0.02,
        "the third position's sustain must sound on the right during the hand-over"
    );
}

/// A shared (untagged) recording serves a position that authors none of
/// its own, while a position with its own recording keeps it.
#[test]
fn a_shared_recording_serves_only_the_channels_without_their_own() {
    let wide = KeyRange { lo: 0, hi: 127 };
    let full = VelRange { lo: 0, hi: 127 };
    let mut engine = layered_engine(
        2,
        &[
            (0, 330.0, full, wide, SAMPLE_FRAMES),
            (1, 550.0, full, wide, SAMPLE_FRAMES),
        ],
    );
    engine.set_param("mic_0_pan", -1.0);
    engine.set_param("mic_1_pan", 1.0);
    let own = add_tone_sample(&mut engine, 2_100.0);
    let shared = add_tone_sample(&mut engine, 1_300.0);
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: own,
        mic: Some(0),
        crossfade_out_ms: 80.0,
    });
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: shared,
        mic: None,
        crossfade_out_ms: 80.0,
    });

    engine.note_on(60, 100);
    render(&mut engine, 4);
    engine.note_on(64, 100);
    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held && voice.note == 64)
        .expect("the slurred note is sounding");
    assert_eq!(
        voice.crossfade_playback[0].sample_id, own,
        "mic 0 keeps its own recording over the shared one"
    );
    assert_eq!(
        voice.crossfade_playback[1].sample_id, shared,
        "mic 1 falls back to the shared recording"
    );
}

/// Two positions can author different hand-over times. Each fades out of
/// its own recording on its own schedule, so a shorter hand-over reaches
/// sustain while a longer one is still sounding its recording.
#[test]
fn per_position_authored_handovers_ramp_independently() {
    let wide = KeyRange { lo: 0, hi: 127 };
    let full = VelRange { lo: 0, hi: 127 };
    let mut engine = layered_engine(
        2,
        &[
            (0, 330.0, full, wide, SAMPLE_FRAMES),
            (1, 550.0, full, wide, SAMPLE_FRAMES),
        ],
    );
    engine.set_param("mic_0_pan", -1.0);
    engine.set_param("mic_1_pan", 1.0);
    let mic_0_transition = add_tone_sample(&mut engine, 1_300.0);
    let mic_1_transition = add_tone_sample(&mut engine, 2_100.0);
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: mic_0_transition,
        mic: Some(0),
        crossfade_out_ms: 20.0,
    });
    engine.add_legato_transition(LegatoTransition {
        interval: 4,
        transition_type: TransitionType::Slurred,
        dynamic: Dynamic::MF,
        sample_id: mic_1_transition,
        mic: Some(1),
        crossfade_out_ms: 90.0,
    });

    engine.note_on(60, 100);
    render(&mut engine, 4);
    engine.note_on(64, 100);
    // ~53 ms after the slur: mic 0's 20 ms hand-over is over, mic 1's
    // 90 ms hand-over is about three-fifths done.
    render(&mut engine, 20);
    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held && voice.note == 64)
        .expect("the slurred note is sounding");
    assert!(
        !voice.crossfade_playback[0].active,
        "mic 0's shorter hand-over must have finished"
    );
    assert!(
        voice.crossfade_playback[1].active,
        "mic 1's longer hand-over must still be running"
    );
    let (left, right) = render_stereo(&mut engine, 8);
    let mic_0_sustain = 330.0_f32 * 2.0_f32.powf(4.0 / 12.0);
    assert!(
        tone_amplitude(&left, 1_300.0) < 0.05,
        "mic 0's shorter hand-over must have left its recording"
    );
    assert!(
        tone_amplitude(&left, mic_0_sustain) > 0.02,
        "mic 0 must have reached its sustain"
    );
    assert!(
        tone_amplitude(&right, 2_100.0) > 0.02,
        "mic 1's longer hand-over must still be sounding its recording"
    );
}
