use super::support::*;

/// #8745 — a synthetic legato glide reuses the sounding voice for the
/// incoming note. Its CC1-adjacent layer must be re-derived for that same
/// note and begun at the glide's elapsed recording time: keeping the
/// outgoing note's layer leaves its old pitch sounding, and restarting the
/// incoming layer from frame zero adds a raw attack.
#[test]
fn synthetic_glide_retargets_the_cc1_dynamic_layer_to_the_incoming_note() {
    let mut engine = two_velocity_layer_engine();
    settled_cc1(&mut engine, 64);
    engine.note_on(60, 58);
    render(&mut engine, 4);
    assert_eq!(engine.active_voice_count(), 1);
    let before = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held && voice.note == 60)
        .expect("the held note sounds");
    let envelope_before = before.amp_env.current_level();
    let age_before = before.age;

    // 72 is four blocks after 60, inside the fast legato window, and is an
    // octave above it: both authored layers transpose by exactly two.
    engine.note_on(72, 58);

    assert_eq!(
        engine.active_voice_count(),
        1,
        "the glide reuses the held voice instead of adding an attack"
    );
    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held)
        .expect("the gliding voice is held");
    assert_eq!(voice.note, 72);
    assert_eq!(
        voice.zone_id, 0,
        "the incoming velocity still selects the lower primary layer"
    );
    assert!(
        voice.layer_active,
        "the incoming note has an adjacent upper layer"
    );
    assert!(voice.layer_secondary[0].active);
    assert_eq!(
        voice.layer_secondary[0].sample_id, 1,
        "the attached stream is the incoming note's adjacent upper zone"
    );
    let octave = 2.0_f64;
    assert!(
        (voice.playback[0].base_speed - octave).abs() < 1e-9
            && (voice.layer_secondary[0].base_speed - octave).abs() < 1e-9,
        "both streams must transpose to note 72: primary {} layer {}",
        voice.playback[0].base_speed,
        voice.layer_secondary[0].base_speed
    );
    assert!(
        (voice.playback[0].position - 512.0).abs() < 1.0,
        "the incoming primary seeks to the outgoing elapsed time: {}",
        voice.playback[0].position
    );
    assert!(
        (voice.layer_secondary[0].position - voice.playback[0].position).abs() < 1.0,
        "the layer follows the same elapsed recording time rather than restarting: \
         layer {} primary {}",
        voice.layer_secondary[0].position,
        voice.playback[0].position
    );
    assert!(voice.layer_secondary[0].position > 1.0);
    assert_eq!(
        voice.amp_env.current_level(),
        envelope_before,
        "the glide must not restart the held voice's envelope"
    );
    assert!(voice.age >= age_before);

    // Let the fast 0.03 s glide finish before measuring the sustain.
    render(&mut engine, 20);
    let rendered = render(&mut engine, 40);
    let window = &rendered[..4800];
    let primary = tone_amplitude(window, 220.0);
    let layer = tone_amplitude(window, 880.0);
    let stale = tone_amplitude(window, 440.0);
    assert!(
        primary > 0.02 && layer > 0.02,
        "both incoming streams must sound at CC1 64: 220 Hz {primary}, 880 Hz {layer}"
    );
    assert!(
        layer > 4.0 * stale,
        "the incoming upper layer must replace the old-note layer at 440 Hz: \
         880 Hz {layer}, 440 Hz {stale}"
    );
}

/// #8745 — the reattached layer is sought by elapsed time through its own
/// decoded rate, not by copying the primary's frame position: this upper
/// layer is decoded at 24 kHz against the 48 kHz lower primary.
#[test]
fn synthetic_glide_seeks_the_reattached_layer_through_its_decoded_rate() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.set_param("humanize", 0.0);
    let low_data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (std::f32::consts::TAU * 110.0 * frame as f32 / SAMPLE_RATE).sin())
        .collect();
    let low_id = engine
        .add_sample(low_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let high_rate = 24_000.0_f32;
    let high_data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (std::f32::consts::TAU * 660.0 * frame as f32 / high_rate).sin())
        .collect();
    let high_id = engine
        .add_sample(high_data, SAMPLE_FRAMES, 1, high_rate)
        .expect("test sample should fit the bank");
    engine.add_zone(wide_zone(0, low_id, VelRange { lo: 0, hi: 63 }, false));
    engine.add_zone(wide_zone(1, high_id, VelRange { lo: 64, hi: 127 }, false));
    engine.build_zone_map(1, 1).expect("zone map should build");

    settled_cc1(&mut engine, 64);
    engine.note_on(60, 58);
    render(&mut engine, 4);
    engine.note_on(72, 58);

    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held)
        .expect("the gliding voice is held");
    assert_eq!(voice.layer_secondary[0].sample_id, high_id);
    assert!(voice.layer_secondary[0].active);
    let elapsed_secs =
        (voice.playback[0].position - f64::from(voice.playback[0].start)) / f64::from(SAMPLE_RATE);
    let expected_layer_position =
        f64::from(voice.layer_secondary[0].start) + elapsed_secs * f64::from(high_rate);
    assert!(
        (voice.layer_secondary[0].position - expected_layer_position).abs() < 1.0,
        "the layer must convert elapsed time through its 24 kHz rate: expected \
         {expected_layer_position}, got {}",
        voice.layer_secondary[0].position
    );
    assert!(
        (voice.layer_secondary[0].position - 256.0).abs() < 1.0,
        "the 512-frame 48 kHz elapsed time is 256 frames at 24 kHz, got {}",
        voice.layer_secondary[0].position
    );
    assert!(
        (voice.layer_secondary[0].base_speed - 1.0).abs() < 1e-9,
        "the 24 kHz layer at note 72 has base speed 1: {}",
        voice.layer_secondary[0].base_speed
    );

    render(&mut engine, 20);
    let rendered = render(&mut engine, 40);
    let window = &rendered[..4800];
    // 660 Hz recorded at 24 kHz plays 1320 Hz at note 72 (base speed 1,
    // output rate 48 kHz), and the old note's layer was 660 Hz.
    let incoming_layer = tone_amplitude(window, 1320.0);
    let stale = tone_amplitude(window, 660.0);
    assert!(
        incoming_layer > 0.02,
        "the reattached 24 kHz layer must sound at its incoming 1320 Hz: {incoming_layer}"
    );
    assert!(
        incoming_layer > 4.0 * stale,
        "the old-note 660 Hz layer must not survive: 1320 Hz {incoming_layer}, \
         660 Hz {stale}"
    );
}

/// #8745 — an incoming note at a different velocity changes which authored
/// layer is primary and which is the CC1-adjacent secondary. The glide
/// must re-derive that pair, including the centres that order the two
/// streams on the CC1 axis.
#[test]
fn synthetic_glide_rebuilds_the_layer_pair_for_the_incoming_velocity() {
    let mut engine = two_velocity_layer_engine();
    settled_cc1(&mut engine, 127);
    engine.note_on(60, 58);
    render(&mut engine, 4);
    engine.note_on(72, 100);

    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held)
        .expect("the gliding voice is held");
    assert_eq!(voice.note, 72);
    assert_eq!(
        voice.zone_id, 1,
        "velocity 100 selects the authored upper layer as the primary"
    );
    assert!(voice.layer_active);
    assert_eq!(
        voice.layer_secondary[0].sample_id, 0,
        "the adjacent layer is now the lower 0-63 zone"
    );

    render(&mut engine, 20);
    let rendered = render(&mut engine, 40);
    let window = &rendered[..4800];
    let incoming_primary = tone_amplitude(window, 880.0);
    let stale = tone_amplitude(window, 440.0);
    assert!(
        incoming_primary > 0.02,
        "at CC1 127 the new primary upper layer (880 Hz) must sound: {incoming_primary}"
    );
    assert!(
        incoming_primary > 4.0 * stale,
        "the old pair's 440 Hz layer must not survive: 880 Hz {incoming_primary}, \
         440 Hz {stale}"
    );

    // At the other end of CC1 the newly attached lower layer must lead.
    settled_cc1(&mut engine, 0);
    render(&mut engine, 4);
    let rendered = render(&mut engine, 40);
    let window = &rendered[..4800];
    let adjacent = tone_amplitude(window, 220.0);
    let incoming_primary = tone_amplitude(window, 880.0);
    assert!(
        adjacent > 0.02 && adjacent > 4.0 * incoming_primary,
        "at CC1 0 the new adjacent lower layer (220 Hz) must lead: \
         220 Hz {adjacent}, 880 Hz {incoming_primary}"
    );
}

/// #8745 — a glide into a different velocity pair swaps which authored
/// layer is primary. Both old streams (primary and CC1-adjacent layer,
/// with their old weights) must fade together into both incoming streams,
/// not just the former primary. Check the boundary sample step at both
/// CC1 endpoints against the previous block's largest adjacent step;
/// the same-velocity glide is the continuity control.
#[test]
fn synthetic_glide_keeps_a_velocity_pair_change_sample_continuous() {
    fn max_adjacent_step(samples: &[f32]) -> f32 {
        samples
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0.0, f32::max)
    }

    for (cc1, incoming_velocity) in [(64_u8, 100_u8), (127, 100), (64, 58), (127, 58)] {
        let mut engine = two_velocity_layer_engine();
        settled_cc1(&mut engine, cc1);
        engine.note_on(60, 58);
        let before = render(&mut engine, 4);
        let previous_step = max_adjacent_step(&before[before.len() - 128..]);
        assert!(
            previous_step > 0.001,
            "CC1 {cc1} fixture must sound a measurable waveform before the glide"
        );
        let before_last = *before.last().expect("four blocks were rendered");

        engine.note_on(72, incoming_velocity);
        let after = render(&mut engine, 1);
        let boundary_step = (after[0] - before_last).abs();
        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held)
            .expect("the gliding voice is held");
        assert_eq!(
            voice.zone_id,
            u32::from(incoming_velocity >= 64),
            "velocity {incoming_velocity} must select the matching authored primary"
        );
        assert!(
            boundary_step <= 2.0 * previous_step,
            "CC1 {cc1} velocity 58->{incoming_velocity}: the glide's first sample \
             jumped {boundary_step} against the previous block's max adjacent \
             step {previous_step}"
        );
    }
}

/// #8745 — a glide into a note whose zone has no adjacent authored layer
/// must drop the outgoing note's layer instead of leaving it active with
/// the old pitch under the new note.
#[test]
fn synthetic_glide_clears_the_layer_when_the_incoming_note_has_none() {
    let keys_a = KeyRange { lo: 0, hi: 63 };
    let keys_b = KeyRange { lo: 64, hi: 127 };
    let mut engine = layered_engine(
        1,
        &[
            (0, 110.0, VelRange { lo: 0, hi: 63 }, keys_a, SAMPLE_FRAMES),
            (
                0,
                440.0,
                VelRange { lo: 64, hi: 127 },
                keys_a,
                SAMPLE_FRAMES,
            ),
            (0, 660.0, VelRange { lo: 0, hi: 127 }, keys_b, SAMPLE_FRAMES),
        ],
    );
    settled_cc1(&mut engine, 127);
    engine.note_on(60, 58);
    render(&mut engine, 4);
    engine.note_on(72, 58);

    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held)
        .expect("the gliding voice is held");
    assert_eq!(voice.note, 72);
    assert!(
        !voice.layer_active,
        "the incoming note has no adjacent layer, so layer_active must clear"
    );
    assert!(
        voice.layer_secondary.iter().all(|layer| !layer.active),
        "no old layer playback may stay active when the incoming note has no adjacent zone"
    );

    render(&mut engine, 20);
    let rendered = render(&mut engine, 40);
    let window = &rendered[..4800];
    let incoming_primary = tone_amplitude(window, 1320.0);
    let stale = tone_amplitude(window, 440.0);
    assert!(
        incoming_primary > 0.02,
        "the incoming note's own 660 Hz zone at note 72 (1320 Hz) must sound: \
         {incoming_primary}"
    );
    assert!(
        incoming_primary > 4.0 * stale,
        "the outgoing note's 440 Hz layer must not sound after the glide: \
         1320 Hz {incoming_primary}, 440 Hz {stale}"
    );
}

/// #8745 — every loaded mic position carries its own adjacent zone, so a
/// glide must re-derive and re-pitch the layer on all of them, not only
/// the lead position.
#[test]
fn synthetic_glide_retargets_the_dynamic_layer_on_every_mic() {
    let wide = KeyRange { lo: 0, hi: 127 };
    let low = VelRange { lo: 0, hi: 63 };
    let high = VelRange { lo: 64, hi: 127 };
    let mut engine = layered_engine(
        2,
        &[
            (0, 110.0, low, wide, SAMPLE_FRAMES),
            (0, 330.0, high, wide, SAMPLE_FRAMES),
            (1, 550.0, low, wide, SAMPLE_FRAMES),
            (1, 770.0, high, wide, SAMPLE_FRAMES),
        ],
    );
    engine.set_param("mic_0_pan", -1.0);
    engine.set_param("mic_1_pan", 1.0);
    settled_cc1(&mut engine, 64);
    engine.note_on(60, 58);
    render(&mut engine, 4);
    engine.note_on(72, 58);

    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held)
        .expect("the gliding voice is held");
    assert!(voice.layer_active);
    for mic in 0..2 {
        assert!(
            voice.layer_secondary[mic].active,
            "mic {mic} must keep an adjacent layer attached"
        );
        assert!(
            (voice.layer_secondary[mic].base_speed - 2.0).abs() < 1e-9,
            "mic {mic} layer must transpose an octave: {}",
            voice.layer_secondary[mic].base_speed
        );
        assert!(
            (voice.layer_secondary[mic].position - voice.playback[mic].position).abs() < 1.0,
            "mic {mic} layer must share the incoming primary's elapsed recording time: \
             layer {} primary {}",
            voice.layer_secondary[mic].position,
            voice.playback[mic].position
        );
    }
    assert_eq!(voice.layer_secondary[0].sample_id, 1);
    assert_eq!(voice.layer_secondary[1].sample_id, 3);

    render(&mut engine, 20);
    let (left, right) = render_stereo(&mut engine, 40);
    let left_layer = tone_amplitude(&left[..4800], 660.0);
    let left_stale = tone_amplitude(&left[..4800], 330.0);
    let right_layer = tone_amplitude(&right[..4800], 1540.0);
    let right_stale = tone_amplitude(&right[..4800], 770.0);
    assert!(
        left_layer > 4.0 * left_stale,
        "mic 0's incoming 660 Hz layer must replace its old 330 Hz layer: \
         660 Hz {left_layer}, 330 Hz {left_stale}"
    );
    assert!(
        right_layer > 4.0 * right_stale,
        "mic 1's incoming 1540 Hz layer must replace its old 770 Hz layer: \
         1540 Hz {right_layer}, 770 Hz {right_stale}"
    );
}
