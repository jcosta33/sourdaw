//! Scheduler tests for this subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use rtrb::RingBuffer;

use crate::midi_fx::MidiFx;
use crate::midi_fx::MidiFxChain;
use crate::midi_fx::ProbabilityEvaluator;
use crate::midi_fx::MIDI_EVENT_BUFFER_CAPACITY;
use crate::midi_fx::MIDI_FX_CHAIN_CAPACITY;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::engine::AudioScheduler;
use crate::scheduler::midi_fx_kind::MidiFxKind;
use crate::scheduler::tests::support::*;
// @generated-imports-end

#[test]
fn probability_zero_is_gated_before_arpeggiation() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    let received_event_count = Arc::new(AtomicUsize::new(0));
    let received_channel_sum = Arc::new(AtomicUsize::new(0));

    command_tx
        .push(GraphCommand::AddPlugin(
            7,
            Box::new(MidiRecordingPlugin {
                received_event_count: Arc::clone(&received_event_count),
                received_channel_sum,
            }),
            None,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddMidiFx(7, MidiFxKind::Arpeggiator.build()))
        .unwrap();
    // The arp is silent while the transport is stopped; without this the
    // zero-event assertion would hold even with the probability gate broken.
    command_tx
        .push(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }))
        .unwrap();
    command_tx
        .push(GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent {
                note: 60,
                velocity: 100,
                channel: 0,
                is_note_on: true,
                probability_cutoff: 0,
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

    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    scheduler.process_block(&mut left, &mut right, 4);

    assert_eq!(received_event_count.load(Ordering::Relaxed), 0);
}

#[test]
fn probability_evaluator_is_inline_and_uses_no_dynamic_chain_capacity() {
    let effect = ActiveEffect::new(
        7,
        PluginCore::Native(Box::new(FakeNativePlugin { value: 0.25 })),
    );

    assert_eq!(std::mem::size_of::<ProbabilityEvaluator>(), 0);
    // The chain is an inline slot table, not a heap-backed one: its whole
    // capacity stands in the effect entry itself, so an empty chain holds
    // no allocation for an install to grow into on the callback.
    assert_eq!(effect.midi_fx.len(), 0);
    assert_eq!(
        std::mem::size_of::<MidiFxChain>(),
        MIDI_FX_CHAIN_CAPACITY * std::mem::size_of::<Option<Box<dyn MidiFx>>>()
    );
}

#[test]
fn send_midi_note_drops_newest_events_after_fixed_capacity() {
    let midi_capacity = MIDI_EVENT_BUFFER_CAPACITY;
    let (mut command_tx, command_rx) = RingBuffer::new(256);
    let (retired_tx, _retired_rx) = RingBuffer::new(256);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
    let received_event_count = Arc::new(AtomicUsize::new(0));
    let received_channel_sum = Arc::new(AtomicUsize::new(0));

    command_tx
        .push(GraphCommand::AddPlugin(
            7,
            Box::new(MidiRecordingPlugin {
                received_event_count: Arc::clone(&received_event_count),
                received_channel_sum: Arc::clone(&received_channel_sum),
            }),
            None,
        ))
        .unwrap();

    for channel in 0..=midi_capacity {
        command_tx
            .push(GraphCommand::SendMidiNote(
                7,
                MidiNoteEvent {
                    note: 60,
                    velocity: 100,
                    channel: channel as i16,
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
    }

    scheduler.update_graph();

    assert_eq!(scheduler.effects[0].pending_midi.capacity(), midi_capacity);
    assert_eq!(scheduler.effects[0].pending_midi.len(), midi_capacity);

    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    scheduler.process_block(&mut left, &mut right, 4);

    assert_eq!(received_event_count.load(Ordering::Relaxed), midi_capacity);
    assert_eq!(
        received_channel_sum.load(Ordering::Relaxed),
        (midi_capacity - 1) * midi_capacity / 2
    );
    assert!(scheduler.effects[0].pending_midi.is_empty());
}
