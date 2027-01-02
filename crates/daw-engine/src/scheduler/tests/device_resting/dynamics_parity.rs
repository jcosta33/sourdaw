use super::*;

use crate::offline::OfflineRenderer;
use crate::plugin_slot::TransportState;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::ClipPlayback;
use crate::timeline::DeviceParam;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;

fn burst_material(frames: usize, amplitude: f32) -> Vec<f32> {
    (0..frames)
        .map(|i| amplitude * (std::f32::consts::TAU * 220.0 * i as f32 / RATE).sin())
        .collect()
}

fn render_two_bursts_with_effect(
    resting_enabled: bool,
    make_core: impl FnOnce() -> PluginCore,
    burst_frames: usize,
    second_burst_at: u64,
    total_frames: usize,
    amplitude: f32,
) -> (Vec<f32>, Vec<f32>, OfflineRenderer) {
    let mut renderer = OfflineRenderer::new(RATE, 32);
    renderer.set_device_resting_enabled(resting_enabled);
    renderer
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    renderer
        .push(GraphCommand::AddDetachedEffect(50, make_core(), None))
        .unwrap();
    renderer
        .push(insert_track_device(1, effect(50), 0))
        .unwrap();
    renderer
        .push(GraphCommand::AddClip(
            1,
            TimelineClip::new(
                1,
                burst_material(burst_frames, amplitude).into(),
                [].into(),
                placement(0, 0, burst_frames as u64),
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .unwrap();
    renderer
        .push(GraphCommand::AddClip(
            1,
            TimelineClip::new(
                2,
                burst_material(burst_frames, amplitude).into(),
                [].into(),
                placement(second_burst_at, 0, burst_frames as u64),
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
    let (left, right) = renderer.render(total_frames);
    (left, right, renderer)
}

#[test]
fn dynamics_devices_export_parity_and_scaled_holdovers() {
    // 1. Crust under active limiting (release = 200ms, release_auto = 0 -> ~3.75s holdover).
    let second_burst = 48_000 * 5;
    let total = second_burst + 4096;
    let (rest_l, rest_r, rest_r_eng) = render_two_bursts_with_effect(
        true,
        || {
            PluginCore::crust_with_patch(
                RATE,
                &patch(&[
                    ("ceiling", -12.0),
                    ("gain", 6.0),
                    ("release_auto", 0.0),
                    ("release", 200.0),
                ]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    let (act_l, act_r, _) = render_two_bursts_with_effect(
        false,
        || {
            PluginCore::crust_with_patch(
                RATE,
                &patch(&[
                    ("ceiling", -12.0),
                    ("gain", 6.0),
                    ("release_auto", 0.0),
                    ("release", 200.0),
                ]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    assert_eq!(rest_l, act_l);
    assert_eq!(rest_r, act_r);
    assert!(rest_l[second_burst..].iter().any(|s| *s != 0.0));
    let crust_peak = rest_l[..4096].iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
    assert!(crust_peak < 0.35, "Crust must apply gain reduction");
    let crust_gate = &effect_by_id(&rest_r_eng.scheduler().effects, 50).rest_gate;
    assert!(crust_gate.rested_blocks > 0);

    // 2. Proof under active limiting (lim_ceiling = -12dB, lim_release = 100ms -> ~2.05s holdover).
    let second_burst = 48_000 * 3 + 1024;
    let total = second_burst + 4096;
    let (rest_l, rest_r, rest_r_eng) = render_two_bursts_with_effect(
        true,
        || {
            PluginCore::proof_with_patch(
                RATE,
                &patch(&[("lim_ceiling", -12.0), ("lim_release", 100.0)]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    let (act_l, act_r, _) = render_two_bursts_with_effect(
        false,
        || {
            PluginCore::proof_with_patch(
                RATE,
                &patch(&[("lim_ceiling", -12.0), ("lim_release", 100.0)]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    assert_eq!(rest_l, act_l);
    assert_eq!(rest_r, act_r);
    assert!(rest_l[second_burst..].iter().any(|s| *s != 0.0));
    let proof_peak = rest_l[..4096].iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
    assert!(proof_peak < 0.35, "Proof must apply gain reduction");
    let proof_gate = &effect_by_id(&rest_r_eng.scheduler().effects, 50).rest_gate;
    assert!(proof_gate.rested_blocks > 0);

    // 3. Gluten with auto_release = 0, release = 200ms (~5.05s holdover) rests cleanly and matches,
    //    while Gluten with style = 0 (auto_release = true, ~15.1s holdover) stays awake past 6s.
    let second_burst = 48_000 * 6;
    let total = second_burst + 4096;
    let (rest_l, rest_r, rest_r_eng) = render_two_bursts_with_effect(
        true,
        || {
            PluginCore::gluten_with_patch(
                RATE,
                &patch(&[
                    ("threshold", -24.0),
                    ("ratio", 8.0),
                    ("auto_release", 0.0),
                    ("release", 200.0),
                ]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    let (act_l, act_r, _) = render_two_bursts_with_effect(
        false,
        || {
            PluginCore::gluten_with_patch(
                RATE,
                &patch(&[
                    ("threshold", -24.0),
                    ("ratio", 8.0),
                    ("auto_release", 0.0),
                    ("release", 200.0),
                ]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    assert_eq!(rest_l, act_l);
    assert_eq!(rest_r, act_r);
    assert!(rest_l[second_burst..].iter().any(|s| *s != 0.0));
    let gate = &effect_by_id(&rest_r_eng.scheduler().effects, 50).rest_gate;
    assert!(gate.rested_blocks > 0);

    let (_, _, auto_gluten_eng) = render_two_bursts_with_effect(
        true,
        || PluginCore::gluten_with_patch(RATE, &patch(&[("style", 0.0)])),
        2048,
        second_burst as u64,
        second_burst,
        0.5,
    );
    let auto_gate = &effect_by_id(&auto_gluten_eng.scheduler().effects, 50).rest_gate;
    assert!(!auto_gate.is_resting());
    assert_eq!(auto_gate.rested_blocks, 0);

    // 4. Grinder with gateEnabled = 1, gateRelease = 100ms, sagRecovery = 10ms (~1.9s holdover)
    //    rests cleanly, while gateRelease = 1000ms (~18.1s holdover) stays awake past 2s.
    let second_burst = 48_000 * 3;
    let total = second_burst + 4096;
    let (rest_l, rest_r, rest_r_eng) = render_two_bursts_with_effect(
        true,
        || {
            PluginCore::grinder_with_patch(
                RATE,
                &patch(&[
                    ("gateEnabled", 1.0),
                    ("gateRelease", 100.0),
                    ("sagRecovery", 10.0),
                ]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    let (act_l, act_r, _) = render_two_bursts_with_effect(
        false,
        || {
            PluginCore::grinder_with_patch(
                RATE,
                &patch(&[
                    ("gateEnabled", 1.0),
                    ("gateRelease", 100.0),
                    ("sagRecovery", 10.0),
                ]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    assert_eq!(rest_l, act_l);
    assert_eq!(rest_r, act_r);
    assert!(rest_l[second_burst..].iter().any(|s| *s != 0.0));
    let gate = &effect_by_id(&rest_r_eng.scheduler().effects, 50).rest_gate;
    assert!(gate.rested_blocks > 0);

    let (_, _, slow_gate_eng) = render_two_bursts_with_effect(
        true,
        || {
            PluginCore::grinder_with_patch(
                RATE,
                &patch(&[("gateEnabled", 1.0), ("gateRelease", 1000.0)]),
            )
        },
        2048,
        48_000 * 2 + 2048,
        48_000 * 2 + 2048,
        0.5,
    );
    let slow_gate = &effect_by_id(&slow_gate_eng.scheduler().effects, 50).rest_gate;
    assert!(!slow_gate.is_resting());
    assert_eq!(slow_gate.rested_blocks, 0);

    // 5. Grinder with gateEnabled = 0, preCompressorEnabled = 1, preCompressorRelease = 200ms,
    //    and active sagRecovery = 80ms (~3.70s holdover) rests cleanly and matches; while default
    //    sagRecovery = 200ms (~7.66s holdover) stays awake past 4s.
    let second_burst = 48_000 * 5;
    let total = second_burst + 4096;
    let (rest_l, rest_r, rest_r_eng) = render_two_bursts_with_effect(
        true,
        || {
            PluginCore::grinder_with_patch(
                RATE,
                &patch(&[
                    ("gateEnabled", 0.0),
                    ("preCompressorEnabled", 1.0),
                    ("preCompressorThreshold", -30.0),
                    ("preCompressorRelease", 200.0),
                    ("sagRecovery", 80.0),
                ]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    let (act_l, act_r, _) = render_two_bursts_with_effect(
        false,
        || {
            PluginCore::grinder_with_patch(
                RATE,
                &patch(&[
                    ("gateEnabled", 0.0),
                    ("preCompressorEnabled", 1.0),
                    ("preCompressorThreshold", -30.0),
                    ("preCompressorRelease", 200.0),
                    ("sagRecovery", 80.0),
                ]),
            )
        },
        2048,
        second_burst as u64,
        total,
        0.5,
    );
    assert_eq!(rest_l, act_l);
    assert_eq!(rest_r, act_r);
    assert!(rest_l[second_burst..].iter().any(|s| *s != 0.0));
    let comp_gate = &effect_by_id(&rest_r_eng.scheduler().effects, 50).rest_gate;
    assert!(comp_gate.rested_blocks > 0);

    let (_, _, sag_eng) = render_two_bursts_with_effect(
        true,
        || {
            PluginCore::grinder_with_patch(
                RATE,
                &patch(&[("gateEnabled", 0.0), ("sagRecovery", 200.0)]),
            )
        },
        2048,
        48_000 * 4 + 2048,
        48_000 * 4 + 2048,
        0.5,
    );
    let sag_gate = &effect_by_id(&sag_eng.scheduler().effects, 50).rest_gate;
    assert!(!sag_gate.is_resting());
    assert_eq!(sag_gate.rested_blocks, 0);
}

#[test]
fn shifted_knead_stays_awake_across_non_aligned_gap_and_matches_forced_active() {
    let second_burst = 48_000 + 317;
    let total = second_burst + 8192;

    let render = |resting_enabled: bool| {
        let mut renderer = OfflineRenderer::new(RATE, 32);
        renderer.set_device_resting_enabled(resting_enabled);
        let knead = PluginCore::builtin(BuiltinEffectType::Knead, RATE).unwrap();
        let knead_latency = match &knead {
            PluginCore::Knead(engine) => engine.latency_samples() as usize,
            _ => unreachable!(),
        };
        renderer
            .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
            .unwrap();
        renderer
            .push(GraphCommand::AddDetachedEffect(50, knead, None))
            .unwrap();
        renderer
            .push(insert_track_device(1, effect(50), 0))
            .unwrap();
        renderer
            .push(GraphCommand::SetParam(50, DeviceParam::ShiftSemitones, 2.0))
            .unwrap();
        renderer
            .push(GraphCommand::AddClip(
                1,
                TimelineClip::new(
                    1,
                    burst_material(2048, 0.5).into(),
                    [].into(),
                    placement(0, 0, 2048),
                    ClipPlayback::at_gain(1.0),
                ),
            ))
            .unwrap();
        renderer
            .push(GraphCommand::AddClip(
                1,
                TimelineClip::new(
                    2,
                    burst_material(2048, 0.5).into(),
                    [].into(),
                    placement(second_burst as u64, 0, 2048),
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
        let output = renderer.render(total);
        (output, renderer, knead_latency)
    };

    let ((rest_l, rest_r), rest_eng, knead_latency) = render(true);
    let ((act_l, act_r), _, _) = render(false);
    assert_eq!(rest_l, act_l);
    assert_eq!(rest_r, act_r);
    let knead_tail = &rest_l[second_burst + knead_latency..];
    assert!(knead_tail.iter().any(|s| *s != 0.0));
    let knead_gate = &effect_by_id(&rest_eng.scheduler().effects, 50).rest_gate;
    assert!(!knead_gate.is_resting());
    assert_eq!(knead_gate.rested_blocks, 0);
}
