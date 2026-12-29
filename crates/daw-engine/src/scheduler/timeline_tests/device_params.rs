//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::tests::support::*;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
use crate::timeline::TimelineTrack;
// @generated-imports-end

#[test]
fn a_stamped_device_parameter_lands_on_the_block_that_reaches_it() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.send(GraphCommand::AddEffect(7, knead_instance(), None));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
        value: 5.0,
        at_frame: 6,
    });

    harness.render(4);
    match &harness.scheduler.effects[0].instance {
        PluginCore::Knead(engine) => assert_eq!(
            engine.shift_semitones, 0.0,
            "a change stamped ahead of the playhead must not land early"
        ),
        _ => panic!("expected the knead effect"),
    }

    harness.render(4);
    match &harness.scheduler.effects[0].instance {
        PluginCore::Knead(engine) => assert_eq!(engine.shift_semitones, 5.0),
        _ => panic!("expected the knead effect"),
    }
}

#[test]
fn device_hold_fenced_drain_preserves_b_and_earlier_a_and_replacement() {
    let mut harness = Harness::new(32);
    harness.playing();
    let (plugin, log) = parameter_recording_plugin(true);
    harness.send(GraphCommand::AddPlugin(3, plugin, None));
    let a = DeviceParamTarget::Hosted { id: 4 };
    let b = DeviceParamTarget::Hosted { id: 7 };
    for (param, value, at_frame) in [(a, 0.1, 1), (a, 0.9, 4), (b, 0.25, 7)] {
        harness.send(GraphCommand::AutomateDeviceParam {
            effect_id: 3,
            param,
            value,
            at_frame,
        });
    }
    let commands = [
        GraphCommand::HoldDeviceParam {
            effect_id: 3,
            param: a,
            at_frame: 4,
        },
        GraphCommand::AutomateDeviceParam {
            effect_id: 3,
            param: a,
            value: 0.6,
            at_frame: 5,
        },
    ];
    harness
        .command_tx
        .push(GraphCommand::BeginBatch {
            commands: commands.len(),
        })
        .ok()
        .unwrap();
    for command in commands {
        harness.command_tx.push(command).ok().unwrap();
    }
    assert_no_alloc::assert_no_alloc(|| harness.scheduler.update_graph());
    harness.render(4);
    assert_eq!(*log.lock().unwrap(), vec![(4, 0.1)]);
    harness.render(4);
    harness.render(4);
    assert_eq!(*log.lock().unwrap(), vec![(4, 0.1), (4, 0.6), (7, 0.25)]);

    harness.send(GraphCommand::AddEffect(8, knead_instance(), None));
    let a = DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones);
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 8,
        param: a,
        value: 9.0,
        at_frame: 20,
    });
    harness.send(GraphCommand::HoldDeviceParam {
        effect_id: 8,
        param: a,
        at_frame: 20,
    });
    harness.render(16);
    let slot = harness.scheduler.effect_index.lookup(8).unwrap();
    match &harness.scheduler.effects[slot].instance {
        PluginCore::Knead(engine) => assert_eq!(engine.shift_semitones, 0.0),
        _ => panic!("expected actual Knead body"),
    }
}

/// A hosted plugin's parameters are the plugin's own, so a stamp aimed at
/// one is queued on the plugin rather than resolved here. It must land on
/// the block whose span reaches the stamp and on no other: applied early it
/// moves the parameter before the music does, applied every block it would
/// fight the plugin's own smoothing.
///
/// One stamp sits mid-block and one on a block's own first frame. The
/// boundary stamp is what pins the span's inclusive last frame: a span
/// reaching `block_start + frames` instead of `block_start + frames - 1`
/// carries a mid-block stamp identically but pulls the boundary one a whole
/// block early.
#[test]
fn a_hosted_stamp_lands_on_the_block_that_reaches_it() {
    let mut harness = Harness::new(16);
    harness.playing();
    let (plugin, queued) = parameter_recording_plugin(true);
    harness.send(GraphCommand::AddPlugin(3, plugin, None));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 3,
        param: DeviceParamTarget::Hosted { id: 4 },
        value: 0.5,
        at_frame: 4,
    });
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 3,
        param: DeviceParamTarget::Hosted { id: 7 },
        value: 0.25,
        at_frame: 6,
    });

    harness.render(4);
    assert!(
        queued.lock().expect("the parameter log").is_empty(),
        "the block spanning frames 0..=3 reaches neither stamp: a stamp on \
         the next block's first frame belongs to that block, not to this one"
    );

    harness.render(4);
    assert_eq!(
        *queued.lock().expect("the parameter log"),
        vec![(4, 0.5), (7, 0.25)],
        "the block starting on frame 4 lands the stamp on its own first \
         frame and the one inside its span, in stamp order"
    );

    harness.render(4);
    assert_eq!(
        *queued.lock().expect("the parameter log"),
        vec![(4, 0.5), (7, 0.25)],
        "a landed stamp leaves the queue rather than reapplying every block"
    );
    assert_eq!(
        harness
            .scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unmapped_set_param_calls,
        0,
        "a write the plugin queued is not an unmapped call"
    );
}

/// Only the plugin knows whether it can take the write — its queue may be
/// full, or the id may name nothing it exposes. A refusal is the one thing
/// the engine can do about it: count it, so the shortfall is visible rather
/// than silently absent from the mix.
#[test]
fn a_hosted_stamp_the_plugin_refuses_is_counted_unmapped() {
    let mut harness = Harness::new(16);
    harness.playing();
    let (plugin, queued) = parameter_recording_plugin(false);
    harness.send(GraphCommand::AddPlugin(3, plugin, None));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 3,
        param: DeviceParamTarget::Hosted { id: 7 },
        value: 0.25,
        at_frame: 0,
    });

    harness.render(4);

    assert_eq!(
        *queued.lock().expect("the parameter log"),
        vec![(7, 0.25)],
        "the stamp reached the plugin, which refused it"
    );
    assert_eq!(
        harness
            .scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unmapped_set_param_calls,
        1
    );
}

/// The address and the body must agree. A built-in address carries a name
/// no hosted plugin answers to, and a hosted id is a number no built-in
/// parameter has — so a stamp that reaches the wrong kind of body is a
/// producer that lost track of what an effect id holds, and applying it
/// either way would move some other parameter.
#[test]
fn a_stamp_addressed_at_the_wrong_body_is_counted_unmapped() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.send(GraphCommand::AddEffect(1, knead_instance(), None));
    let (plugin, queued) = parameter_recording_plugin(true);
    harness.send(GraphCommand::AddPlugin(2, plugin, None));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 1,
        param: DeviceParamTarget::Hosted { id: 7 },
        value: 0.25,
        at_frame: 0,
    });
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 2,
        param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
        value: 5.0,
        at_frame: 0,
    });

    harness.render(4);

    assert!(
        queued.lock().expect("the parameter log").is_empty(),
        "a built-in address must not reach a hosted plugin's queue"
    );
    match &harness.scheduler.effects[0].instance {
        PluginCore::Knead(engine) => assert_eq!(
            engine.shift_semitones, 0.0,
            "a hosted id must not move a built-in parameter"
        ),
        _ => panic!("expected the knead effect"),
    }
    assert_eq!(
        harness
            .scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unmapped_set_param_calls,
        2
    );
}

/// A bypassed hosted plugin never gets a block, so nothing would drain a
/// write from its queue: the write would sit there until un-bypass, and
/// while it sits the plugin refuses its own state read and every parameter
/// poll. So the stamp is discarded outright, exactly as MIDI queued at a
/// bypassed device is — and discarding is not a refusal, so it is not
/// counted unmapped either.
#[test]
fn a_hosted_stamp_on_a_bypassed_effect_is_discarded() {
    let mut harness = Harness::new(16);
    harness.playing();
    let (plugin, queued) = parameter_recording_plugin(true);
    harness.send(GraphCommand::AddPlugin(3, plugin, None));
    harness.send(GraphCommand::SetBypass(3, true));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 3,
        param: DeviceParamTarget::Hosted { id: 7 },
        value: 0.25,
        at_frame: 6,
    });

    harness.render(4);
    harness.render(4);

    assert!(
        queued.lock().expect("the parameter log").is_empty(),
        "a stamp due while the effect is bypassed must never reach the plugin"
    );
    assert!(
        harness.scheduler.effects[0].pending_params.is_empty(),
        "the discarded stamp leaves the queue rather than banking until un-bypass"
    );
    assert_eq!(
        harness
            .scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unmapped_set_param_calls,
        0,
        "a stamp the engine discards is not a call the plugin refused"
    );
}

/// A detached effect is handed no block either: no chain claims it, so no
/// path reaches it at all. A stamp queued on the plugin
/// there would never drain — and unlike bypass, nothing has to end that
/// state, so the plugin's state read and its parameter polls would stay
/// refused for the rest of the instance's life.
#[test]
fn a_hosted_stamp_on_a_detached_effect_is_discarded() {
    let mut harness = Harness::new(16);
    harness.playing();
    let (plugin, queued) = parameter_recording_plugin(true);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddPlugin(3, plugin, None));
    harness.send(insert_track_device(1, effect(3), 0));
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 3,
        param: DeviceParamTarget::Hosted { id: 7 },
        value: 0.25,
        at_frame: 6,
    });
    harness.send(GraphCommand::RemoveTrack(1));
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached
    );

    harness.render(4);
    harness.render(4);

    assert!(
        queued.lock().expect("the parameter log").is_empty(),
        "a stamp due while the effect runs nowhere must never reach the plugin"
    );
    assert!(
        harness.scheduler.effects[0].pending_params.is_empty(),
        "the discarded stamp leaves the queue rather than banking until the \
         effect is placed again"
    );
    assert_eq!(
        harness
            .scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unmapped_set_param_calls,
        0,
        "a stamp the engine discards is not a call the plugin refused"
    );
}
