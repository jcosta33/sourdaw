use super::*;

use crate::midi::note_store::MidiNoteStore;
use crate::offline::OfflineRenderer;
use crate::plugin_slot::TransportState;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::stock_modulation::StockModulationKind;
use crate::timeline::ClipPlayback;
#[cfg(debug_assertions)]
use crate::timeline::DeviceParam;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
#[cfg(debug_assertions)]
use assert_no_alloc::assert_no_alloc;

#[test]
fn offline_render_export_parity_between_resting_and_forced_active() {
    let build_graph = |resting_enabled: bool, include_modulation: bool| {
        let mut renderer = OfflineRenderer::new(RATE, 128);
        renderer.set_device_resting_enabled(resting_enabled);

        // Track 1: Fermenter -> StockGain -> StockEq -> StockFilter -> StockDelay -> TS
        renderer
            .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
            .unwrap();
        renderer
            .push(GraphCommand::AddDetachedEffect(
                101,
                PluginCore::fermenter_with_patch(RATE, &[]),
                Some(MidiNoteStore::new()),
            ))
            .unwrap();
        renderer
            .push(insert_track_device(1, generator(101), 0))
            .unwrap();
        for (idx, (id, core)) in [
            (
                102,
                PluginCore::stock_gain_with_patch(&patch(&[("gain_db", -3.0)])),
            ),
            (
                103,
                PluginCore::stock_eq_with_patch(RATE, &patch(&[("mid_gain", 3.0)])),
            ),
            (
                104,
                PluginCore::stock_filter_with_patch(RATE, &patch(&[("cutoff_hz", 4_000.0)])),
            ),
            (
                105,
                PluginCore::stock_delay_with_patch(
                    RATE,
                    &patch(&[("time_ms", 40.0), ("feedback", 0.05), ("mix", 0.25)]),
                ),
            ),
            (
                106,
                PluginCore::transient_shaper_with_patch(RATE, &[]).unwrap(),
            ),
        ]
        .into_iter()
        .enumerate()
        {
            renderer
                .push(GraphCommand::AddDetachedEffect(id, core, None))
                .unwrap();
            renderer
                .push(insert_track_device(1, effect(id), idx + 1))
                .unwrap();
        }
        renderer
            .push(schedule_phrase(
                101,
                &[
                    (24_000, 60, true),
                    (32_000, 60, false),
                    (432_000, 64, true),
                    (440_000, 64, false),
                ],
            ))
            .unwrap();

        // Track 2: Toaster -> StockBitcrusher -> Gluten
        renderer
            .push(GraphCommand::AddTrack(TimelineTrack::new(2)))
            .unwrap();
        renderer
            .push(GraphCommand::AddDetachedEffect(
                201,
                PluginCore::toaster_with_patch(RATE, &patch(&[("pad0_decay", 0.05)])),
                Some(MidiNoteStore::new()),
            ))
            .unwrap();
        renderer
            .push(insert_track_device(2, generator(201), 0))
            .unwrap();
        for (idx, (id, core)) in [
            (
                202,
                PluginCore::stock_bitcrusher_with_patch(&patch(&[
                    ("bits", 8.0),
                    ("rate", 2.5),
                    ("mix", 0.5),
                ])),
            ),
            (
                203,
                PluginCore::gluten_with_patch(
                    RATE,
                    &patch(&[
                        ("threshold", -20.0),
                        ("ratio", 4.0),
                        ("auto_release", 0.0),
                        ("release", 100.0),
                    ]),
                ),
            ),
        ]
        .into_iter()
        .enumerate()
        {
            renderer
                .push(GraphCommand::AddDetachedEffect(id, core, None))
                .unwrap();
            renderer
                .push(insert_track_device(2, effect(id), idx + 1))
                .unwrap();
        }
        renderer
            .push(schedule_phrase(
                201,
                &[
                    (24_000, 36, true),
                    (30_000, 36, false),
                    (432_000, 38, true),
                    (438_000, 38, false),
                ],
            ))
            .unwrap();

        // Track 3: GrandBoule -> DutchOven (mod_depth = 0.0)
        renderer
            .push(GraphCommand::AddTrack(TimelineTrack::new(3)))
            .unwrap();
        renderer
            .push(GraphCommand::AddDetachedEffect(
                301,
                PluginCore::grand_boule_with_patch(RATE, &[]),
                Some(MidiNoteStore::new()),
            ))
            .unwrap();
        renderer
            .push(insert_track_device(3, generator(301), 0))
            .unwrap();
        renderer
            .push(GraphCommand::AddDetachedEffect(
                302,
                PluginCore::dutch_oven_with_patch(
                    RATE,
                    &patch(&[("mod_depth", 0.0), ("decay", 0.2), ("mix", 0.35)]),
                ),
                None,
            ))
            .unwrap();
        renderer
            .push(insert_track_device(3, effect(302), 1))
            .unwrap();
        renderer
            .push(schedule_phrase(
                301,
                &[
                    (24_000, 84, true),
                    (32_000, 84, false),
                    (432_000, 86, true),
                    (440_000, 86, false),
                ],
            ))
            .unwrap();

        if include_modulation {
            renderer
                .push(GraphCommand::AddTrack(TimelineTrack::new(4)))
                .unwrap();
            renderer
                .push(GraphCommand::AddDetachedEffect(
                    401,
                    PluginCore::stock_modulation_with_patch(
                        StockModulationKind::Tremolo,
                        RATE,
                        &patch(&[("rate_hz", 5.0), ("depth", 0.5)]),
                    ),
                    None,
                ))
                .unwrap();
            renderer
                .push(insert_track_device(4, effect(401), 0))
                .unwrap();
            renderer
                .push(GraphCommand::AddClip(
                    4,
                    TimelineClip::new(
                        41,
                        vec![0.25; 4_000].into(),
                        [].into(),
                        placement(24_000, 0, 4_000),
                        ClipPlayback::at_gain(1.0),
                    ),
                ))
                .unwrap();
            renderer
                .push(GraphCommand::AddClip(
                    4,
                    TimelineClip::new(
                        42,
                        vec![0.25; 4_000].into(),
                        [].into(),
                        placement(432_000, 0, 4_000),
                        ClipPlayback::at_gain(1.0),
                    ),
                ))
                .unwrap();
        }

        renderer
            .push(GraphCommand::SetTransport(TransportState {
                is_playing: true,
                ..TransportState::default()
            }))
            .unwrap();

        // 0..0.5s silence, 0.5s..1s notes, 1s..9s silence, 9s..9.5s second burst.
        let output = renderer.render(456_000);
        (output, renderer)
    };

    // Parity check across multi-track devices (allow <= 1e-6 for Fermenter -150 dBFS sleep threshold).
    let ((rest_l, rest_r), rest_renderer) = build_graph(true, false);
    let ((act_l, act_r), _) = build_graph(false, false);
    assert!(max_abs_difference(&rest_l, &act_l) <= 1e-6);
    assert!(max_abs_difference(&rest_r, &act_r) <= 1e-6);
    assert!(rest_l[432_000..].iter().any(|s| *s != 0.0));

    let effects = &rest_renderer.scheduler().effects;
    assert!(matches!(
        &effect_by_id(effects, 101).instance,
        PluginCore::Fermenter(b) if b.rested_runs > 0
    ));
    assert!(matches!(
        &effect_by_id(effects, 102).instance,
        PluginCore::StockGain(b) if b.rested_blocks > 0
    ));
    assert!(matches!(
        &effect_by_id(effects, 103).instance,
        PluginCore::StockEq(b) if b.rested_blocks > 0
    ));
    assert!(matches!(
        &effect_by_id(effects, 104).instance,
        PluginCore::StockFilter(b) if b.rested_blocks > 0
    ));
    assert!(matches!(
        &effect_by_id(effects, 105).instance,
        PluginCore::StockDelay(b) if b.rested_blocks > 0
    ));
    assert!(effect_by_id(effects, 106).rest_gate.rested_blocks > 0);
    assert!(matches!(
        &effect_by_id(effects, 201).instance,
        PluginCore::Toaster(b) if b.rested_runs > 0
    ));
    assert!(matches!(
        &effect_by_id(effects, 202).instance,
        PluginCore::StockBitcrusher(b) if b.rested_blocks > 0
    ));
    assert!(effect_by_id(effects, 203).rest_gate.rested_blocks > 0);
    assert!(matches!(
        &effect_by_id(effects, 301).instance,
        PluginCore::GrandBoule(b) if b.rested_runs > 0
    ));
    assert!(effect_by_id(effects, 302).rest_gate.rested_blocks > 0);

    // Full graph including StockModulation (allow <= 1e-6 for f64 phase ULP differences).
    let ((mod_rest_l, mod_rest_r), mod_renderer) = build_graph(true, true);
    let ((mod_act_l, mod_act_r), _) = build_graph(false, true);
    assert!(max_abs_difference(&mod_rest_l, &mod_act_l) <= 1e-6);
    assert!(max_abs_difference(&mod_rest_r, &mod_act_r) <= 1e-6);
    assert!(matches!(
        &effect_by_id(&mod_renderer.scheduler().effects, 401).instance,
        PluginCore::StockModulation(b) if b.rested_blocks > 0
    ));
}

#[cfg(debug_assertions)]
#[test]
fn resting_and_waking_perform_zero_rt_allocations() {
    let mut harness = Harness::new(128);

    attach_generator(
        &mut harness,
        1,
        10,
        PluginCore::fermenter_with_patch(RATE, &[]),
    );
    for (idx, (id, core)) in [
        (
            11,
            PluginCore::stock_gain_with_patch(&patch(&[("gain_db", 0.0)])),
        ),
        (12, PluginCore::stock_eq_with_patch(RATE, &[])),
        (13, PluginCore::stock_filter_with_patch(RATE, &[])),
        (
            14,
            PluginCore::stock_delay_with_patch(
                RATE,
                &patch(&[("time_ms", 40.0), ("feedback", 0.05), ("mix", 0.2)]),
            ),
        ),
        (
            15,
            PluginCore::stock_bitcrusher_with_patch(&patch(&[("bits", 8.0)])),
        ),
        (
            16,
            PluginCore::stock_modulation_with_patch(StockModulationKind::Tremolo, RATE, &[]),
        ),
        (
            17,
            PluginCore::transient_shaper_with_patch(RATE, &[]).unwrap(),
        ),
        (
            18,
            PluginCore::gluten_with_patch(
                RATE,
                &patch(&[("auto_release", 0.0), ("release", 100.0)]),
            ),
        ),
        (
            19,
            PluginCore::dutch_oven_with_patch(RATE, &patch(&[("mod_depth", 0.0), ("decay", 0.15)])),
        ),
        (20, PluginCore::proof_with_patch(RATE, &[])),
        (21, PluginCore::scoring_with_patch(RATE, &[])),
    ]
    .into_iter()
    .enumerate()
    {
        attach_effect(&mut harness, 1, id, core, idx + 1);
    }

    attach_generator(
        &mut harness,
        2,
        30,
        PluginCore::toaster_with_patch(RATE, &[]),
    );
    attach_generator(
        &mut harness,
        3,
        31,
        PluginCore::grand_boule_with_patch(RATE, &[]),
    );

    // Schedule audible notes -> silence -> rest -> mid-block wake.
    harness.send(schedule_phrase(10, &[(0, 60, true), (256, 60, false)]));
    harness.send(schedule_phrase(30, &[(0, 36, true), (256, 36, false)]));
    harness.send(schedule_phrase(31, &[(0, 84, true), (256, 84, false)]));

    const REST_BLOCKS: usize = 960;
    let wake_frame = (REST_BLOCKS * BLOCK) as u64 + 29;
    harness.send(schedule_phrase(
        10,
        &[(wake_frame, 62, true), (wake_frame + 200, 62, false)],
    ));
    harness.send(schedule_phrase(
        30,
        &[(wake_frame, 36, true), (wake_frame + 200, 36, false)],
    ));
    harness.send(schedule_phrase(
        31,
        &[(wake_frame, 86, true), (wake_frame + 200, 86, false)],
    ));
    harness.playing();

    let mut left = vec![0.0_f32; BLOCK];
    let mut right = vec![0.0_f32; BLOCK];

    // Audible onset block.
    assert_no_alloc(|| {
        harness
            .scheduler
            .process_block(&mut left, &mut right, BLOCK);
    });
    assert!(left.iter().chain(&right).any(|s| *s != 0.0));

    // Render ~10.2s of silence through tail decay into full rest.
    for _ in 0..(REST_BLOCKS - 1) {
        left.fill(0.0);
        right.fill(0.0);
        assert_no_alloc(|| {
            harness
                .scheduler
                .process_block(&mut left, &mut right, BLOCK);
        });
    }

    let effects = &harness.scheduler.effects;
    assert!(effect_by_id(effects, 17).rest_gate.rested_blocks > 0);
    assert!(effect_by_id(effects, 18).rest_gate.rested_blocks > 0);
    assert!(effect_by_id(effects, 19).rest_gate.rested_blocks > 0);
    assert!(effect_by_id(effects, 20).rest_gate.rested_blocks > 0);
    assert!(effect_by_id(effects, 21).rest_gate.rested_blocks > 0);
    assert!(matches!(
        &effect_by_id(effects, 10).instance,
        PluginCore::Fermenter(b) if b.rested_runs > 0
    ));

    // Mid-block wake block.
    left.fill(0.0);
    right.fill(0.0);
    assert_no_alloc(|| {
        harness
            .scheduler
            .process_block(&mut left, &mut right, BLOCK);
    });
    assert!(left[29..].iter().any(|s| *s != 0.0));

    // Wait until Gluten (18) and GrandBoule (31) re-enter rest before testing
    // parameter-write wakes under `assert_no_alloc`.
    let boule_before_re_rest = match &effect_by_id(&harness.scheduler.effects, 31).instance {
        PluginCore::GrandBoule(b) => b.rested_runs,
        _ => unreachable!(),
    };
    let mut both_resting = false;
    for _ in 0..1050 {
        left.fill(0.0);
        right.fill(0.0);
        assert_no_alloc(|| {
            harness
                .scheduler
                .process_block(&mut left, &mut right, BLOCK);
        });
        let gluten_resting = effect_by_id(&harness.scheduler.effects, 18)
            .rest_gate
            .is_resting();
        let boule_rested = match &effect_by_id(&harness.scheduler.effects, 31).instance {
            PluginCore::GrandBoule(b) => b.rested_runs > boule_before_re_rest,
            _ => unreachable!(),
        };
        if gluten_resting && boule_rested {
            both_resting = true;
            break;
        }
    }
    assert!(
        both_resting,
        "Gluten and GrandBoule must re-enter rest before SetParam wake"
    );

    let boule_before_param_wake = match &effect_by_id(&harness.scheduler.effects, 31).instance {
        PluginCore::GrandBoule(b) => b.rested_runs,
        _ => unreachable!(),
    };

    // Parameter write wake on confirmed-resting devices under assert_no_alloc.
    assert!(harness
        .command_tx
        .push(GraphCommand::SetParam(
            18,
            DeviceParam::BuiltinNamed(param_name("threshold")),
            -18.0,
        ))
        .is_ok());
    assert!(harness
        .command_tx
        .push(GraphCommand::SetParam(
            31,
            DeviceParam::BuiltinNamed(param_name("soundboard_brightness")),
            0.5,
        ))
        .is_ok());
    left.fill(0.0);
    right.fill(0.0);
    assert_no_alloc(|| {
        harness.scheduler.update_graph();
        harness
            .scheduler
            .process_block(&mut left, &mut right, BLOCK);
    });
    let effects = &harness.scheduler.effects;
    assert!(!effect_by_id(effects, 18).rest_gate.is_resting());
    let boule_after_param_wake = match &effect_by_id(effects, 31).instance {
        PluginCore::GrandBoule(b) => b.rested_runs,
        _ => unreachable!(),
    };
    assert_eq!(boule_after_param_wake, boule_before_param_wake);
}
