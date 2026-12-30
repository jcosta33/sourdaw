//! Scheduler tests for this subject.

// @generated-imports-begin
use rtrb::RingBuffer;

use crate::midi::note_store::MidiNoteStore;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::effects::table::IdSlotIndex;
use crate::scheduler::engine::AudioScheduler;
use crate::scheduler::engine::RtWorkCounters;
use crate::scheduler::tests::support::*;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
// @generated-imports-end

#[test]
fn id_slot_index_deletion_prunes_shared_radix_paths_without_losing_survivors() {
    let mut index = IdSlotIndex::reserved(256);
    let shared_prefix = usize::MAX << 8;
    let ids: Vec<_> = (0..128).map(|suffix| shared_prefix | suffix).collect();
    for (slot, id) in ids.iter().copied().enumerate() {
        assert!(index.insert(id, slot + 1_000));
    }
    let allocated = index.nodes.len();

    for ordinal in (0..64).step_by(2) {
        assert_eq!(index.delete(ids[ordinal]), Some(ordinal + 1_000));
    }
    for (ordinal, id) in ids.iter().copied().enumerate().skip(64).take(64) {
        assert_eq!(index.delete(id), Some(ordinal + 1_000));
    }
    assert!(
        index.last_delete_steps <= 2 * usize::BITS as usize,
        "deletion must stay within the fixed radix walk; observed {} steps",
        index.last_delete_steps
    );

    for (ordinal, id) in ids.iter().copied().enumerate() {
        let expected = if (ordinal < 64 && ordinal % 2 == 0) || ordinal >= 64 {
            None
        } else {
            Some(ordinal + 1_000)
        };
        assert_eq!(
            index.lookup(id),
            expected,
            "shared-prefix id {id:#x} must retain its own mapping across churn"
        );
    }

    // Refill a fully removed shared-prefix branch. This would grow the node
    // store if deletion left dead paths behind; it also makes every
    // surviving mapping contend with reused radix nodes.
    for (ordinal, id) in ids.iter().copied().enumerate().skip(64).take(64) {
        assert!(index.insert(id, ordinal + 1_000));
    }
    assert_eq!(
        index.nodes.len(),
        allocated,
        "pruned shared-prefix paths must be reused instead of growing under churn"
    );
    for (ordinal, id) in ids.into_iter().enumerate() {
        let expected = if ordinal < 64 && ordinal % 2 == 0 {
            None
        } else {
            Some(ordinal + 1_000)
        };
        assert_eq!(
            index.lookup(id),
            expected,
            "removed ids must stay absent and every survivor must retain its original slot"
        );
    }
}

#[test]
fn sparse_process_block_visits_only_active_parameter_and_master_work() {
    let population = 1_024;
    let (mut command_tx, command_rx) = RingBuffer::new(population + 8);
    let (retired_tx, _retired_rx) = RingBuffer::new(population + 8);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
    for id in 0..population {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
    }
    scheduler.update_graph();
    for id in 0..population {
        scheduler.place_effect(id, EffectPlacement::Detached);
    }

    scheduler.reset_rt_work_counters();
    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    scheduler.process_block(&mut left, &mut right, 4);

    assert_eq!(
        scheduler.rt_work_counters(),
        RtWorkCounters::default(),
        "an idle table must not become callback work"
    );
}

#[test]
fn sparse_device_parameter_work_visits_only_the_queued_effect_and_releases_its_slot() {
    let population = 1_024;
    let (mut command_tx, command_rx) = RingBuffer::new(population + 8);
    let (retired_tx, _retired_rx) = RingBuffer::new(population + 8);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
    command_tx
        .push(GraphCommand::AddEffect(0, knead_instance(), None))
        .unwrap();
    for id in 1..population {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
    }
    scheduler.update_graph();
    for id in 1..population {
        scheduler.place_effect(id, EffectPlacement::Detached);
    }
    command_tx
        .push(GraphCommand::AutomateDeviceParam {
            effect_id: 0,
            param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
            value: 7.0,
            at_frame: 0,
        })
        .unwrap();
    scheduler.update_graph();

    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    scheduler.reset_rt_work_counters();
    scheduler.process_block(&mut left, &mut right, 4);
    assert_eq!(
        scheduler.rt_work_counters(),
        RtWorkCounters {
            parameter_table_visits: 1,
            master_table_visits: 1,
            pending_midi_work_visits: 0,
        }
    );

    scheduler.reset_rt_work_counters();
    scheduler.process_block(&mut left, &mut right, 4);
    assert_eq!(
        scheduler.rt_work_counters(),
        RtWorkCounters {
            parameter_table_visits: 0,
            master_table_visits: 1,
            pending_midi_work_visits: 0,
        },
        "an empty parameter queue must leave the compact work set"
    );
}

#[test]
fn sparse_pending_midi_cleanup_visits_only_its_work_set() {
    let population = 1_024;
    let (mut command_tx, command_rx) = RingBuffer::new(population + 8);
    let (retired_tx, _retired_rx) = RingBuffer::new(population + 8);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
    for id in 0..population {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
    }
    scheduler.update_graph();
    for id in 0..population {
        scheduler.place_effect(id, EffectPlacement::Detached);
    }
    command_tx
        .push(GraphCommand::SendMidiNote(
            population - 1,
            MidiNoteEvent {
                note: 60,
                velocity: 100,
                channel: 0,
                is_note_on: true,
                probability_cutoff: crate::midi_fx::PROBABILITY_CUTOFF_RANGE,
                project_probability_seed: 0,
                clip_id_hash: 0,
                event_id_hash: 0,
                absolute_occurrence_index: 0,
                frame_offset: 0,
                articulation_id: None,
                message: MidiChannelMessage::Note,
                voice_id: None,
            },
        ))
        .unwrap();
    scheduler.update_graph();

    scheduler.reset_rt_work_counters();
    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    scheduler.process_block(&mut left, &mut right, 4);

    assert_eq!(
        scheduler.rt_work_counters(),
        RtWorkCounters {
            pending_midi_work_visits: 1,
            ..RtWorkCounters::default()
        },
        "the event addressed to a detached device was dropped at the door rather than queued, \
         so the compact work set only ever needed the one empty check to notice and remove it \
         — never a table walk, and never a second cleanup visit for an event that was never \
         banked"
    );
    assert!(scheduler.effects[population - 1].pending_midi.is_empty());
    assert_eq!(scheduler.pending_midi_work.positions[population - 1], 0);
}

#[test]
fn master_work_preserves_explicit_order_across_place_release_remove_and_slot_move() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    for (id, plugin) in [
        (
            10,
            Box::new(AffinePlugin {
                factor: 2.0,
                offset: 1.0,
            }) as Box<dyn NativePlugin>,
        ),
        (
            30,
            Box::new(AffinePlugin {
                factor: 5.0,
                offset: 3.0,
            }) as Box<dyn NativePlugin>,
        ),
    ] {
        command_tx
            .push(GraphCommand::AddPlugin(id, plugin, None))
            .unwrap();
    }
    command_tx
        .push(GraphCommand::AddHostedPlugin(
            20,
            Box::new(AffinePlugin {
                factor: 11.0,
                offset: 7.0,
            }),
            MidiNoteStore::new(),
        ))
        .unwrap();
    scheduler.update_graph();

    let mut left = [1.0; 1];
    let mut right = [1.0; 1];
    scheduler.process_block(&mut left, &mut right, 1);
    assert_eq!(left, [18.0]);

    scheduler.place_effect(10, EffectPlacement::Track(1));
    scheduler.release_effect(10, EffectPlacement::Track(1));
    left[0] = 1.0;
    right[0] = 1.0;
    scheduler.process_block(&mut left, &mut right, 1);
    assert_eq!(
        left,
        [17.0],
        "release appends after existing master members"
    );

    command_tx.push(GraphCommand::RemovePlugin(30)).unwrap();
    scheduler.update_graph();
    left[0] = 1.0;
    right[0] = 1.0;
    scheduler.process_block(&mut left, &mut right, 1);
    assert_eq!(
        left,
        [3.0],
        "swap-moving id 10 must preserve its list position"
    );

    command_tx.push(GraphCommand::RemovePlugin(20)).unwrap();
    scheduler.update_graph();
    left[0] = 1.0;
    right[0] = 1.0;
    scheduler.process_block(&mut left, &mut right, 1);
    assert_eq!(
        left,
        [3.0],
        "removing a hosted member must not disturb id 10"
    );
    assert_eq!(
        scheduler.master_work.head, 1,
        "the remaining master member is id 10"
    );

    command_tx
        .push(GraphCommand::AddPlugin(
            40,
            Box::new(AffinePlugin {
                factor: 7.0,
                offset: 4.0,
            }),
            None,
        ))
        .unwrap();
    scheduler.update_graph();
    left[0] = 1.0;
    right[0] = 1.0;
    scheduler.process_block(&mut left, &mut right, 1);
    assert_eq!(left, [25.0], "id 40 is the tail after id 10");

    // Remove the tail itself, then render the complete surviving chain.
    // Adding another effect must reuse that vacated table and link slot
    // without leaving a stale tail endpoint behind.
    command_tx.push(GraphCommand::RemovePlugin(40)).unwrap();
    scheduler.update_graph();
    left[0] = 1.0;
    right[0] = 1.0;
    scheduler.process_block(&mut left, &mut right, 1);
    assert_eq!(left, [3.0], "only id 10 survives the tail removal");
    assert_eq!(scheduler.master_work.head, 1);
    assert_eq!(scheduler.master_work.tail, 1);
    assert_eq!(scheduler.master_work.links[0].next, 0);

    command_tx
        .push(GraphCommand::AddPlugin(
            50,
            Box::new(AffinePlugin {
                factor: 4.0,
                offset: 2.0,
            }),
            None,
        ))
        .unwrap();
    scheduler.update_graph();
    left[0] = 1.0;
    right[0] = 1.0;
    scheduler.process_block(&mut left, &mut right, 1);
    assert_eq!(left, [14.0], "the reused tail slot appends after id 10");
    assert_eq!(scheduler.master_work.head, 1);
    assert_eq!(scheduler.master_work.tail, 2);
    assert_eq!(scheduler.master_work.links[0].previous, 0);
    assert_eq!(scheduler.master_work.links[0].next, 2);
    assert!(scheduler.master_work.links[0].member);
    assert_eq!(scheduler.master_work.links[1].previous, 1);
    assert_eq!(scheduler.master_work.links[1].next, 0);
    assert!(scheduler.master_work.links[1].member);
}
