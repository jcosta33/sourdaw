use super::support::*;

/// Matches the #8250 contract: unrelated event spans add no smoothing
/// step and repeating the same CC11 value is not an extra change. The
/// quantum still advances its whole 128 frames (tau 0.02 s → e^-128/960).
#[test]
fn unrelated_spans_and_identical_cc_repeats_add_no_smoothing_step() {
    fn state_after(spans: &[(usize, bool)]) -> f32 {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.handle_cc(11, 0);
        assert!(engine.begin_render_quantum(128));
        let mut left = [0.0_f32; 128];
        let mut right = [0.0_f32; 128];
        for &(span, repeat) in spans {
            if repeat {
                engine.handle_cc(11, 0);
            }
            assert!(engine.process_render_span(&mut left[..span], &mut right[..span]));
        }
        engine.expression.cc11_gain.current
    }

    let expected = (-(128.0_f32) / 960.0).exp();
    let whole = state_after(&[(128, false)]);
    let split = state_after(&[(1, false), (63, false), (63, false), (1, false)]);
    let repeated = state_after(&[(71, false), (36, true), (21, false)]);
    assert!(
        (whole - expected).abs() < 1e-4,
        "one 128-frame quantum advances the 0.02 s tau by its frames: expected              {expected}, got {whole}"
    );
    assert!(
        (split - whole).abs() < 1e-4,
        "unrelated spans must not change the CC11 state: {split} vs {whole}"
    );
    assert!(
        (repeated - whole).abs() < 1e-4,
        "an identical CC11 repeat must not add a smoothing step: {repeated} vs {whole}"
    );
}

/// The faster smoothing must still drive the #8756 equal-power layer
/// blend: a CC1 0→127 step on a held soft note moves its tone from the
/// 110 Hz primary layer toward its attached 440 Hz layer at the declared
/// 0.1 s rate.
#[test]
fn cc1_smoothing_step_still_drives_the_equal_power_layer_blend() {
    let mut engine = two_velocity_layer_engine();
    settled_cc1(&mut engine, 0);
    engine.note_on(60, 58);
    engine.handle_cc(1, 127);
    render_frames_in_blocks(&mut engine, 4800, 128);
    let current = engine.expression.crossfader.current_cc1();
    let (_, high_weight) =
        crate::levain::expression::dynamic_layer_gains(current, 31.5 / 127.0, 95.5 / 127.0);
    assert!(
        (high_weight - (current * std::f32::consts::FRAC_PI_2).sin()).abs() < 1e-4,
        "the attached higher layer's weight must follow the smoothed CC1 {current}, \
         got {high_weight}"
    );

    let blended = render(&mut engine, 30);
    let low = tone_amplitude(&blended, 110.0);
    let high = tone_amplitude(&blended, 440.0);
    assert!(
        high > 1.5 * low,
        "after the 0.1 s step the higher layer must carry the blend, got 110 Hz {low} \
         and 440 Hz {high}"
    );
}

/// A held note at an interior CC1 must carry both attached layer streams.
/// A switch at the midpoint (all of one layer, none of the other) would
/// keep the endpoints and every RMS check above green.
#[test]
fn cc1_midpoint_blends_both_velocity_layers_at_the_engine_output() {
    let mut engine = two_velocity_layer_engine();
    settled_cc1(&mut engine, 64);
    engine.note_on(60, 32);
    let rendered = render(&mut engine, 50);
    let window = &rendered[1600..];
    let low = tone_amplitude(window, 110.0);
    let high = tone_amplitude(window, 440.0);
    assert!(
        low > 0.02 && high > 0.02,
        "CC1 64 must blend both attached layers, got 110 Hz {low} and 440 Hz {high}"
    );
    assert!(
        low.min(high) > 0.25 * low.max(high),
        "CC1 64 must blend both layers by an equal-power curve, not switch: \
         110 Hz {low}, 440 Hz {high}"
    );
}

/// Clarinet sustain authors 0-41 / 42-84 / 85-127 layers. A velocity-20
/// note's pair is the 0-41 layer it selected and the 42-84 neighbour; the
/// 85-127 layer is not attached. CC1 must blend the pair across its whole
/// range without muting the velocity-selected layer at the default CC1.
#[test]
fn cc1_blends_uneven_three_layer_boundaries_and_keeps_velocity_content() {
    let layers = [
        (110.0, VelRange { lo: 0, hi: 41 }),
        (440.0, VelRange { lo: 42, hi: 84 }),
        (880.0, VelRange { lo: 85, hi: 127 }),
    ];

    let mut soft = velocity_layered_engine(&layers);
    settled_cc1(&mut soft, 64);
    soft.note_on(60, 20);
    let rendered = render(&mut soft, 50);
    let window = &rendered[1600..];
    let low = tone_amplitude(window, 110.0);
    let mid = tone_amplitude(window, 440.0);
    let top = tone_amplitude(window, 880.0);
    assert!(
        low > 0.02 && mid > 0.02,
        "a velocity-20 clarinet note at CC1 64 must blend the 0-41 layer it \
         selected with its 42-84 neighbour: 110 Hz {low}, 440 Hz {mid}"
    );
    assert!(
        top < low.min(mid),
        "the unattached 85-127 layer must not sound: 880 Hz {top}"
    );

    let mut middle_high = velocity_layered_engine(&layers);
    settled_cc1(&mut middle_high, 127);
    middle_high.note_on(60, 60);
    let rendered = render(&mut middle_high, 50);
    let window = &rendered[1600..];
    let mid = tone_amplitude(window, 440.0);
    let top = tone_amplitude(window, 880.0);
    assert!(
        top > 0.02 && top > 4.0 * mid,
        "a velocity-60 note at CC1 127 must reach the 85-127 top layer \
         across the uneven 84/85 boundary: 440 Hz {mid}, 880 Hz {top}"
    );
}

/// Horn sustain authors 0-31 / 32-63 / 64-94 / 95-127 layers. A
/// velocity-100 note attaches its 95-127 primary and the 64-94 neighbour;
/// CC1 64 must blend both, not leave the note clamped to one layer.
#[test]
fn cc1_blends_uneven_four_layer_boundaries() {
    let layers = [
        (110.0, VelRange { lo: 0, hi: 31 }),
        (440.0, VelRange { lo: 32, hi: 63 }),
        (880.0, VelRange { lo: 64, hi: 94 }),
        (1320.0, VelRange { lo: 95, hi: 127 }),
    ];
    let mut loud = velocity_layered_engine(&layers);
    settled_cc1(&mut loud, 64);
    loud.note_on(60, 100);
    let rendered = render(&mut loud, 50);
    let window = &rendered[1600..];
    let third = tone_amplitude(window, 880.0);
    let fourth = tone_amplitude(window, 1320.0);
    assert!(
        third > 0.02 && fourth > 0.02,
        "a velocity-100 horn note at CC1 64 must blend its 95-127 layer with \
         the 64-94 neighbour, not stay clamped on one: 880 Hz {third}, \
         1320 Hz {fourth}"
    );
    assert!(
        third.min(fourth) > 0.25 * third.max(fourth),
        "CC1 64 must blend the 64-94 and 95-127 layers equally: \
         880 Hz {third}, 1320 Hz {fourth}"
    );
}

/// Shipped oboe staccato keys can author only 0-41 and 85-127 (the middle
/// layer is absent). The adjacency search must cross that hole: a soft
/// note reaches the higher layer at CC1 127 and a loud note the lower one
/// at CC1 0.
#[test]
fn cc1_layer_adjacency_crosses_an_unauthored_velocity_hole() {
    let layers = [
        (110.0, VelRange { lo: 0, hi: 41 }),
        (440.0, VelRange { lo: 85, hi: 127 }),
    ];

    let mut soft = velocity_layered_engine(&layers);
    settled_cc1(&mut soft, 127);
    soft.note_on(60, 32);
    let soft_crossings = zero_crossings(&render(&mut soft, 24));
    assert!(
        soft_crossings >= 40,
        "a velocity-32 note must still reach the authored 85-127 layer across \
         the missing 42-84 hole at CC1 127, got {soft_crossings} crossings"
    );

    let mut loud = velocity_layered_engine(&layers);
    settled_cc1(&mut loud, 0);
    loud.note_on(60, 100);
    let loud_crossings = zero_crossings(&render(&mut loud, 24));
    assert!(
        loud_crossings <= 24,
        "a velocity-100 note must reach the authored 0-41 layer across the \
         hole at CC1 0, got {loud_crossings} crossings"
    );
}

#[test]
fn borrowed_round_robin_primary_does_not_become_a_cc1_layer() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    let mut first = wide_zone(0, 0, VelRange { lo: 64, hi: 127 }, false);
    first.rr_len = 2;
    let mut second = wide_zone(1, 0, VelRange { lo: 64, hi: 127 }, false);
    second.rr_pos = 1;
    second.rr_len = 2;
    engine.add_zone(first);
    engine.add_zone(second);
    engine
        .build_zone_map_with_velocity_fallback(1, 1, true)
        .unwrap();
    for _ in 0..2 {
        let primary = engine.resolve_note_zones(0, 60, 32).unwrap();
        assert!(engine
            .find_adjacent_layer_zones(0, 60, &primary, 32)
            .is_none());
    }
}
