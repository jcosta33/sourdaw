//! Host transport and MIDI event conversion and delivery.

use super::support::*;
use super::*;

#[test]
fn host_transport_carries_every_field_a_tempo_synced_plugin_reads() {
    let engine_transport = TransportState {
        tempo: 174.0,
        time_sig_num: 5,
        time_sig_denom: 4,
        is_playing: true,
        song_pos_beats: 12.25,
        song_pos_seconds: 4.5,
    };

    let plugin_transport = host_transport_from(&engine_transport);

    assert_eq!(
        plugin_transport,
        HostTransport {
            tempo: 174.0,
            time_sig_num: 5,
            time_sig_denom: 4,
            is_playing: true,
            song_pos_beats: 12.25,
            song_pos_seconds: 4.5,
        }
    );
}

#[test]
fn host_transport_keeps_a_parked_playhead_parked() {
    let engine_transport = TransportState {
        is_playing: false,
        song_pos_beats: 8.0,
        ..TransportState::default()
    };

    let plugin_transport = host_transport_from(&engine_transport);

    assert!(
        !plugin_transport.is_playing,
        "a stopped transport must not read as rolling to the plugin"
    );
    assert_eq!(plugin_transport.song_pos_beats, 8.0);
}

/// A channel message the engine delivers reaches the plugin as that same
/// message, on its channel and at its sample, never as a key.
#[test]
fn a_delivered_channel_message_reaches_the_plugin_as_that_message() {
    for (engine, host) in [
        (
            MidiChannelMessage::ControlChange {
                controller: 64,
                value: 127,
            },
            HostMidiMessage::ControlChange {
                controller: 64,
                value: 127,
            },
        ),
        (
            MidiChannelMessage::PitchBend { value: 9000 },
            HostMidiMessage::PitchBend { value: 9000 },
        ),
        (
            MidiChannelMessage::ChannelPressure { value: 41 },
            HostMidiMessage::ChannelPressure { value: 41 },
        ),
    ] {
        let mut event = MidiNoteEvent::channel_message(5, engine);
        event.frame_offset = 23;

        let handed = host_midi_event(&event);

        assert_eq!(
            (handed.channel, handed.frame_offset, handed.message),
            (5, 23, host)
        );
    }
}

/// The bridge packs the engine's events into the host's own event type on
/// the audio thread, and every field has to survive that packing. A frame
/// offset lost there sounds the note on the block boundary rather than on
/// the frame it was written for — timing jitter of up to a whole buffer —
/// and a velocity, channel or note-on flag crossed with another field is a
/// note at the wrong loudness, on the wrong part, or never released.
#[test]
fn process_with_events_carries_each_notes_frame_offset_into_the_host_event() {
    const FRAMES: usize = 64;

    let (mut slot, notes) = recording_slot();
    let mut left = [0.0f32; FRAMES];
    let mut right = [0.0f32; FRAMES];
    slot.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        &[
            engine_note(60, 100, 0, true, 0),
            engine_note(64, 33, 5, true, 17),
            engine_note(67, 0, 9, false, 63),
        ],
        &TransportState::default(),
    );

    assert_eq!(
        *notes.lock().expect("the note log"),
        vec![
            (60, 100, 0, true, 0),
            (64, 33, 5, true, 17),
            (67, 0, 9, false, 63),
        ]
    );
}

/// The engine hands over one fixed buffer of events per block, and the
/// bridge's packing array is the far side of it. Sized under that buffer
/// the packing drops the block's tail — the notes latest inside it —
/// silently, so a dense passage loses its end rather than reporting
/// anything.
#[test]
fn a_full_engine_block_of_midi_events_reaches_the_host_intact() {
    const FRAMES: usize = 256;

    let (mut slot, notes) = recording_slot();
    let scheduled: Vec<MidiNoteEvent> = (0..MIDI_EVENT_BUFFER_CAPACITY)
        .map(|index| engine_note(60, 100, 0, true, index as u32))
        .collect();

    let mut left = [0.0f32; FRAMES];
    let mut right = [0.0f32; FRAMES];
    slot.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        &scheduled,
        &TransportState::default(),
    );

    let received = notes.lock().expect("the note log");
    assert_eq!(received.len(), MIDI_EVENT_BUFFER_CAPACITY);
    let offsets: Vec<u32> = received.iter().map(|note| note.4).collect();
    assert_eq!(
        offsets,
        (0..MIDI_EVENT_BUFFER_CAPACITY as u32).collect::<Vec<u32>>()
    );
}

// ── The adapter consumes everything the scheduler hands it ─────────────
//
// The scheduler clears the buffer it hands over the moment the dispatch
// returns, so this slot is the only place an accepted-but-undelivered
// event can survive in. #3654 was a silent truncation here; these tests
// are what fails if the delivery path ever drops an event again.

/// The issue's own sequence: 64 note-ons and the first key's note-off in
/// one callback window, through the engine's buffer and the real adapter
/// to a capturing runtime. All 65 must reach the plugin on that block —
/// the off last of all — and a second, empty block must add nothing,
/// because nothing was left queued anywhere.
#[test]
fn the_65_event_callback_sequence_reaches_the_host_and_releases_key_0() {
    const FRAMES: usize = 256;

    let (mut slot, notes) = recording_slot();

    let mut block = MidiEventBuffer::new();
    for key in 0..64u8 {
        assert!(block.try_push(engine_note(key, 100, 0, true, 0)));
    }
    assert!(block.try_push(engine_note(0, 0, 0, false, 64)));
    assert_eq!(block.len(), 65, "the whole sequence fits one buffer");

    let mut left = [0.0f32; FRAMES];
    let mut right = [0.0f32; FRAMES];
    slot.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        block.as_slice(),
        &TransportState::default(),
    );

    let delivered = notes.lock().expect("the note log");
    assert_eq!(
        delivered.len(),
        65,
        "every event the buffer accepted reaches the plugin on its own block"
    );
    assert_eq!(
        delivered.last(),
        Some(&(0, 0, 0, false, 64)),
        "key 0's note-off is delivered, so the key does not stick"
    );

    drop(delivered);
    let mut empty_left = [0.0f32; FRAMES];
    let mut empty_right = [0.0f32; FRAMES];
    slot.process_with_events(
        &mut empty_left,
        &mut empty_right,
        FRAMES,
        &[],
        &TransportState::default(),
    );
    assert_eq!(
        notes.lock().expect("the note log").len(),
        65,
        "a second empty block delivers nothing new: nothing was held back"
    );
}

/// One engine buffer's worth of events is the dispatch the scheduler can
/// produce, at every size its boundaries name. A truncation at any count
/// under the buffer's capacity fails a run of this loop.
#[test]
fn every_engine_buffer_capacity_boundary_reaches_the_host() {
    const FRAMES: usize = 256;

    for boundary in [64usize, 65, MIDI_EVENT_BUFFER_CAPACITY] {
        let (mut slot, notes) = recording_slot();

        let mut block = MidiEventBuffer::new();
        for index in 0..boundary {
            assert!(block.try_push(engine_note(60, 100, 0, true, index as u32)));
        }

        let mut left = [0.0f32; FRAMES];
        let mut right = [0.0f32; FRAMES];
        slot.process_with_events(
            &mut left,
            &mut right,
            FRAMES,
            block.as_slice(),
            &TransportState::default(),
        );

        assert_eq!(
            notes.lock().expect("the note log").len(),
            boundary,
            "all {boundary} events of a full buffer reach the plugin intact"
        );
    }
}

/// The overflow policy is drain-in-chunks, observable: a dispatch longer
/// than one block's delivery scratch delivers a full block's worth, keeps
/// the tail, and the next block hands the tail over first. Nothing is
/// dropped and order is preserved. Identity is carried by velocity here,
/// because an event that had to wait for a later block is re-stamped to
/// that block's head — its original frame offset named a sample inside a
/// block that no longer exists.
#[test]
fn a_dispatch_longer_than_one_block_drains_in_chunks_across_blocks() {
    const FRAMES: usize = 256;
    const DISPATCH_LEN: usize = MIDI_EVENT_BUFFER_CAPACITY + 3;

    let (mut slot, notes) = recording_slot();
    let dispatch: Vec<MidiNoteEvent> = (0..DISPATCH_LEN)
        .map(|index| engine_note(60, (index + 1) as u8, 0, true, index as u32))
        .collect();

    let mut left = [0.0f32; FRAMES];
    let mut right = [0.0f32; FRAMES];
    slot.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        &dispatch,
        &TransportState::default(),
    );
    slot.process_with_events(
        &mut left,
        &mut right,
        FRAMES,
        &[],
        &TransportState::default(),
    );

    let received = notes.lock().expect("the note log");
    assert_eq!(received.len(), DISPATCH_LEN, "nothing is dropped");
    let identities: Vec<u8> = received.iter().map(|note| note.1).collect();
    let expected: Vec<u8> = (1..=DISPATCH_LEN as u8).collect();
    assert_eq!(
        identities, expected,
        "the tail is delivered on the next block, in order"
    );
    assert!(
        received[..MIDI_EVENT_BUFFER_CAPACITY]
            .iter()
            .enumerate()
            .all(|(index, note)| note.4 == index as u32),
        "events delivered inside their own block keep their frame offsets"
    );
    assert!(
        received[MIDI_EVENT_BUFFER_CAPACITY..]
            .iter()
            .all(|note| note.4 == 0),
        "a retained event is re-stamped to the head of the block that delivers it"
    );
}
