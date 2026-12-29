//! Scheduler tests for this subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use assert_no_alloc::assert_no_alloc;
use rtrb::RingBuffer;

use crate::midi::note_store::MidiNoteStore;
use crate::midi::note_store::TimedMidiNote;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::effects::table::EFFECT_TABLE_CAPACITY;
use crate::scheduler::engine::AudioScheduler;
use crate::scheduler::tests::support::*;
use crate::timeline::ChainEntry;
use crate::timeline::DeviceKind;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
use crate::timeline::TimelineTrack;
// @generated-imports-end

use super::DetachedDrainProbe;

/// Every arm of the input bus, on the callback, under the guard:
/// admission, refusal, delivery to a native consumer, the underrun
/// count, the prune a removal performs, and the drop that follows when
/// the ids left on the bus resolve to nothing.
#[test]
fn the_capture_bus_registers_delivers_and_prunes_without_allocating() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    let tap = Arc::new(CaptureTap::default());
    command_tx
        .push(GraphCommand::AddPlugin(
            TAP_CONSUMER_ID,
            capture_tap_plugin(&tap),
            None,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(TAP_CONSUMER_ID))
        .unwrap();
    // A second id the graph does not hold, so the drop arm runs once
    // the plugin leaves; a third the reserve refuses.
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(TAP_CONSUMER_ID + 1))
        .unwrap();
    command_tx
        .push(GraphCommand::RegisterCaptureConsumer(TAP_CONSUMER_ID + 2))
        .unwrap();
    let audio = [0.5; 8];
    let silence = [0.0; 8];

    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.deliver_capture(capture_block(&audio, &audio, true));
        scheduler.deliver_capture(capture_block(&silence, &silence, false));
    });

    command_tx
        .push(GraphCommand::RemovePlugin(TAP_CONSUMER_ID))
        .unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.deliver_capture(capture_block(&audio, &audio, true));
    });
    while retired_rx.pop().is_ok() {}

    let diagnostics = scheduler.midi_rt_diagnostics.snapshot();
    assert_eq!(tap.blocks.load(Ordering::Relaxed), 2);
    assert_eq!(diagnostics.capture_consumer_refusals, 1);
    assert_eq!(diagnostics.capture_input_underruns, 1);
    assert_eq!(diagnostics.capture_blocks_dropped, 1);
}

/// The discard pass runs inside the deadline, so its scratch is
/// reserved at construction and only sliced per block: a pair
/// allocated per callback would be exactly the heap traffic ADR 0020
/// keeps off the callback. The reservation is `MAX_CALLBACK_FRAMES`,
/// the ceiling the callback clamps its ask to, so a full-size block
/// slices the same buffer and never grows it. This renders 8 frames;
/// what it proves is that neither the pass nor the bypass edge that
/// puts a slot into its work set takes the heap.
#[test]
fn the_discard_pass_hands_a_detached_then_a_bypassed_body_a_block_without_allocating() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    let calls = Arc::new(AtomicUsize::new(0));
    let midi_events = Arc::new(AtomicUsize::new(0));
    // Built, boxed and pushed control-side; the store with it.
    command_tx
        .push(GraphCommand::AddHostedPlugin(
            7,
            Box::new(DetachedDrainProbe {
                calls: Arc::clone(&calls),
                midi_events: Arc::clone(&midi_events),
            }),
            MidiNoteStore::new(),
        ))
        .unwrap();
    let mut left = [0.0; 8];
    let mut right = [0.0; 8];

    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 8);
    });

    // The guarded callback did the work: the body ran and its block
    // never reached the pair the callback rendered into.
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(left, [0.0; 8]);
    assert_eq!(right, [0.0; 8]);

    // Spliced onto a strip, the drain is the chain's — until a bypass
    // takes the device out of that chain's pass, which hands it back
    // to the discard pass. Both the membership write and the block it
    // then owes land on the callback, so both are guarded. The splice
    // itself is control-side setup, applied outside the guard.
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    command_tx
        .push(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry: ChainEntry {
                effect_id: 7,
                kind: DeviceKind::Effect,
            },
            index: 0,
            hold: None,
        })
        .unwrap();
    scheduler.update_graph();
    scheduler.process_block(&mut left, &mut right, 8);
    let calls_on_the_chain = calls.load(Ordering::Relaxed);

    // Cleared of what the un-bypassed pass just wrote, so the pair
    // below reports this block alone.
    left = [0.0; 8];
    right = [0.0; 8];
    command_tx.push(GraphCommand::SetBypass(7, true)).unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 8);
    });

    assert_eq!(
        calls.load(Ordering::Relaxed),
        calls_on_the_chain + 1,
        "the bypassed body is handed its block by the guarded pass"
    );
    assert_eq!(
        left, [0.0; 8],
        "a bypassed strip carrying no clip is silent"
    );
    assert_eq!(right, [0.0; 8]);
}

/// A live channel message is queued at the block head and the pedal it
/// presses is noted as the player's, all on the callback: the buffer
/// and the pedal bits are inline, so neither the drain arm nor the
/// block that delivers them may take the heap. The counts say the
/// guarded pass really carried both messages to the body and noted the
/// pedal: the guarded stop that follows lifts nothing under it.
#[test]
fn a_live_channel_message_reaches_a_chained_body_without_allocating() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    let calls = Arc::new(AtomicUsize::new(0));
    let midi_events = Arc::new(AtomicUsize::new(0));
    command_tx
        .push(GraphCommand::AddHostedPlugin(
            7,
            Box::new(DetachedDrainProbe {
                calls: Arc::clone(&calls),
                midi_events: Arc::clone(&midi_events),
            }),
            MidiNoteStore::new(),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    command_tx
        .push(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry: ChainEntry {
                effect_id: 7,
                kind: DeviceKind::Effect,
            },
            index: 0,
            hold: None,
        })
        .unwrap();
    command_tx
        .push(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }))
        .unwrap();
    // A stored sustain press for the stop below to owe a lift.
    command_tx
        .push(GraphCommand::ScheduleMidiNotes {
            plugin_id: 7,
            notes: vec![TimedMidiNote {
                at_frame: 2,
                event: MidiNoteEvent::channel_message(
                    0,
                    MidiChannelMessage::ControlChange {
                        controller: 64,
                        value: 127,
                    },
                ),
            }]
            .into(),
        })
        .unwrap();
    scheduler.update_graph();
    let mut left = [0.0; 8];
    let mut right = [0.0; 8];
    scheduler.process_block(&mut left, &mut right, 8);
    let delivered_before = midi_events.load(Ordering::Relaxed);
    assert_eq!(delivered_before, 1, "the stored press reached the body");

    command_tx
        .push(GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent::channel_message(
                0,
                MidiChannelMessage::ControlChange {
                    controller: 64,
                    value: 127,
                },
            ),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent::channel_message(
                1,
                MidiChannelMessage::PitchBend { value: 9_000 },
            ),
        ))
        .unwrap();
    // A chase banked in the same drain: banked, superseded-checked
    // and flushed behind the live messages without the heap.
    command_tx
        .push(GraphCommand::ChaseMidi(
            7,
            MidiNoteEvent::channel_message(
                2,
                MidiChannelMessage::ControlChange {
                    controller: 1,
                    value: 100,
                },
            ),
        ))
        .unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 8);
    });

    assert_eq!(
        midi_events.load(Ordering::Relaxed) - delivered_before,
        3,
        "the guarded pass handed the body both messages and the chase"
    );

    // The pedal the guarded pass delivered is the player's, so a stop
    // spares the stored press under it: the guarded stop block hands
    // the body nothing.
    let delivered_before_stop = midi_events.load(Ordering::Relaxed);
    command_tx
        .push(GraphCommand::SetTransport(TransportState::default()))
        .unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 8);
    });

    assert_eq!(
        midi_events.load(Ordering::Relaxed),
        delivered_before_stop,
        "no lift reaches a pedal the player holds"
    );
}

#[test]
fn swap_removed_tail_relocates_both_work_sets_before_they_process_without_allocating() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    let received_event_count = Arc::new(AtomicUsize::new(0));
    let received_channel_sum = Arc::new(AtomicUsize::new(0));
    command_tx
        .push(GraphCommand::AddEffect(1, knead_instance(), None))
        .unwrap();
    command_tx
        .push(GraphCommand::AddPlugin(
            2,
            Box::new(MidiRecordingPlugin {
                received_event_count: Arc::clone(&received_event_count),
                received_channel_sum: Arc::clone(&received_channel_sum),
            }),
            None,
        ))
        .unwrap();
    scheduler.update_graph();
    command_tx
        .push(GraphCommand::AutomateDeviceParam {
            effect_id: 2,
            param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
            value: 3.0,
            at_frame: 0,
        })
        .unwrap();
    command_tx
        .push(GraphCommand::SendMidiNote(
            2,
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
            },
        ))
        .unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    // Remove the front while the tail is in both compact work sets.
    // Neither queue may be consumed before swap-remove relocates it.
    command_tx.push(GraphCommand::RemovePlugin(1)).unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
    });
    assert_eq!(scheduler.effect_index.lookup(2), Some(0));
    assert_eq!(scheduler.effects[0].id, 2);
    assert_eq!(scheduler.parameter_work.positions[0], 1);
    assert_eq!(scheduler.pending_midi_work.positions[0], 1);
    assert_eq!(scheduler.parameter_work.positions[1], 0);
    assert_eq!(scheduler.pending_midi_work.positions[1], 0);

    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    assert_no_alloc(|| {
        scheduler.process_block(&mut left, &mut right, 4);
    });
    assert_eq!(received_event_count.load(Ordering::Relaxed), 1);
    assert_eq!(received_channel_sum.load(Ordering::Relaxed), 0);
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unmapped_set_param_calls,
        1
    );
    assert_eq!(scheduler.parameter_work.positions[0], 0);
    assert_eq!(scheduler.pending_midi_work.positions[0], 0);
}

#[test]
fn add_effect_and_add_detached_effect_install_the_carried_instance_without_allocating() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    // Built and pushed control-side: these allocations are the ones
    // the issue moved off the callback.
    command_tx
        .push(GraphCommand::AddEffect(7, knead_instance(), None))
        .unwrap();
    command_tx
        .push(GraphCommand::AddDetachedEffect(8, knead_instance(), None))
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    // The guarded drain did real work: both ids are live, each as the
    // Knead built-in at its own placement, and nothing was retired.
    assert_eq!(scheduler.effects.len(), 2);
    assert_eq!(scheduler.effects[0].id, 7);
    assert_eq!(scheduler.effects[0].placement, EffectPlacement::MasterChain);
    assert_eq!(scheduler.effects[1].id, 8);
    assert_eq!(scheduler.effects[1].placement, EffectPlacement::Detached);
    assert!(matches!(
        scheduler.effects[0].instance,
        PluginCore::Knead(_)
    ));
    assert!(matches!(
        scheduler.effects[1].instance,
        PluginCore::Knead(_)
    ));
}

#[test]
fn a_refused_builtin_add_hands_its_carried_instance_off_without_allocating() {
    // Id collision: the instance exists from the control-side push,
    // so the refusal must retire it — dropping it on the apply would
    // free the engine's buffers inside the deadline.
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddEffect(7, knead_instance(), None))
        .unwrap();
    scheduler.update_graph();
    command_tx
        .push(GraphCommand::AddEffect(7, knead_instance(), None))
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    assert_eq!(
        scheduler.effects.len(),
        1,
        "the live effect must not be displaced by the refused one"
    );
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .effect_id_collisions,
        1
    );
    let retired = retired_rx
        .pop()
        .expect("the refused built-in must hand its carried instance off");
    assert!(retired.effect.is_some());
    drop(retired);

    // Capacity: a table filled outside the guard refuses one more
    // built-in inside it, retiring the carried instance. The filler
    // is `AddPlugin` so the fill itself stays cheap; what the table
    // holds is invisible to the ceiling being hit.
    let (mut command_tx, command_rx) = RingBuffer::new(EFFECT_TABLE_CAPACITY + 8);
    let (retired_tx, mut retired_rx) = RingBuffer::new(EFFECT_TABLE_CAPACITY + 8);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
    for id in 0..EFFECT_TABLE_CAPACITY {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
    }
    scheduler.update_graph();
    assert_eq!(scheduler.effects.len(), EFFECT_TABLE_CAPACITY);
    command_tx
        .push(GraphCommand::AddEffect(
            EFFECT_TABLE_CAPACITY,
            knead_instance(),
            None,
        ))
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    assert_eq!(scheduler.effects.len(), EFFECT_TABLE_CAPACITY);
    assert_eq!(scheduler.timeline().diagnostics().capacity_refusals, 1);
    let retired = retired_rx
        .pop()
        .expect("the refused built-in must hand its carried instance off");
    assert!(retired.effect.is_some());
}
