//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
// @generated-imports-end

fn transient_shaper_harness(frames: usize) -> Harness {
    let mut harness = Harness::new(64);
    track_with_constant_clip(&mut harness, 1, 9, 0.5, frames);
    harness.send(GraphCommand::AddDetachedEffect(
        7,
        PluginCore::builtin(BuiltinEffectType::TransientShaper, 48_000.0).unwrap(),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
    harness.playing();
    harness
}

#[test]
fn transient_shaper_warm_unity_and_bypass_reset_first_audio_frame() {
    let mut harness = transient_shaper_harness(96_000);
    for _ in 0..375 {
        let (left, right) = harness.render(128);
        assert!(left.iter().all(|sample| *sample == 0.5));
        assert_eq!(left, right);
    }
    let gain = |name| DeviceParam::BuiltinNamed(BuiltinParamName::parse(name).unwrap());
    harness.send(GraphCommand::SetParam(7, gain("attackGain"), 2.0));
    harness.send(GraphCommand::SetParam(7, gain("sustainGain"), 0.25));
    assert_eq!(
        harness.render(1).0[0],
        0.125,
        "unity must warm the detector"
    );
    harness.send_in_one_drain([
        GraphCommand::SetBypass(7, true),
        GraphCommand::SetParam(7, gain("attackGain"), 1.5),
        GraphCommand::SetBypass(7, false),
    ]);
    assert_eq!(
        harness.render(1).0[0],
        0.75,
        "first re-entry must use fresh state and latest gain"
    );
    for _ in 0..374 {
        harness.render(128);
    }
    harness.send(GraphCommand::SetBypass(7, false));
    assert_eq!(
        harness.render(1).0[0],
        0.125,
        "redundant bypass must retain detector history"
    );
}

#[test]
fn transient_shaper_stamp_uses_existing_block_steps_and_holds_during_bypass() {
    let mut harness = transient_shaper_harness(32);
    let attack = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
        BuiltinParamName::parse("attackGain").unwrap(),
    ));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: attack,
        value: 1.5,
        at_frame: 6,
    });
    assert_eq!(harness.render(4).0, vec![0.5; 4]);
    assert_eq!(
        harness.render(4).0,
        vec![0.75; 4],
        "stamp 6 applies to the whole [4,8) block"
    );
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: attack,
        value: 2.0,
        at_frame: 10,
    });
    assert_eq!(harness.render(4).0, vec![0.5; 4]);
    harness.send(GraphCommand::SetBypass(7, false));
    assert_eq!(harness.render(1).0, vec![1.0]);
}

#[test]
fn transient_shaper_native_plugin_both_orders_process_actual_audio() {
    for shaper_first in [true, false] {
        let mut harness = transient_shaper_harness(257);
        harness.send(GraphCommand::SetParam(
            7,
            DeviceParam::BuiltinNamed(BuiltinParamName::parse("attackGain").unwrap()),
            2.0,
        ));
        harness.send(GraphCommand::SetParam(
            7,
            DeviceParam::BuiltinNamed(BuiltinParamName::parse("sustainGain").unwrap()),
            2.0,
        ));
        harness.send(GraphCommand::AddPlugin(
            8,
            Box::new(ScalingPlugin { factor: 0.5 }),
            None,
        ));
        harness.send(insert_track_device(
            1,
            effect(8),
            if shaper_first { 1 } else { 0 },
        ));
        let (left, right) = harness.render(257);
        assert_eq!(left, vec![0.5; 257]);
        assert_eq!(left, right);
    }
}

#[test]
fn transient_shaper_nonunity_processing_and_bypass_drain_allocate_nothing() {
    let mut harness = transient_shaper_harness(257);
    harness.send(GraphCommand::SetParam(
        7,
        DeviceParam::BuiltinNamed(BuiltinParamName::parse("attackGain").unwrap()),
        1.5,
    ));
    let mut left = [0.0; 257];
    let mut right = [0.0; 257];
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.process_block(&mut left, &mut right, 257)
    });
    assert_eq!(left[0], 0.75);
    for command in [
        GraphCommand::SetBypass(7, true),
        GraphCommand::SetBypass(7, false),
    ] {
        assert!(harness.command_tx.push(command).is_ok());
    }
    assert_no_alloc::assert_no_alloc(|| harness.scheduler.update_graph());
    left.fill(0.0);
    right.fill(0.0);
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.process_block(&mut left, &mut right, 257)
    });
    assert_eq!(
        left[0], 0.0,
        "the finite clip ended; stale samples cannot be replayed"
    );
}

#[test]
fn transient_shaper_native_plugin_output_and_send_bus_audio() {
    for send in [false, true] {
        for shaper_first in [false, true] {
            let mut harness = Harness::new(64);
            track_with_constant_clip(&mut harness, 1, 9, 0.5, 8192);
            harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
            harness.send(GraphCommand::AddDetachedEffect(
                7,
                PluginCore::transient_shaper_with_patch(
                    48_000.0,
                    &[
                        (BuiltinParamName::parse("attackGain").unwrap(), 2.0),
                        (BuiltinParamName::parse("sustainGain").unwrap(), 2.0),
                    ],
                )
                .unwrap(),
                None,
            ));
            harness.send(GraphCommand::AddPlugin(
                8,
                Box::new(ScalingPlugin { factor: 0.5 }),
                None,
            ));
            let order = if shaper_first { [7, 8] } else { [8, 7] };
            for (index, id) in order.into_iter().enumerate() {
                harness.send(insert_bus_device(50, effect(id), index));
            }
            if send {
                harness.send(GraphCommand::AddSend {
                    track_id: 1,
                    bus_id: 50,
                    tap: SendTap::PreFader,
                    level: 1.0,
                    delay: uncompensated(),
                });
                harness.send(GraphCommand::SetTrackMute(1, true));
            } else {
                harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));
            }
            harness.playing();
            harness.render(4096);
            let (left, right) = harness.render(257);
            assert_eq!(left, vec![0.5; 257]);
            assert_eq!(left, right);
        }
    }
}
