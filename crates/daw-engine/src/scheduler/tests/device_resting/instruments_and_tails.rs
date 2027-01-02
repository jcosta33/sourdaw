use super::*;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::TimelineTrack;

#[test]
fn instruments_rest_when_silent_wake_on_exact_sample_finish_tails_and_decay_telemetry() {
    let mut harness = Harness::new(64);
    let fermenter_core = PluginCore::fermenter_with_patch(RATE, &[]);
    let telemetry = fermenter_core
        .fermenter_telemetry()
        .expect("fermenter publishes telemetry");

    attach_generator(&mut harness, 1, 10, fermenter_core);
    attach_generator(
        &mut harness,
        2,
        11,
        PluginCore::toaster_with_patch(RATE, &[]),
    );
    attach_generator(
        &mut harness,
        3,
        12,
        PluginCore::grand_boule_with_patch(RATE, &[]),
    );
    attach_generator(&mut harness, 4, 13, build_levain_with_sine_zone());
    harness.playing();

    // Cold silent blocks increment `rested_runs` for every instrument.
    for _ in 0..4 {
        let (left, right) = harness.render(BLOCK);
        assert!(left.iter().chain(&right).all(|s| *s == 0.0));
    }
    let cold_fermenter = match &effect_by_id(&harness.scheduler.effects, 10).instance {
        PluginCore::Fermenter(body) => body.rested_runs,
        _ => unreachable!(),
    };
    let cold_toaster = match &effect_by_id(&harness.scheduler.effects, 11).instance {
        PluginCore::Toaster(body) => body.rested_runs,
        _ => unreachable!(),
    };
    let cold_boule = match &effect_by_id(&harness.scheduler.effects, 12).instance {
        PluginCore::GrandBoule(body) => body.rested_runs,
        _ => unreachable!(),
    };
    let cold_levain = match &effect_by_id(&harness.scheduler.effects, 13).instance {
        PluginCore::Levain(body) => body.rested_runs,
        _ => unreachable!(),
    };
    assert!(cold_fermenter > 0);
    assert!(cold_toaster > 0);
    assert!(cold_boule > 0);
    assert!(cold_levain > 0);

    // Fermenter: sample-exact wake at offset 37, then tail decay + zeroed telemetry.
    let base = harness.scheduler.playhead_frames();
    harness.send(schedule_phrase(
        10,
        &[(base + 37, 60, true), (base + 200, 60, false)],
    ));
    let (left, _right) = harness.render(BLOCK);
    assert!(left[..37].iter().all(|s| *s == 0.0));
    assert!(left[37..].iter().any(|s| *s != 0.0));

    for _ in 0..300 {
        harness.render(BLOCK);
    }
    let reading = telemetry.snapshot();
    assert_eq!(reading.active_voices, 0);
    assert_eq!(reading.peak_l, 0.0);
    assert_eq!(reading.peak_r, 0.0);
    let settled_fermenter = match &effect_by_id(&harness.scheduler.effects, 10).instance {
        PluginCore::Fermenter(body) => body.rested_runs,
        _ => unreachable!(),
    };
    assert!(settled_fermenter > cold_fermenter);

    // Toaster: run 0 silent, hit at offset 128 + 19 wakes run 1.
    let base = harness.scheduler.playhead_frames();
    harness.send(schedule_phrase(
        11,
        &[(base + 147, 36, true), (base + 300, 36, false)],
    ));
    let (left, _right) = harness.render(BLOCK);
    assert!(left[..128].iter().all(|s| *s == 0.0));
    assert!(left[128..256].iter().any(|s| *s != 0.0));
    for _ in 0..250 {
        harness.render(BLOCK);
    }
    let settled_toaster = match &effect_by_id(&harness.scheduler.effects, 11).instance {
        PluginCore::Toaster(body) => body.rested_runs,
        _ => unreachable!(),
    };
    assert!(settled_toaster > cold_toaster);

    // GrandBoule: sample-exact wake at offset 41.
    let base = harness.scheduler.playhead_frames();
    harness.send(schedule_phrase(
        12,
        &[(base + 41, 84, true), (base + 350, 84, false)],
    ));
    let (left, _right) = harness.render(BLOCK);
    assert!(left[..41].iter().all(|s| *s == 0.0));
    assert!(left[41..].iter().any(|s| *s != 0.0));
    let before_boule_tail = match &effect_by_id(&harness.scheduler.effects, 12).instance {
        PluginCore::GrandBoule(body) => body.rested_runs,
        _ => unreachable!(),
    };
    for _ in 0..1000 {
        harness.render(BLOCK);
    }
    let settled_boule = match &effect_by_id(&harness.scheduler.effects, 12).instance {
        PluginCore::GrandBoule(body) => body.rested_runs,
        _ => unreachable!(),
    };
    assert!(settled_boule > before_boule_tail);

    // Levain: run 0 rests, note at 130 wakes run 1, then rests after tail decay.
    let base = harness.scheduler.playhead_frames();
    harness.send(schedule_phrase(
        13,
        &[(base + 130, 69, true), (base + 450, 69, false)],
    ));
    let (left, _right) = harness.render(BLOCK);
    assert!(left[..128].iter().all(|s| *s == 0.0));
    assert!(left[128..256].iter().any(|s| *s != 0.0));
    let before_levain_tail = match &effect_by_id(&harness.scheduler.effects, 13).instance {
        PluginCore::Levain(body) => body.rested_runs,
        _ => unreachable!(),
    };
    for _ in 0..250 {
        harness.render(BLOCK);
    }
    let settled_levain = match &effect_by_id(&harness.scheduler.effects, 13).instance {
        PluginCore::Levain(body) => body.rested_runs,
        _ => unreachable!(),
    };
    assert!(settled_levain > before_levain_tail);
}

#[test]
fn effects_finish_full_tails_before_resting() {
    // StockDelay: 250ms delay + feedback.
    let mut harness = Harness::new(32);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    add_impulse_clip(&mut harness, 1, 100, 0);
    attach_effect(
        &mut harness,
        1,
        20,
        PluginCore::stock_delay_with_patch(
            RATE,
            &patch(&[("time_ms", 250.0), ("feedback", 0.5), ("mix", 0.5)]),
        ),
        0,
    );
    harness.playing();

    let mut echo_seen = false;
    for block_idx in 0..48 {
        let (left, _right) = harness.render(BLOCK);
        if block_idx > 0 && block_idx < 23 {
            let rested = match &effect_by_id(&harness.scheduler.effects, 20).instance {
                PluginCore::StockDelay(body) => body.rested_blocks,
                _ => unreachable!(),
            };
            assert_eq!(rested, 0, "StockDelay must not rest during delay gap");
        }
        if block_idx == 23 {
            assert!(left.iter().any(|s| *s != 0.0), "250ms echo must emerge intact");
            echo_seen = true;
        }
    }
    assert!(echo_seen);

    for _ in 0..4500 {
        harness.render(BLOCK);
        let delay_rested = match &effect_by_id(&harness.scheduler.effects, 20).instance {
            PluginCore::StockDelay(body) => body.rested_blocks,
            _ => unreachable!(),
        };
        if delay_rested > 0 {
            break;
        }
    }
    let delay_rested = match &effect_by_id(&harness.scheduler.effects, 20).instance {
        PluginCore::StockDelay(body) => body.rested_blocks,
        _ => unreachable!(),
    };
    assert!(
        delay_rested > 0,
        "StockDelay must rest after full ring + biquad decay"
    );

    // DutchOven (mod_depth = 0.0).
    let mut harness = Harness::new(32);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    add_impulse_clip(&mut harness, 1, 101, 0);
    attach_effect(
        &mut harness,
        1,
        21,
        PluginCore::dutch_oven_with_patch(
            RATE,
            &patch(&[("mod_depth", 0.0), ("decay", 0.2), ("mix", 0.5)]),
        ),
        0,
    );
    harness.playing();
    let (first, _) = harness.render(BLOCK);
    assert!(first.iter().any(|s| *s != 0.0));
    for _ in 0..1000 {
        harness.render(BLOCK);
        if effect_by_id(&harness.scheduler.effects, 21)
            .rest_gate
            .is_resting()
        {
            break;
        }
    }
    // Render one additional silent block to observe rested_blocks > 0.
    harness.render(BLOCK);
    let oven = effect_by_id(&harness.scheduler.effects, 21);
    assert!(oven.rest_gate.is_resting());
    assert!(oven.rest_gate.rested_blocks > 0);

    // Gluten: loud burst -> silent input -> stays awake during release window -> rests after 2.5s holdover.
    let mut harness = Harness::new(32);
    let burst: Vec<f32> = (0..512)
        .map(|i| 0.8 * (std::f32::consts::TAU * 220.0 * i as f32 / RATE).sin())
        .collect();
    track_with_material_clip(&mut harness, 1, 102, burst);
    attach_effect(
        &mut harness,
        1,
        22,
        PluginCore::gluten_with_patch(
            RATE,
            &patch(&[("threshold", -30.0), ("ratio", 8.0), ("release", 200.0)]),
        ),
        0,
    );
    harness.playing();
    let (first, _) = harness.render(BLOCK);
    assert!(first.iter().any(|s| *s != 0.0));

    for _ in 0..94 {
        harness.render(BLOCK);
    }
    let gluten_mid = effect_by_id(&harness.scheduler.effects, 22);
    assert!(!gluten_mid.rest_gate.is_resting());
    assert_eq!(gluten_mid.rest_gate.rested_blocks, 0);

    for _ in 0..200 {
        harness.render(BLOCK);
    }
    let gluten_end = effect_by_id(&harness.scheduler.effects, 22);
    assert!(gluten_end.rest_gate.is_resting());
    assert!(gluten_end.rest_gate.rested_blocks > 0);
}
