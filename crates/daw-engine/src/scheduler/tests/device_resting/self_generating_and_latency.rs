use super::*;
use crate::offline::OfflineRenderer;
use crate::plugin_slot::TransportState;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::ClipPlayback;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;

#[test]
fn self_generating_movement_does_not_rest() {
    let mut harness = Harness::new(64);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    attach_effect(
        &mut harness,
        1,
        30,
        PluginCore::dutch_oven_with_patch(RATE, &[]),
        0,
    );
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    attach_effect(
        &mut harness,
        2,
        31,
        PluginCore::crust_with_patch(RATE, &patch(&[("dither", 1.0)])),
        0,
    );
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    attach_effect(
        &mut harness,
        3,
        32,
        PluginCore::proof_with_patch(RATE, &patch(&[("dither_mode", 1.0), ("dither_bits", 16.0)])),
        0,
    );
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(4)));
    attach_effect(
        &mut harness,
        4,
        33,
        PluginCore::stock_bitcrusher_with_patch(&patch(&[("bits", 16.0), ("mix", 1.0)])),
        0,
    );
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(5)));
    attach_effect(
        &mut harness,
        5,
        34,
        PluginCore::stock_bitcrusher_with_patch(&patch(&[
            ("bits", 8.0),
            ("rate", 7.3),
            ("mix", 1.0),
        ])),
        0,
    );
    harness.playing();

    let mut dither_nonzero = false;
    for _ in 0..300 {
        let (left, right) = harness.render(BLOCK);
        if left.iter().chain(&right).any(|s| *s != 0.0) {
            dither_nonzero = true;
        }
    }
    assert!(dither_nonzero);

    let oven = effect_by_id(&harness.scheduler.effects, 30);
    assert!(!oven.rest_gate.is_resting());
    assert_eq!(oven.rest_gate.rested_blocks, 0);

    let crust = effect_by_id(&harness.scheduler.effects, 31);
    assert!(!crust.rest_gate.is_resting());
    assert_eq!(crust.rest_gate.rested_blocks, 0);

    let proof = effect_by_id(&harness.scheduler.effects, 32);
    assert!(!proof.rest_gate.is_resting());
    assert_eq!(proof.rest_gate.rested_blocks, 0);

    let crusher_16 = match &effect_by_id(&harness.scheduler.effects, 33).instance {
        PluginCore::StockBitcrusher(body) => body.rested_blocks,
        _ => unreachable!(),
    };
    assert_eq!(crusher_16, 0);

    let crusher_8 = match &effect_by_id(&harness.scheduler.effects, 34).instance {
        PluginCore::StockBitcrusher(body) => body.rested_blocks,
        _ => unreachable!(),
    };
    assert_eq!(crusher_8, 300);

    // Verify 8-bit bitcrusher preserved exact `frames_until_grab` phase across silent blocks.
    let mut reference = Harness::new(16);
    reference.scheduler.set_device_resting_enabled(false);
    reference.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    add_impulse_clip(&mut reference, 1, 90, 300 * BLOCK as u64 + 73);
    attach_effect(
        &mut reference,
        1,
        34,
        PluginCore::stock_bitcrusher_with_patch(&patch(&[
            ("bits", 8.0),
            ("rate", 7.3),
            ("mix", 1.0),
        ])),
        0,
    );
    reference.playing();

    let mut resting = Harness::new(16);
    resting.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    add_impulse_clip(&mut resting, 1, 90, 300 * BLOCK as u64 + 73);
    attach_effect(
        &mut resting,
        1,
        34,
        PluginCore::stock_bitcrusher_with_patch(&patch(&[
            ("bits", 8.0),
            ("rate", 7.3),
            ("mix", 1.0),
        ])),
        0,
    );
    resting.playing();

    for _ in 0..302 {
        let (ref_l, ref_r) = reference.render(BLOCK);
        let (res_l, res_r) = resting.render(BLOCK);
        assert_eq!(res_l, ref_l);
        assert_eq!(res_r, ref_r);
    }
}

#[test]
fn latency_lines_keep_advancing_while_resting() {
    let impulse_at = 48_000 * 3 + 17;
    let total_blocks = (impulse_at as usize / BLOCK) + 4;

    let build = |resting_enabled: bool| {
        let mut renderer = OfflineRenderer::new(RATE, 32);
        renderer.set_device_resting_enabled(resting_enabled);
        let proof = PluginCore::proof_with_patch(
            RATE,
            &patch(&[("lim_lookahead", 5.0), ("lim_ceiling", -6.0)]),
        );
        let proof_latency = proof.declared_latency_frames().unwrap_or(0);
        assert!(proof_latency > 0);
        renderer
            .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
            .unwrap();
        renderer
            .push(GraphCommand::AddDetachedEffect(40, proof, None))
            .unwrap();
        renderer
            .push(insert_track_device(1, effect(40), 0))
            .unwrap();
        renderer
            .push(set_latency(40, proof_latency))
            .unwrap();
        renderer
            .push(GraphCommand::AddClip(
                1,
                TimelineClip::new(
                    1,
                    vec![0.5].into(),
                    [].into(),
                    placement(impulse_at, 0, 1),
                    ClipPlayback::at_gain(1.0),
                ),
            ))
            .unwrap();

        let knead = PluginCore::builtin(BuiltinEffectType::Knead, RATE).unwrap();
        renderer
            .push(GraphCommand::AddTrack(TimelineTrack::new(2)))
            .unwrap();
        renderer
            .push(GraphCommand::AddDetachedEffect(41, knead, None))
            .unwrap();
        renderer
            .push(insert_track_device(2, effect(41), 0))
            .unwrap();
        renderer
            .push(GraphCommand::AddClip(
                2,
                TimelineClip::new(
                    2,
                    vec![0.5].into(),
                    [].into(),
                    placement(impulse_at, 0, 1),
                    ClipPlayback::at_gain(1.0),
                ),
            ))
            .unwrap();

        renderer
            .push(GraphCommand::SetTransport(TransportState {
                is_playing: true,
                ..TransportState::default()
            }))
            .unwrap();
        let output = renderer.render(total_blocks * BLOCK);
        (output, renderer)
    };

    let ((resting_l, resting_r), resting_renderer) = build(true);
    let ((active_l, active_r), _) = build(false);

    assert_eq!(resting_l, active_l);
    assert_eq!(resting_r, active_r);
    assert!(resting_l[impulse_at as usize..].iter().any(|s| *s != 0.0));

    let proof_slot = effect_by_id(&resting_renderer.scheduler().effects, 40);
    assert!(proof_slot.rest_gate.rested_blocks > 0);
    let knead_slot = effect_by_id(&resting_renderer.scheduler().effects, 41);
    assert!(knead_slot.rest_gate.rested_blocks > 0);
}
