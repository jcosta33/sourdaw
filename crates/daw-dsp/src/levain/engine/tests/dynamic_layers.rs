use super::support::*;

/// #8774 — a fresh humanized note seeks its CC1 dynamic layer to the
/// primary's elapsed recording time rather than restarting it at the
/// layer zone's own start. Both layers stage the same looped waveform,
/// gain and envelope, so the startup buffer isolates the shared offset.
#[test]
fn humanized_fresh_cc1_layer_starts_at_the_primary_recorded_offset() {
    fn humanize_engine(humanize: f32) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.set_param("humanize", humanize);
        engine.set_param("humanize_timing_max_ms", 0.0);
        engine.set_param("humanize_tuning_max_cents", 0.0);
        engine.set_param("humanize_dynamic_max", 0.0);
        engine.set_param("humanize_vibrato_var_max", 0.0);
        engine
    }

    fn sawtooth() -> Vec<f32> {
        (0..SAMPLE_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect()
    }

    fn add_layer_zones(engine: &mut LevainEngine, primary_sample: u32, layer_sample: u32) {
        engine.add_zone(wide_zone(
            0,
            primary_sample,
            VelRange { lo: 0, hi: 63 },
            false,
        ));
        engine.add_zone(wide_zone(
            1,
            layer_sample,
            VelRange { lo: 64, hi: 127 },
            false,
        ));
        engine.build_zone_map(1, 1).expect("zone map should build");
    }

    fn layered_engine(humanize: f32) -> LevainEngine {
        let mut engine = humanize_engine(humanize);
        let primary_sample = engine
            .add_sample(sawtooth(), SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let layer_sample = engine
            .add_sample(sawtooth(), SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        assert_eq!(
            (primary_sample, layer_sample),
            (0, 1),
            "the two zones stage their waveforms as separate samples"
        );
        add_layer_zones(&mut engine, primary_sample, layer_sample);
        engine
    }

    struct Startup {
        output: Vec<f32>,
        primary_start: u32,
        primary_position: f64,
        layer_start: u32,
        layer_position: f64,
    }

    fn startup(humanize: f32, cc1: u8) -> Startup {
        let mut engine = layered_engine(humanize);
        settled_cc1(&mut engine, cc1);
        engine.note_on(60, 32);
        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held)
            .expect("the note triggers a voice");
        assert_eq!(
            voice.zone_id, 0,
            "velocity 32 selects the lower primary zone"
        );
        assert!(voice.layer_active, "the CC1 layer must be attached");
        assert!(
            voice.layer_secondary[0].active,
            "the CC1 layer stream must be active"
        );
        assert_eq!(
            voice.layer_secondary[0].sample_id, 1,
            "the adjacent CC1 layer uses its own staged waveform"
        );
        let primary_start = voice.playback[0].start;
        let primary_position = voice.playback[0].position;
        let layer_start = voice.layer_secondary[0].start;
        let layer_position = voice.layer_secondary[0].position;
        Startup {
            output: render(&mut engine, 8),
            primary_start,
            primary_position,
            layer_start,
            layer_position,
        }
    }

    fn first_mismatch(primary: &[f32], layer: &[f32]) -> Option<(usize, f32, f32)> {
        primary
            .iter()
            .zip(layer)
            .enumerate()
            .find_map(|(frame, (primary, layer))| {
                (primary != layer).then_some((frame, *primary, *layer))
            })
    }

    let mut expected_humanizer = Humanizer::new(HumanizeConfig::default());
    expected_humanizer.set_amount(1.0);
    let expected = expected_humanizer.generate();
    let expected_offset = f64::from(expected.start_offset);
    assert!(
        expected_offset > 0.0,
        "the default seed must produce a live start offset for this fixture"
    );

    let humanized_primary = startup(1.0, 0);
    let humanized_layer = startup(1.0, 127);
    let mismatch = first_mismatch(&humanized_primary.output, &humanized_layer.output);
    assert!(
        mismatch.is_none(),
        "humanize=1 CC1 127 layer-only startup must match the CC1 0 primary-only \
         startup at the shared recorded offset: first mismatch {mismatch:?}; primary \
         position {} (start {}), layer position {} (start {}), expected offset {expected_offset}",
        humanized_primary.primary_position,
        humanized_primary.primary_start,
        humanized_layer.layer_position,
        humanized_layer.layer_start
    );
    assert_eq!(
        humanized_primary.primary_position,
        f64::from(humanized_primary.primary_start) + expected_offset,
        "the primary starts at its recorded offset"
    );
    assert_eq!(
        humanized_layer.layer_position,
        f64::from(humanized_layer.layer_start) + expected_offset,
        "the layer starts at the same recorded offset"
    );

    let plain_primary = startup(0.0, 0);
    let plain_layer = startup(0.0, 127);
    assert_eq!(
        plain_primary.primary_position,
        f64::from(plain_primary.primary_start),
        "with humanize off the primary starts at its own sample.start"
    );
    assert_eq!(
        plain_layer.layer_position,
        f64::from(plain_layer.layer_start),
        "with humanize off the layer starts at its own sample.start"
    );
    assert_eq!(plain_layer.layer_start, 0);
    let mismatch = first_mismatch(&plain_primary.output, &plain_layer.output);
    assert!(
        mismatch.is_none(),
        "humanize=0 CC1 127 layer-only startup must match the CC1 0 primary-only \
         startup at the layer's own sample.start: first mismatch {mismatch:?}"
    );
    assert!(
        humanized_primary.output != plain_primary.output,
        "fixture sanity: humanize=1 primary startup must differ from humanize=0"
    );

    let mut decoded_rate = humanize_engine(1.0);
    let primary_sample = decoded_rate
        .add_sample(sawtooth(), SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let layer_sample = decoded_rate
        .add_sample(sawtooth(), SAMPLE_FRAMES, 1, 24_000.0)
        .expect("test sample should fit the bank");
    add_layer_zones(&mut decoded_rate, primary_sample, layer_sample);
    settled_cc1(&mut decoded_rate, 127);
    decoded_rate.note_on(60, 32);
    let voice = decoded_rate
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held)
        .expect("the humanized note triggers a voice");
    assert!(
        voice.layer_active,
        "the decoded-rate layer must be attached"
    );
    assert!(
        voice.layer_secondary[0].active,
        "the decoded-rate layer stream must be active"
    );
    let primary = &voice.playback[0];
    assert_eq!(
        primary.position,
        f64::from(primary.start) + expected_offset,
        "the primary keeps its 48 kHz recorded offset"
    );
    let layer = &voice.layer_secondary[0];
    let expected_layer_position =
        f64::from(layer.start) + expected_offset * 24_000.0 / f64::from(SAMPLE_RATE);
    assert!(
        (layer.position - expected_layer_position).abs() < 1e-9,
        "the 24 kHz layer must follow the same elapsed time: expected \
         {expected_layer_position}, got {}",
        layer.position
    );
}

/// F6 — the CC1 mod wheel crossfades a note's velocity layer toward its
/// adjacent one. The old evidence compared zero-crossing rates only at
/// CC1's default midpoint; it never checked an end or a sweep, so the
/// hard-coded three-slot window could zero both attached layers outside
/// the slots the note happened to own.
#[test]
fn cc1_dynamic_layer_sweep_traverses_the_velocity_adjacent_zones() {
    fn single_zone_engine(freq_hz: f32) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.set_param("humanize", 0.0);
        let data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (std::f32::consts::TAU * freq_hz * frame as f32 / SAMPLE_RATE).sin())
            .collect();
        let sample_id = engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        engine.add_zone(wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false));
        engine.build_zone_map(1, 1).expect("zone map should build");
        engine
    }

    let mut low_only = single_zone_engine(110.0);
    low_only.note_on(60, 32);
    render(&mut low_only, 400);
    let low_crossings = zero_crossings(&render(&mut low_only, 24));

    let mut high_only = single_zone_engine(440.0);
    high_only.note_on(60, 32);
    render(&mut high_only, 400);
    let high_crossings = zero_crossings(&render(&mut high_only, 24));
    assert!(
        low_crossings < high_crossings,
        "test fixture sanity: the reference tones must differ in zero-crossing \
         rate, got low {low_crossings} vs high {high_crossings}"
    );

    let crossings_at = |cc1: u8| {
        let mut engine = two_velocity_layer_engine();
        settled_cc1(&mut engine, cc1);
        engine.note_on(60, 32);
        zero_crossings(&render(&mut engine, 24))
    };
    let at_min = crossings_at(0);
    let at_max = crossings_at(127);

    assert!(
        (at_min as i64 - low_crossings as i64).abs() <= 2,
        "CC1 0 must leave the soft-velocity note on its lower layer: \
         low-only {low_crossings}, CC1 0 {at_min}"
    );
    assert!(
        (at_max as i64 - high_crossings as i64).abs() <= 2,
        "CC1 127 must move it to the adjacent higher layer: \
         high-only {high_crossings}, CC1 127 {at_max}"
    );
}

/// Every shipped bank's layers are uneven (two 0-63/64-127 string layers,
/// three 0-41/42-84/85-127 woodwind layers, four horn layers), and CC1
/// must never zero both attached layer streams. The old weight window
/// belonged to a hard-coded three-slot partition while the note's pair
/// came from velocity: CC1 0 and 127 silenced every layered velocity, and
/// 82/94 silenced a soft note (Glass Canopy's CC1 row steps through
/// 28, 52, 72, 94, 82, 38, 20).
#[test]
fn cc1_dynamic_layer_sweep_keeps_a_held_two_layer_note_audible() {
    const CC1_VALUES: [u8; 10] = [0, 20, 28, 38, 52, 64, 72, 82, 94, 127];
    // The two zones' velocities, including Glass Canopy's 58/62/66/70.
    const VELOCITIES: [u8; 6] = [32, 58, 62, 66, 70, 100];

    for velocity in VELOCITIES {
        for cc1 in CC1_VALUES {
            let mut engine = two_velocity_layer_engine();
            settled_cc1(&mut engine, cc1);
            engine.note_on(60, velocity);

            let voice = engine
                .voice_pool
                .voices
                .iter()
                .find(|voice| voice.active)
                .expect("the note triggers a voice");
            assert_eq!(
                voice.zone_id,
                if velocity < 64 { 0 } else { 1 },
                "velocity {velocity} must still select its authored velocity zone"
            );
            assert_eq!(voice.velocity, velocity);

            let rendered = render(&mut engine, 24);
            let crossings = zero_crossings(&rendered);
            if cc1 == 0 {
                assert!(
                    crossings <= 24,
                    "velocity {velocity} at CC1 0 must sound the attached lower layer, \
                     got {crossings} zero crossings (440 Hz is about 56)"
                );
            }
            if cc1 == 127 {
                assert!(
                    crossings >= 40,
                    "velocity {velocity} at CC1 127 must reach the attached top layer, \
                     got {crossings} zero crossings (110 Hz is about 14)"
                );
            }
            for (window, samples) in rendered.as_chunks::<480>().0.iter().enumerate() {
                let level = rms(samples);
                assert!(
                    level > 1e-3,
                    "velocity {velocity} at CC1 {cc1} fell silent in window {window} \
                     (rms {level}); a held note must stay audible across the whole \
                     CC1 range"
                );
            }
        }
    }
}

/// CC1 moving on a held note must crossfade, not gate. Step through Glass
/// Canopy's whole CC1 timeline and require every window of the held note
/// to stay audible.
#[test]
fn cc1_steps_on_a_held_two_layer_note_never_drop_to_silence() {
    let mut engine = two_velocity_layer_engine();
    settled_cc1(&mut engine, 28);
    engine.note_on(60, 58);

    for cc1 in [28, 52, 72, 94, 82, 38, 20, 127, 0, 72] {
        settled_cc1(&mut engine, cc1);
        let rendered = render(&mut engine, 24);
        for (window, samples) in rendered.as_chunks::<480>().0.iter().enumerate() {
            let level = rms(samples);
            assert!(
                level > 1e-3,
                "the held note fell silent in window {window} after a CC1 step to \
                 {cc1} (rms {level})"
            );
        }
    }
}
