//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::ClipPlayback;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

#[cfg(debug_assertions)]
#[test]
fn stock_eq_live_named_writes_and_processing_do_not_allocate() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            9,
            [0.5, 0.0, 0.0, 0.0].repeat(3).into(),
            [].into(),
            placement(0, 0, 12),
            ClipPlayback::at_gain(1.0),
        ),
    ));
    let eq = PluginCore::builtin(BuiltinEffectType::StockEq, 48_000.0).unwrap();
    assert_eq!(eq.declared_latency_frames(), None);
    harness.send(GraphCommand::AddDetachedEffect(7, eq, None));
    harness.send(insert_track_device(1, effect(7), 0));
    harness.playing();

    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.process_block(&mut left, &mut right, 4);
    });
    assert_eq!(left, [0.5, 0.0, 0.0, 0.0], "default gain is unity");
    assert_eq!(right, left);

    let high_gain = DeviceParam::BuiltinNamed(BuiltinParamName::parse("high_gain").unwrap());
    assert!(harness
        .command_tx
        .push(GraphCommand::SetParam(7, high_gain, 12.0))
        .is_ok());
    left.fill(0.0);
    right.fill(0.0);
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.update_graph();
        harness.scheduler.process_block(&mut left, &mut right, 4);
    });
    assert!((left[0] - 0.765_794).abs() < 1e-6);
    assert_eq!(right, left);

    assert!(harness
        .command_tx
        .push(GraphCommand::AutomateDeviceParam {
            effect_id: 7,
            param: DeviceParamTarget::Builtin(high_gain),
            value: -12.0,
            at_frame: 8,
        })
        .is_ok());
    left.fill(0.0);
    right.fill(0.0);
    assert_no_alloc::assert_no_alloc(|| {
        harness.scheduler.update_graph();
        harness.scheduler.process_block(&mut left, &mut right, 4);
    });
    // The -12 dB coefficients work with the +12 dB band's actual history.
    assert!((left[0] - 0.156_415_92).abs() < 1e-6);
    assert_eq!(right, left);
}

#[cfg(debug_assertions)]
#[test]
fn stock_gain_live_named_writes_and_processing_do_not_allocate() {
    let mut harness = Harness::new(16);
    track_with_constant_clip(&mut harness, 1, 9, 0.5, 8);
    let kind = BuiltinEffectType::from_name("builtin-gain").expect("stock Gain is registered");
    let gain = PluginCore::builtin(kind, 48_000.0).unwrap();
    assert_eq!(gain.declared_latency_frames(), None);
    harness.send(GraphCommand::AddDetachedEffect(7, gain, None));
    harness.send(insert_track_device(1, effect(7), 0));
    harness.playing();

    let param = DeviceParam::BuiltinNamed(BuiltinParamName::parse("gain_db").unwrap());
    let stages = [
        (GraphCommand::SetParam(7, param, 20.0), 5.0),
        (
            GraphCommand::AutomateDeviceParam {
                effect_id: 7,
                param: DeviceParamTarget::Builtin(param),
                value: 0.0,
                at_frame: 4,
            },
            0.5,
        ),
    ];
    for (command, expected) in stages {
        assert!(harness.command_tx.push(command).is_ok());
        let mut left = [0.0; 4];
        let mut right = [0.0; 4];
        assert_no_alloc::assert_no_alloc(|| {
            harness.scheduler.update_graph();
            harness.scheduler.process_block(&mut left, &mut right, 4);
        });
        assert_eq!(left, [expected; 4]);
        assert_eq!(right, left);
    }
}

#[test]
fn stock_gain_applies_to_the_master_insert_mix() {
    let mut harness = Harness::new(16);
    track_with_constant_clip(&mut harness, 1, 9, 0.03125, 4);
    track_with_constant_clip(&mut harness, 2, 10, 0.015625, 4);
    let param = BuiltinParamName::parse("gain_db").unwrap();
    harness.send(GraphCommand::AddEffect(
        7,
        PluginCore::stock_gain_with_patch(&[(param, 20.0)]),
        None,
    ));
    harness.playing();

    let (left, right) = harness.render(4);
    assert_eq!(left, [0.46875; 4]);
    assert_eq!(right, left);
}
