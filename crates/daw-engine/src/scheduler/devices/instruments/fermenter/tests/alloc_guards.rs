//! Tests for the owned built-in body.

// @generated-imports-begin
use assert_no_alloc::assert_no_alloc;
use rtrb::RingBuffer;

use crate::midi::note_store::MidiNoteStore;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::ChainEntry;
use crate::timeline::DeviceKind;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// The Fermenter's telemetry publish rides the render callback: a
/// completed window writes its atomics after the instrument renders,
/// inside the same deadline. Drive a sounding note first, then guard a
/// callback long enough to complete windows and publish.
#[test]
fn fermenter_telemetry_publish_is_allocation_free_on_the_render_path() {
    const EFFECT_ID: usize = 7;
    const RATE: f32 = 48_000.0;
    const BLOCK: usize = 256;

    let (mut command_tx, command_rx) = RingBuffer::new(64);
    let (retired_tx, _retired_rx) = RingBuffer::new(64);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, RATE);
    let core = PluginCore::fermenter_with_patch(RATE, &[]);
    let telemetry = core
        .fermenter_telemetry()
        .expect("a fermenter core publishes a telemetry channel");
    let entry = ChainEntry {
        effect_id: EFFECT_ID,
        kind: DeviceKind::Generator,
    };
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddDetachedEffect(
            EFFECT_ID,
            core,
            Some(MidiNoteStore::new()),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry,
            index: 0,
            hold: entry.input_hold(),
        })
        .unwrap();
    command_tx
        .push(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }))
        .unwrap();
    scheduler.update_graph();

    let mut left = vec![0.0_f32; BLOCK];
    let mut right = vec![0.0_f32; BLOCK];
    command_tx
        .push(GraphCommand::SendMidiNote(
            EFFECT_ID,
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
    scheduler.process_block(&mut left, &mut right, BLOCK);
    assert!(
        left.iter().any(|sample| *sample != 0.0),
        "the Fermenter never sounded, so the guard would cover no render"
    );
    assert!(
        telemetry.snapshot().active_voices > 0,
        "the Fermenter never published a voice, so the guard would cover no telemetry"
    );

    left.fill(0.0);
    right.fill(0.0);
    assert_no_alloc(|| {
        scheduler.process_block(&mut left, &mut right, BLOCK);
    });

    assert!(
        left.iter().any(|sample| *sample != 0.0),
        "the guarded callback rendered silence"
    );
    let reading = telemetry.snapshot();
    assert!(reading.active_voices > 0);
    assert!(reading.peak_l > 0.0);
}
