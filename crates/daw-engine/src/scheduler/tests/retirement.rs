//! Scheduler tests for this subject.

// @generated-imports-begin
use std::sync::mpsc;
use std::thread;

use rtrb::RingBuffer;

use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::engine::AudioScheduler;
use crate::scheduler::midi_fx_kind::MidiFxKind;
use crate::scheduler::tests::support::*;
// @generated-imports-end

fn reclaim_on_background_thread(retired: RetiredGraphObjects) -> thread::ThreadId {
    thread::spawn(move || {
        let thread_id = thread::current().id();
        drop(retired);
        thread_id
    })
    .join()
    .unwrap()
}

#[test]
fn add_hosted_plugin_registers_the_instance_detached() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();

    assert!(command_tx
        .push(GraphCommand::AddHostedPlugin(
            42,
            Box::new(FakeNativePlugin { value: 0.25 }),
            MidiNoteStore::new(),
        ))
        .is_ok());
    scheduler.update_graph();

    assert_eq!(scheduler.effects.len(), 1);
    assert_eq!(scheduler.effects[0].id, 42);
    assert_eq!(scheduler.effects[0].placement, EffectPlacement::Detached);
    assert_eq!(scheduler.effects[0].home, EffectPlacement::Detached);

    // The master insert chain runs over zeroed scratch and is the whole
    // mix, so a hosted instance no strip claims must not be reached there.
    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    scheduler.process_block(&mut left, &mut right, 4);
    assert_eq!(left, [0.0; 4]);
    assert_eq!(right, [0.0; 4]);
}

#[test]
fn remove_plugin_retires_the_instance_off_the_callback_thread() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();

    command_tx
        .push(GraphCommand::AddHostedPlugin(
            42,
            Box::new(FakeNativePlugin { value: 0.25 }),
            MidiNoteStore::new(),
        ))
        .unwrap();
    scheduler.update_graph();

    command_tx.push(GraphCommand::RemovePlugin(42)).unwrap();
    scheduler.update_graph();

    assert!(scheduler.effects.is_empty());
    let retired = retired_rx.pop().expect("the plugin retirement");
    assert!(retired.effect.is_some());
}

#[test]
fn saturated_queue_reserves_shutdown_retirement_off_the_callback_thread() {
    let (mut command_tx, command_rx) = RingBuffer::new(16);
    let (retired_tx, mut retired_rx) = RingBuffer::new(2);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
    scheduler.retain_command_consumer = true;
    let (dropped_tx, dropped_rx) = mpsc::channel();
    for id in [41, 42, 43] {
        push_drop_tracking_plugin(&mut command_tx, id, &dropped_tx, id != 41);
    }
    scheduler.update_graph();
    command_tx
        .push(GraphCommand::AddMidiFx(
            43,
            MidiFxKind::VelocityScaler.build(),
        ))
        .unwrap();
    command_tx.push(GraphCommand::RemoveMidiFx(43, 0)).unwrap();
    for id in [41, 42] {
        command_tx.push(GraphCommand::RemovePlugin(id)).unwrap();
    }
    push_drop_tracking_plugin(&mut command_tx, 44, &dropped_tx, false);
    scheduler.update_graph();
    drop(scheduler);
    push_drop_tracking_plugin(&mut command_tx, 45, &dropped_tx, false);
    drop(command_tx);
    assert_eq!(dropped_rx.try_recv(), Err(mpsc::TryRecvError::Empty));
    let live_reclaimer =
        reclaim_on_background_thread(retired_rx.pop().expect("live retirement"));
    let shutdown_reclaimer =
        reclaim_on_background_thread(retired_rx.pop().expect("shutdown retirement"));
    for _ in 0..5 {
        let thread_id = dropped_rx.recv().unwrap();
        assert!(thread_id == live_reclaimer || thread_id == shutdown_reclaimer);
    }
}

#[test]
fn add_plugin_with_a_colliding_id_is_rejected_and_does_not_duplicate_the_effect() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddEffect(7, knead_instance(), None))
        .unwrap();
    scheduler.update_graph();
    assert_eq!(scheduler.effects.len(), 1);

    let (dropped_tx, _dropped_rx) = mpsc::channel();
    push_drop_tracking_plugin(&mut command_tx, 7, &dropped_tx, false);
    scheduler.update_graph();

    // The colliding plugin must not create a second entry sharing id 7 —
    // that second entry is exactly what would let SetParam/SetBypass/
    // SendMidiNote misroute to whichever one `.find` reaches first.
    assert_eq!(scheduler.effects.len(), 1);
    match &scheduler.effects[0].instance {
        PluginCore::Knead(_) => {}
        _ => panic!("existing effect must not be displaced"),
    }
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .effect_id_collisions,
        1
    );
}

#[test]
fn add_hosted_plugin_with_a_colliding_id_retires_the_instance_without_inserting() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddEffect(7, knead_instance(), None))
        .unwrap();
    scheduler.update_graph();

    command_tx
        .push(GraphCommand::AddHostedPlugin(
            7,
            Box::new(FakeNativePlugin { value: 0.25 }),
            MidiNoteStore::new(),
        ))
        .unwrap();
    scheduler.update_graph();

    assert_eq!(scheduler.effects.len(), 1);
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .effect_id_collisions,
        1
    );
    let retired = retired_rx.pop().expect("the rejected plugin");
    assert!(retired.effect.is_some());
}
