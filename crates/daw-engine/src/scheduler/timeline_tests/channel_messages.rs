//! Channel messages — control change, pitch bend, channel pressure — ride the
//! note store to a hosted instrument on the frame they were written for, are
//! never keys, and a stop lifts a pedal the store pressed.

use super::*;
use std::sync::{Arc, Mutex};

mod overflow;

/// What one channel event reached the instrument as: its timeline frame, its
/// channel, and the message.
type ReceivedMessage = (u64, i16, MidiChannelMessage, u8, bool);

/// A hosted-style instrument logging every event it is handed, messages and
/// keys alike, at the timeline frame its offset names.
struct MessageRecordingInstrument {
    processed: u64,
    received: Arc<Mutex<Vec<ReceivedMessage>>>,
}

impl NativePlugin for MessageRecordingInstrument {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], num_samples: usize) {
        self.processed += num_samples as u64;
    }

    fn process_with_events(
        &mut self,
        _left: &mut [f32],
        _right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        let mut received = self.received.lock().expect("the received message log");
        for event in midi_events {
            received.push((
                self.processed + u64::from(event.frame_offset),
                event.channel,
                event.message,
                event.note,
                event.is_note_on,
            ));
        }
        drop(received);
        self.processed += num_samples as u64;
    }

    fn name(&self) -> &str {
        "message-recording-instrument"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

fn track_with_message_recorder(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
) -> Arc<Mutex<Vec<ReceivedMessage>>> {
    track_with_constant_clip(harness, track_id, track_id + 100, 1.0, 8_192);
    let received = Arc::new(Mutex::new(Vec::with_capacity(256)));
    let instrument = Box::new(MessageRecordingInstrument {
        processed: 0,
        received: Arc::clone(&received),
    });
    insert_track_generator(harness, track_id, effect_id, instrument, 0);
    received
}

fn control(controller: u8, value: u8) -> MidiChannelMessage {
    MidiChannelMessage::ControlChange { controller, value }
}

fn timed_message(at_frame: u64, channel: i16, message: MidiChannelMessage) -> TimedMidiNote {
    TimedMidiNote {
        at_frame,
        event: MidiNoteEvent::channel_message(channel, message),
    }
}

fn timed_key(at_frame: u64, note: u8, is_note_on: bool) -> TimedMidiNote {
    let mut timed = TimedMidiNote {
        at_frame,
        event: note_on(note),
    };
    timed.event.is_note_on = is_note_on;
    timed
}

fn schedule(plugin_id: usize, entries: Vec<TimedMidiNote>) -> GraphCommand {
    GraphCommand::ScheduleMidiNotes {
        plugin_id,
        notes: entries.into(),
    }
}

fn messages(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<(u64, i16, MidiChannelMessage)> {
    received
        .lock()
        .expect("the received message log")
        .iter()
        .filter(|(_, _, message, _, _)| *message != MidiChannelMessage::Note)
        .map(|(frame, channel, message, _, _)| (*frame, *channel, *message))
        .collect()
}

fn keys(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<(u64, u8, bool)> {
    received
        .lock()
        .expect("the received message log")
        .iter()
        .filter(|(_, _, message, _, _)| *message == MidiChannelMessage::Note)
        .map(|(frame, _, _, note, is_note_on)| (*frame, *note, *is_note_on))
        .collect()
}

/// A stored controller, bend and pressure reach the instrument on their own
/// timeline frames across a block boundary, interleaved with the keys in the
/// order the producer stored them: a pedal written on a note-on's frame ahead
/// of it arrives ahead of it.
#[test]
fn stored_channel_messages_reach_the_instrument_on_their_frames_in_stored_order() {
    const BLOCK: usize = 32;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(
        7,
        vec![
            timed_message(5, 2, control(64, 127)),
            timed_key(5, 60, true),
            timed_message(31, 2, control(1, 90)),
            timed_message(33, 2, MidiChannelMessage::PitchBend { value: 12_000 }),
            timed_message(63, 2, MidiChannelMessage::ChannelPressure { value: 77 }),
        ],
    ));

    harness.render(BLOCK);
    harness.render(BLOCK);

    let log = received.lock().expect("the received message log").clone();
    assert_eq!(
        log.iter()
            .map(|(frame, _, message, _, _)| (*frame, *message))
            .collect::<Vec<_>>(),
        vec![
            (5, control(64, 127)),
            (5, MidiChannelMessage::Note),
            (31, control(1, 90)),
            (33, MidiChannelMessage::PitchBend { value: 12_000 }),
            (63, MidiChannelMessage::ChannelPressure { value: 77 }),
        ]
    );
    assert!(log
        .iter()
        .all(|(_, channel, ..)| *channel == 2 || *channel == 0));
}

/// A channel message is no key. Its key fields are zero, so a delivery that
/// read it as a note-off would release key 0 on its channel from the sounding
/// set, and the stop would then owe that sounding key nothing.
#[test]
fn a_channel_message_is_never_read_as_a_release_of_key_zero() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(
        7,
        vec![timed_key(5, 0, true), timed_message(10, 0, control(1, 64))],
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        keys(&received),
        vec![(5, 0, true), (BLOCK as u64, 0, false)],
        "the stop releases key 0, which the controller never released"
    );
}

/// A stop lifts the sustain the store pressed, after the note-offs it pays,
/// at the head of what renders next — and lifts nothing the store already
/// lifted or never pressed.
#[test]
fn a_stop_lifts_a_sustain_the_store_holds_down_after_releasing_its_notes() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(
        7,
        vec![
            timed_message(2, 0, control(64, 127)),
            timed_message(3, 1, control(64, 127)),
            timed_key(5, 60, true),
            timed_message(8, 1, control(64, 0)),
            timed_message(9, 0, control(1, 100)),
        ],
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    let log = received.lock().expect("the received message log").clone();
    let after_stop: Vec<_> = log
        .iter()
        .filter(|(frame, ..)| *frame >= BLOCK as u64)
        .map(|(frame, channel, message, note, is_note_on)| {
            (*frame, *channel, *message, *note, *is_note_on)
        })
        .collect();
    assert_eq!(
        after_stop,
        vec![
            (BLOCK as u64, 0, MidiChannelMessage::Note, 60, false),
            (BLOCK as u64, 0, control(64, 0), 0, false),
        ],
        "the note-off, then the lift of channel 0's sustain; channel 1 was lifted by the lane"
    );
    assert_eq!(
        messages(&received)
            .into_iter()
            .filter(|(_, _, message)| *message == control(1, 100))
            .count(),
        1,
        "a controller that is no pedal keeps the value it last applied"
    );
}

/// Without a transport edge or a loop wrap nothing lifts a stored pedal: a
/// plain render leaves it where the lane put it.
#[test]
fn a_stored_sustain_stays_down_while_the_transport_plays() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(2, 0, control(64, 127))]));

    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(messages(&received), vec![(2, 0, control(64, 127))]);
}

/// The live path holds the same law: `SendMidiNote` carries any
/// [`MidiNoteEvent`], and a channel message sent through it must not release
/// the live key 0 it shares a channel with, or the stop would owe that key
/// nothing.
#[test]
fn a_live_channel_message_is_never_read_as_a_release_of_key_zero() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(7, note_on(0)));
    harness.send(GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(0, control(1, 64)),
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        keys(&received),
        vec![(0, 0, true), (BLOCK as u64, 0, false)],
        "the stop releases live key 0, which the controller never released"
    );
}

/// A loop wrap leaves behind the frame a stored pedal's lift was written for,
/// as it does a stored note's note-off: pressed late in the pass with its lift
/// at the half-open loop end, the sustain would stay down through the next
/// pass, where the arrangement has it up. The seam lifts it after the
/// note-offs it pays, and leaves the pedal the player is standing on alone.
#[test]
fn a_loop_wrap_lifts_a_stored_sustain_after_releasing_its_notes_and_spares_the_players() {
    const LOOP_END: u64 = 1_024;
    const BLOCK: usize = 256;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(1, control(64, 127)),
    ));
    harness.send(schedule(
        7,
        vec![
            timed_key(896, 60, true),
            timed_message(900, 0, control(64, 127)),
            timed_message(LOOP_END, 0, control(64, 0)),
        ],
    ));

    for _ in 0..(LOOP_END as usize / BLOCK) + 1 {
        harness.render(BLOCK);
    }

    let log = received.lock().expect("the received message log").clone();
    let from_the_seam: Vec<_> = log
        .iter()
        .filter(|(frame, ..)| *frame >= LOOP_END)
        .map(|(frame, channel, message, note, is_note_on)| {
            (*frame, *channel, *message, *note, *is_note_on)
        })
        .collect();
    assert_eq!(
        from_the_seam,
        vec![
            (LOOP_END, 0, MidiChannelMessage::Note, 60, false),
            (LOOP_END, 0, control(64, 0), 0, false),
        ],
        "the note-off, then the stored sustain's lift; the player's pedal on channel 1 stays down"
    );
}

/// Live channel input is MIDI thru: it lands at the head of the block, and
/// stored playback keeps its own frames, so the last message to reach the
/// instrument wins. Neither side takes over from the other.
#[test]
fn a_live_channel_message_lands_at_the_block_head_ahead_of_a_stored_one_later_in_it() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(20, 0, control(1, 50))]));
    harness.send(GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(0, control(1, 90)),
    ));

    harness.render(BLOCK);

    assert_eq!(
        messages(&received),
        vec![(0, 0, control(1, 90)), (20, 0, control(1, 50))]
    );
}

/// The live pedal is the player's foot: a stop lifts what stored playback
/// pressed and leaves a pedal that arrived as live input down.
#[test]
fn a_stop_leaves_a_live_sustain_down() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(0, control(64, 127)),
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(messages(&received), vec![(0, 0, control(64, 127))]);
}

/// A locate pays the lift stored playback owed, and the chase that follows
/// presses the pedal again: the instrument sees the lift, then the press. The
/// chased press is stored material, so the next stop owes it a lift.
#[test]
fn a_chased_sustain_follows_the_locate_lift_and_is_owed_a_lift_by_the_next_stop() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(2, 0, control(64, 127))]));

    harness.render(BLOCK);
    harness.send(GraphCommand::SeekFrames(1_000));
    harness.render(BLOCK);
    harness.send(GraphCommand::ChaseMidi(
        7,
        MidiNoteEvent::channel_message(0, control(64, 127)),
    ));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        messages(&received)
            .into_iter()
            .map(|(_, channel, message)| (channel, message))
            .collect::<Vec<_>>(),
        vec![
            (0, control(64, 127)),
            (0, control(64, 0)),
            (0, control(64, 127)),
            (0, control(64, 0)),
        ],
        "stored press, the locate's lift, the chased press, the stop's lift"
    );
}

/// A chase is never a key: it leaves the sounding set alone.
#[test]
fn a_chased_message_is_never_read_as_a_release_of_key_zero() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(7, note_on(0)));
    harness.send(GraphCommand::ChaseMidi(
        7,
        MidiNoteEvent::channel_message(0, control(1, 64)),
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        keys(&received),
        vec![(0, 0, true), (BLOCK as u64, 0, false)]
    );
}

/// One delivery, keys and controllers in the order the instrument was handed
/// them.
#[derive(Debug, PartialEq)]
enum Delivered {
    NoteOn(u8),
    NoteOff(u8),
    Control(u8, u8),
}

fn delivered(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<Delivered> {
    received
        .lock()
        .expect("the received message log")
        .iter()
        .filter_map(|(_, _, message, note, is_note_on)| match message {
            MidiChannelMessage::Note if *is_note_on => Some(Delivered::NoteOn(*note)),
            MidiChannelMessage::Note => Some(Delivered::NoteOff(*note)),
            MidiChannelMessage::ControlChange { controller, value } => {
                Some(Delivered::Control(*controller, *value))
            }
            _ => None,
        })
        .collect()
}

/// A stored note sounding under a stored sustain, then an edge and a chase in
/// one drain: the chase lands after every note-off and lift the edge owes, so
/// the released note does not ring under the restored pedal.
fn sounding_under_a_stored_sustain(harness: &mut Harness) -> Arc<Mutex<Vec<ReceivedMessage>>> {
    const BLOCK: usize = 64;

    let received = track_with_message_recorder(harness, 1, 7);
    harness.playing();
    harness.send(schedule(
        7,
        vec![
            timed_key(2, 60, true),
            timed_message(2, 0, control(64, 127)),
        ],
    ));
    harness.render(BLOCK);
    received
}

fn chase_sustain() -> GraphCommand {
    GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(64, 127)))
}

/// A chase that reaches the engine in the very drain a locate does lands
/// after the note-off and the lift the locate owes, and stays owed a lift.
#[test]
fn a_chase_in_the_drain_of_the_locate_lands_after_the_releases_it_owes() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = sounding_under_a_stored_sustain(&mut harness);
    harness.send_in_one_drain([GraphCommand::SeekFrames(1_000), chase_sustain()]);
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::NoteOn(60),
            Delivered::Control(64, 127),
            Delivered::NoteOff(60),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "stored note and press, then the locate's note-off and lift, the chased press, the stop's lift"
    );
}

/// The same law at a stop: the chase follows the stop's releases and its press
/// stays tracked, so the next start-then-stop pays its lift.
#[test]
fn a_chase_in_the_drain_of_a_stop_lands_after_the_releases_it_owes() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = sounding_under_a_stored_sustain(&mut harness);
    harness.send_in_one_drain([
        GraphCommand::SetTransport(TransportState::default()),
        chase_sustain(),
    ]);
    harness.render(BLOCK);
    harness.playing();
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::NoteOn(60),
            Delivered::Control(64, 127),
            Delivered::NoteOff(60),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "the stop's note-off and lift, the chased press, then the lift the next stop owes it"
    );
}

fn live_control(controller: u8, value: u8) -> GraphCommand {
    GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(0, control(controller, value)),
    )
}

/// The pedal the player holds is theirs: a stored press on the same channel
/// does not make the next stop lift it, and their own lift still reaches the
/// instrument afterwards.
#[test]
fn a_stop_spares_a_pedal_the_player_holds_under_a_stored_press_and_their_lift_still_arrives() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(2, 0, control(64, 127))]));
    harness.render(BLOCK);
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 127)],
        "the stored press and the player's press; the stop lifts nothing under the player's foot"
    );

    harness.send(live_control(64, 0));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received).last(),
        Some(&Delivered::Control(64, 0)),
        "the player's own lift reaches the instrument"
    );
}

/// The same law at a loop seam.
#[test]
fn a_loop_wrap_spares_a_pedal_the_player_holds_under_a_stored_press() {
    const LOOP_END: u64 = 1_024;
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(schedule(
        7,
        vec![
            timed_key(896, 60, true),
            timed_message(900, 0, control(64, 127)),
        ],
    ));
    for _ in 0..(900 / BLOCK) + 1 {
        harness.render(BLOCK);
    }
    harness.send(live_control(64, 127));
    for _ in 0..(LOOP_END as usize / BLOCK) - (900 / BLOCK) {
        harness.render(BLOCK);
    }

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::NoteOn(60),
            Delivered::Control(64, 127),
            Delivered::Control(64, 127),
            Delivered::NoteOff(60),
        ],
        "the seam releases the note and leaves the pedal under the player's foot"
    );

    harness.send(live_control(64, 0));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received).last(),
        Some(&Delivered::Control(64, 0)),
        "the player's own lift reaches the instrument"
    );
}

/// A burst to one device never costs another its chase: each device banks its
/// own, so 128 to one and one to another all arrive.
#[test]
fn a_full_burst_of_chases_to_one_device_does_not_drop_another_devices_chase() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(256);
    let first = track_with_message_recorder(&mut harness, 1, 7);
    let second = track_with_message_recorder(&mut harness, 2, 8);
    harness.playing();
    let mut commands: Vec<GraphCommand> = (0..128u8)
        .map(|value| {
            GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(1, value)))
        })
        .collect();
    commands.push(GraphCommand::ChaseMidi(
        8,
        MidiNoteEvent::channel_message(0, control(2, 5)),
    ));
    harness.send_in_one_drain(commands);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&first).len(),
        128,
        "the burst's own device keeps every chase"
    );
    assert_eq!(
        delivered(&second),
        vec![Delivered::Control(2, 5)],
        "the other device gets its one"
    );
}

/// A device's bank holds what the block buffer holds; the rest is refused and
/// counted, one overflow per refused chase.
#[test]
fn chases_past_a_devices_bank_are_refused_and_counted() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(256);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    let before = midi_diagnostics(&harness).scheduler_event_buffer_overflows;
    let commands: Vec<GraphCommand> = (0..130u8)
        .map(|value| {
            GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(1, value)))
        })
        .collect();
    harness.send_in_one_drain(commands);
    harness.render(BLOCK);

    assert_eq!(delivered(&received).len(), 128);
    assert_eq!(
        midi_diagnostics(&harness).scheduler_event_buffer_overflows - before,
        2,
        "130 chases against a bank of 128"
    );
}

/// A chase for a device nothing hands a block is dropped at the door and not
/// tracked, so the stop that follows owes it no lift once it is back.
#[test]
fn a_chase_to_a_device_that_receives_no_block_is_not_tracked() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(chase_sustain());
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        Vec::<Delivered>::new(),
        "the bypassed device was handed no chase, and no lift is owed for one"
    );
}

/// A live press the device refused never reached the instrument, so it is no
/// foot of the player's: a stored press after it is the arrangement's, and the
/// next stop lifts it.
#[test]
fn a_stop_lifts_a_stored_press_after_a_live_press_the_device_refused() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.send(schedule(7, vec![timed_message(140, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 0)],
        "only the stored press reached the instrument, and the stop lifts it"
    );
}

/// A chase banked ahead of a stop in one drain is for a position the stop
/// leaves: it must not press the pedal after the stop lifted it.
#[test]
fn a_chase_banked_before_a_stop_in_the_same_drain_does_not_survive_it() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = sounding_under_a_stored_sustain(&mut harness);
    harness.send_in_one_drain([
        chase_sustain(),
        GraphCommand::SetTransport(TransportState::default()),
    ]);
    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::NoteOn(60),
            Delivered::Control(64, 127),
            Delivered::NoteOff(60),
            Delivered::Control(64, 0),
        ],
        "the pedal is lifted by the stop and the stale chase never presses it again"
    );
}

/// Two locates in one drain: the first one's chase belongs to a position the
/// second leaves, so only the second one's chase reaches the instrument.
#[test]
fn a_chase_banked_before_a_second_locate_in_the_same_drain_never_reaches_the_device() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = sounding_under_a_stored_sustain(&mut harness);
    harness.send_in_one_drain([
        GraphCommand::SeekFrames(1_000),
        chase_sustain(),
        GraphCommand::SeekFrames(2_000),
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(1, 10))),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::NoteOn(60),
            Delivered::Control(64, 127),
            Delivered::NoteOff(60),
            Delivered::Control(64, 0),
            Delivered::Control(1, 10),
        ],
        "the first locate's pedal press is never delivered after the second locate"
    );
}

/// The player's controller write is newer than a chase banked earlier in the
/// drain for the same controller, so it is the last word.
#[test]
fn a_live_controller_beats_a_chase_banked_earlier_in_the_same_drain() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(1, 20))),
        live_control(1, 90),
    ]);
    harness.render(BLOCK);

    assert_eq!(delivered(&received), vec![Delivered::Control(1, 90)]);
}

/// Last to arrive wins the other way round too: a chase that arrives after the
/// live message is delivered after it.
#[test]
fn a_chase_that_arrives_after_a_live_controller_in_the_same_drain_is_delivered_last() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        live_control(1, 90),
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(1, 20))),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(1, 90), Delivered::Control(1, 20)]
    );
}

fn chase_on(channel: i16, message: MidiChannelMessage) -> GraphCommand {
    GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(channel, message))
}

fn delivered_by_channel(
    received: &Arc<Mutex<Vec<ReceivedMessage>>>,
) -> Vec<(i16, MidiChannelMessage)> {
    received
        .lock()
        .expect("the received message log")
        .iter()
        .map(|(_, channel, message, _, _)| (*channel, *message))
        .collect()
}

/// The player's Reset All Controllers after a locate is the last word on its
/// channel: every chase banked earlier in the drain on that channel is dropped,
/// so the instrument ends reset rather than at the chased values, and a chase
/// on another channel still arrives.
#[test]
fn a_live_reset_all_controllers_drops_every_chase_banked_earlier_on_its_channel() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        GraphCommand::SeekFrames(1_000),
        chase_on(0, control(1, 64)),
        chase_on(0, MidiChannelMessage::PitchBend { value: 12_000 }),
        chase_on(0, control(64, 127)),
        chase_on(1, control(1, 30)),
        live_control(121, 0),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered_by_channel(&received),
        vec![(0, control(121, 0)), (1, control(1, 30))]
    );
}

/// A live registered-parameter message changes what the channel's Data Entry
/// means, so the whole banked registered-parameter block on that channel is
/// dropped: no select or Data Entry fragment of it lands under the player's
/// selection. A banked controller outside the block still arrives.
#[test]
fn a_live_registered_parameter_message_drops_the_whole_banked_block_on_its_channel() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        GraphCommand::SeekFrames(1_000),
        chase_on(0, control(1, 40)),
        chase_on(0, control(101, 0)),
        chase_on(0, control(100, 0)),
        chase_on(0, control(6, 2)),
        chase_on(0, control(96, 0)),
        live_control(101, 0),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(101, 0), Delivered::Control(1, 40)]
    );
}

/// A live Reset All Controllers that reaches the engine before the locate in
/// one drain is older than the locate's chase, so the chase is delivered after
/// it and restores the state at the new position.
#[test]
fn a_chase_banked_after_a_live_reset_all_controllers_in_the_same_drain_is_delivered_after_it() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        live_control(121, 0),
        GraphCommand::SeekFrames(1_000),
        chase_on(0, control(1, 64)),
        chase_on(0, control(101, 0)),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(121, 0),
            Delivered::Control(1, 64),
            Delivered::Control(101, 0)
        ]
    );
}

/// The player lifting their pedal hands it back: a stored press after that is
/// the arrangement's again, and the next stop lifts it.
#[test]
fn a_stop_lifts_a_stored_press_that_follows_the_players_own_lift() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(140, 0, control(64, 127))]));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received).last(),
        Some(&Delivered::Control(64, 0)),
        "the stored press is the arrangement's and the stop lifts it"
    );
}

/// A locate on a stopped transport owes no release, but it still leaves the
/// position a banked chase was folded for.
#[test]
fn a_chase_banked_before_a_locate_of_a_stopped_transport_never_reaches_the_device() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.send_in_one_drain([
        GraphCommand::SeekFrames(1_000),
        chase_sustain(),
        GraphCommand::SeekFrames(2_000),
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(1, 10))),
    ]);
    harness.playing();
    harness.render(BLOCK);

    assert_eq!(delivered(&received), vec![Delivered::Control(1, 10)]);
}

fn live_control_on(channel: i16, controller: u8, value: u8) -> GraphCommand {
    GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(channel, control(controller, value)),
    )
}

fn bends_delivered(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<u16> {
    received
        .lock()
        .expect("the received message log")
        .iter()
        .filter_map(|(_, _, message, _, _)| match message {
            MidiChannelMessage::PitchBend { value } => Some(*value),
            _ => None,
        })
        .collect()
}

/// A live message on another channel is no newer word for a chased controller.
#[test]
fn a_live_controller_on_another_channel_leaves_a_banked_chase_delivered() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(1, 20))),
        live_control_on(1, 1, 90),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(1, 90), Delivered::Control(1, 20)]
    );
}

/// A live message for another controller is no newer word for a chased one.
#[test]
fn a_live_controller_of_another_number_leaves_a_banked_chase_delivered() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        GraphCommand::ChaseMidi(7, MidiNoteEvent::channel_message(0, control(1, 20))),
        live_control(2, 90),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(2, 90), Delivered::Control(1, 20)]
    );
}

/// A live bend is the newer word for a bend banked earlier on its channel.
#[test]
fn a_live_bend_beats_a_chased_bend_banked_earlier_in_the_same_drain() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        GraphCommand::ChaseMidi(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value: 9_000 }),
        ),
        GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value: 10_000 }),
        ),
    ]);
    harness.render(BLOCK);

    assert_eq!(bends_delivered(&received), vec![10_000]);
}

/// Reset All Controllers and All Notes Off lift the pedals of their channel, so
/// the player holds none of them afterwards and a later stored press is lifted.
fn a_stop_lifts_a_stored_press_after_the_live_mode_message(mode_controller: u8) {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(live_control(mode_controller, 0));
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(140, 0, control(64, 127))]));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received).last(),
        Some(&Delivered::Control(64, 0)),
        "the stored press is the arrangement's again and the stop lifts it"
    );
}

#[test]
fn a_stop_lifts_a_stored_press_after_a_live_reset_all_controllers() {
    a_stop_lifts_a_stored_press_after_the_live_mode_message(121);
}

#[test]
fn a_stop_lifts_a_stored_press_after_a_live_all_notes_off() {
    a_stop_lifts_a_stored_press_after_the_live_mode_message(123);
}

/// The same release hands the pedal back at a locate.
#[test]
fn a_locate_lifts_a_stored_press_that_follows_the_players_own_lift() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(140, 0, control(64, 127))]));
    harness.render(BLOCK);
    harness.send(GraphCommand::SeekFrames(4_000));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "the player's press and lift, the stored press, then the lift the locate owes it"
    );
}

/// And at a loop seam.
#[test]
fn a_loop_wrap_lifts_a_stored_press_that_follows_the_players_own_lift() {
    const LOOP_END: u64 = 1_024;
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(900, 0, control(64, 127))]));
    for _ in 0..(LOOP_END as usize / BLOCK) - 1 {
        harness.render(BLOCK);
    }

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "the player's press and lift, the stored press, then the lift the seam owes it"
    );
}

/// A stop that finds the player's foot on a pedal a stored press also pressed
/// settles that pedal as paid without lifting it. The settlement must clear the
/// stored press too: left engaged, the next stop would owe it again and lift it
/// once the player has let go, a lift nobody wrote.
#[test]
fn a_stop_that_spared_the_players_pedal_owes_nothing_at_the_next_stop() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(2, 0, control(64, 127))]));
    harness.render(BLOCK);
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.playing();
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "the stored press, the player's press and the player's own lift; the second stop lifts nothing"
    );
}

fn pressures_delivered(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<u8> {
    received
        .lock()
        .expect("the received message log")
        .iter()
        .filter_map(|(_, _, message, _, _)| match message {
            MidiChannelMessage::ChannelPressure { value } => Some(*value),
            _ => None,
        })
        .collect()
}

/// A live pressure is the newer word for a pressure banked earlier on its
/// channel, as a live bend is for a bend.
#[test]
fn a_live_pressure_beats_a_chased_pressure_banked_earlier_in_the_same_drain() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([
        GraphCommand::ChaseMidi(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::ChannelPressure { value: 30 }),
        ),
        GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::ChannelPressure { value: 90 }),
        ),
    ]);
    harness.render(BLOCK);

    assert_eq!(pressures_delivered(&received), vec![90]);
}

/// The locate's chase rides the locate's own drain, so a stored lift a frame
/// after the target still lands behind the press the chase restored. Banked in
/// a drain of its own after the block that played the lift, the same press is
/// stranded: nothing is left to lift it but the next stop.
#[test]
fn a_chase_in_the_locates_drain_is_lifted_by_the_stored_lift_that_follows_it() {
    const BLOCK: usize = 64;
    const TARGET: u64 = 1_000;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(
        7,
        vec![
            timed_message(2, 0, control(64, 127)),
            timed_message(TARGET + 3, 0, control(64, 0)),
        ],
    ));
    harness.render(BLOCK);
    harness.send_in_one_drain([GraphCommand::SeekFrames(TARGET), chase_sustain()]);
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "the stored press, the locate's lift, the chased press, the stored lift; the stop owes nothing"
    );

    let mut late = Harness::new(32);
    let stranded = track_with_message_recorder(&mut late, 1, 7);
    late.playing();
    late.send(schedule(
        7,
        vec![
            timed_message(2, 0, control(64, 127)),
            timed_message(TARGET + 3, 0, control(64, 0)),
        ],
    ));
    late.render(BLOCK);
    late.send(GraphCommand::SeekFrames(TARGET));
    late.render(BLOCK);
    late.send(chase_sustain());
    late.render(BLOCK);

    assert_eq!(
        delivered(&stranded).last(),
        Some(&Delivered::Control(64, 127)),
        "a chase sent after the locate's block leaves the press down"
    );
}

/// A chased bend and a chased pressure reach the instrument at an edge, behind
/// the controller chased before them, in the order the chase named them.
#[test]
fn a_chased_bend_and_pressure_are_delivered_in_order_at_a_play_start_and_a_locate() {
    const BLOCK: usize = 64;
    let chase = |commands: &mut Vec<GraphCommand>| {
        commands.push(GraphCommand::ChaseMidi(
            7,
            MidiNoteEvent::channel_message(0, control(1, 20)),
        ));
        commands.push(GraphCommand::ChaseMidi(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value: 9_000 }),
        ));
        commands.push(GraphCommand::ChaseMidi(
            7,
            MidiNoteEvent::channel_message(0, MidiChannelMessage::ChannelPressure { value: 40 }),
        ));
    };
    let expected = vec![
        (0, 0, control(1, 20)),
        (0, 0, MidiChannelMessage::PitchBend { value: 9_000 }),
        (0, 0, MidiChannelMessage::ChannelPressure { value: 40 }),
    ];

    let mut start = Harness::new(32);
    let started = track_with_message_recorder(&mut start, 1, 7);
    let mut commands = vec![GraphCommand::SeekFrames(0)];
    chase(&mut commands);
    commands.insert(
        0,
        GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        },
    );
    start.send_in_one_drain(commands);
    start.render(BLOCK);

    assert_eq!(messages(&started), expected, "a play start");

    let mut locate = Harness::new(32);
    let located = track_with_message_recorder(&mut locate, 1, 7);
    locate.playing();
    locate.render(BLOCK);
    let mut commands = vec![GraphCommand::SeekFrames(BLOCK as u64 * 4)];
    chase(&mut commands);
    locate.send_in_one_drain(commands);
    locate.render(BLOCK);

    // The recorder counts the frames the instrument has processed, so the head
    // of the first block after the seek is frame `BLOCK`, wherever the seek
    // put the playhead.
    let at_the_head_of_the_block_after_the_seek: Vec<_> = expected
        .iter()
        .map(|&(_, channel, message)| (BLOCK as u64, channel, message))
        .collect();
    assert_eq!(
        messages(&located),
        at_the_head_of_the_block_after_the_seek,
        "a locate"
    );
}

fn lift_channels(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<i16> {
    messages(received)
        .into_iter()
        .filter(|(_, _, message)| *message == control(64, 0))
        .map(|(_, channel, _)| channel)
        .collect()
}

/// Reset All Controllers on one channel ends the player's claim on that
/// channel's pedals and no other's: a stop still lifts a stored press on a
/// channel the reset did not name, and spares none it did.
#[test]
fn a_reset_all_controllers_ends_the_players_claim_on_its_own_channel_only() {
    const BLOCK: usize = 64;

    let mut other = Harness::new(32);
    let held_elsewhere = track_with_message_recorder(&mut other, 1, 7);
    other.playing();
    other.send(schedule(7, vec![timed_message(2, 1, control(64, 127))]));
    other.render(BLOCK);
    other.send(live_control_on(1, 64, 127));
    other.send(live_control_on(0, 121, 0));
    other.render(BLOCK);
    other.send(GraphCommand::SetTransport(TransportState::default()));
    other.render(BLOCK);

    assert!(
        lift_channels(&held_elsewhere).is_empty(),
        "the player still holds channel 1, so the stop lifts nothing there"
    );

    let mut own = Harness::new(32);
    let reset = track_with_message_recorder(&mut own, 1, 7);
    own.playing();
    own.send(schedule(7, vec![timed_message(2, 0, control(64, 127))]));
    own.render(BLOCK);
    own.send(live_control_on(0, 64, 127));
    own.send(live_control_on(0, 121, 0));
    own.render(BLOCK);
    own.send(GraphCommand::SetTransport(TransportState::default()));
    own.render(BLOCK);

    assert_eq!(
        lift_channels(&reset),
        vec![0],
        "the reset handed channel 0's pedal back, so the stop lifts the stored press"
    );
}

/// The hosted chase entry table (#7685), engine half. Its renderer half is
/// `the hosted chase entry table` in `livePlayback/__tests__/projectLiveMidiProgramme.spec.ts`
/// (the chase each row builds) with the batches it rides in pinned by
/// `nativeLiveGraphSession.spec.ts`; the rows carry the same names, the same
/// stored messages (a beat there is 64 frames here) and the same chase, so a
/// row that changes on one side must change on the other.
///
/// Each row stores messages around a target frame (offsets in frames from it)
/// and names the chase the renderer builds for it. The engine is driven with
/// exactly the commands the renderer sends:
///
/// - play start and locate: one drain holding `SetTransportPlayback`,
///   `SeekFrames` and the chase, which holds every absolute message through the
///   target's own frame (a duplicate of one from the store is idempotent, and
///   a locate beyond the old store's window has no other carrier) and leaves
///   out only a relative step on that frame, which the store plays and a
///   second application of would step twice;
/// - loop wrap: the store holds the chase at the loop start, after that
///   frame's stored messages, and it includes the frame because the restore is
///   absolute and so lands the same state however often the frame ran.
mod hosted_chase_entry_table {
    use super::*;

    const SAMPLE_RATE: f64 = 48_000.0;
    const TARGET: u64 = 1_024;
    const LOOP_FRAMES: u64 = 512;
    const BLOCK: usize = 64;

    type Cc = (u8, u8);

    struct Row {
        name: &'static str,
        /// Stored messages: signed frame offset from the target, controller, value.
        stored: &'static [(i64, u8, u8)],
        /// The chase of a play start and a locate.
        entry_chase: &'static [Cc],
        /// What the instrument is handed at a play start and a locate.
        entry_delivered: &'static [Cc],
        /// The chase stored at the loop start.
        wrap_chase: &'static [Cc],
        /// What the instrument is handed from the loop start on.
        wrap_delivered: &'static [Cc],
        /// The instrument's state once the three blocks played.
        expected: Instrument,
    }

    #[derive(Debug, PartialEq, Clone, Copy)]
    struct Instrument {
        sustain_down: bool,
        cc1: u8,
        bend_range: i32,
    }

    /// What the instrument held before the entry: a controller and a bend range
    /// from the pass that was left, selected on registered parameter 0.
    const STALE: Instrument = Instrument {
        sustain_down: false,
        cc1: 7,
        bend_range: 50,
    };

    const SELECT_BEND_RANGE: [(i64, u8, u8); 3] = [(-192, 101, 0), (-192, 100, 0), (-128, 6, 2)];

    fn instrument_after(controls: &[Cc]) -> Instrument {
        let mut instrument = STALE;
        let (mut msb, mut lsb) = (0, 0);
        for &(controller, value) in controls {
            match controller {
                64 => instrument.sustain_down = value > 0,
                1 => instrument.cc1 = value,
                101 => msb = value,
                100 => lsb = value,
                6 if (msb, lsb) == (0, 0) => instrument.bend_range = i32::from(value),
                96 if (msb, lsb) == (0, 0) => instrument.bend_range += 1,
                _ => {}
            }
        }
        instrument
    }

    const DOWN: Instrument = Instrument {
        sustain_down: true,
        ..STALE
    };
    const UP: Instrument = STALE;

    const fn cc1(value: u8) -> Instrument {
        Instrument {
            cc1: value,
            ..STALE
        }
    }

    const fn bend_range(value: i32) -> Instrument {
        Instrument {
            bend_range: value,
            ..STALE
        }
    }

    macro_rules! stored_with_range {
        ($($extra:expr),*) => {
            &[SELECT_BEND_RANGE[0], SELECT_BEND_RANGE[1], SELECT_BEND_RANGE[2], $($extra),*]
        };
    }

    const ROWS: &[Row] = &[
        Row {
            name: "a sustain press before the target",
            stored: &[(-64, 64, 127)],
            entry_chase: &[(64, 127)],
            entry_delivered: &[(64, 127)],
            wrap_chase: &[(64, 127)],
            wrap_delivered: &[(64, 127)],
            expected: DOWN,
        },
        Row {
            name: "a sustain press on the target",
            stored: &[(0, 64, 127)],
            entry_chase: &[(64, 127)],
            entry_delivered: &[(64, 127), (64, 127)],
            wrap_chase: &[(64, 127)],
            wrap_delivered: &[(64, 127), (64, 127)],
            expected: DOWN,
        },
        Row {
            name: "a sustain press after the target",
            stored: &[(64, 64, 127)],
            entry_chase: &[],
            entry_delivered: &[(64, 127)],
            wrap_chase: &[],
            wrap_delivered: &[(64, 127)],
            expected: DOWN,
        },
        Row {
            name: "a sustain lift on the target",
            stored: &[(-64, 64, 127), (0, 64, 0)],
            entry_chase: &[],
            entry_delivered: &[(64, 0)],
            wrap_chase: &[],
            wrap_delivered: &[(64, 0)],
            expected: UP,
        },
        Row {
            name: "a sustain lift after the target",
            stored: &[(-64, 64, 127), (64, 64, 0)],
            entry_chase: &[(64, 127)],
            entry_delivered: &[(64, 127), (64, 0)],
            wrap_chase: &[(64, 127)],
            wrap_delivered: &[(64, 127), (64, 0)],
            expected: UP,
        },
        Row {
            name: "a sustain lift before the target",
            stored: &[(-128, 64, 127), (-64, 64, 0)],
            entry_chase: &[],
            entry_delivered: &[],
            wrap_chase: &[],
            wrap_delivered: &[],
            expected: UP,
        },
        Row {
            name: "a controller write before the target",
            stored: &[(-64, 1, 40)],
            entry_chase: &[(1, 40)],
            entry_delivered: &[(1, 40)],
            wrap_chase: &[(1, 40)],
            wrap_delivered: &[(1, 40)],
            expected: cc1(40),
        },
        Row {
            name: "a controller write on the target",
            stored: &[(-64, 1, 40), (0, 1, 90)],
            entry_chase: &[(1, 90)],
            entry_delivered: &[(1, 90), (1, 90)],
            wrap_chase: &[(1, 90)],
            wrap_delivered: &[(1, 90), (1, 90)],
            expected: cc1(90),
        },
        Row {
            name: "a controller write after the target",
            stored: &[(-64, 1, 40), (64, 1, 90)],
            entry_chase: &[(1, 40)],
            entry_delivered: &[(1, 40), (1, 90)],
            wrap_chase: &[(1, 40)],
            wrap_delivered: &[(1, 40), (1, 90)],
            expected: cc1(90),
        },
        Row {
            name: "a data entry on the target",
            stored: stored_with_range![(0, 6, 12)],
            entry_chase: &[(101, 0), (100, 0), (6, 12)],
            entry_delivered: &[(101, 0), (100, 0), (6, 12), (6, 12)],
            wrap_chase: &[(101, 0), (100, 0), (6, 12)],
            wrap_delivered: &[(6, 12), (101, 0), (100, 0), (6, 12)],
            expected: bend_range(12),
        },
        Row {
            name: "a data increment before the target",
            stored: stored_with_range![(-64, 96, 0)],
            entry_chase: &[(101, 0), (100, 0), (6, 2), (96, 0)],
            entry_delivered: &[(101, 0), (100, 0), (6, 2), (96, 0)],
            wrap_chase: &[(101, 0), (100, 0), (6, 2), (96, 0)],
            wrap_delivered: &[(101, 0), (100, 0), (6, 2), (96, 0)],
            expected: bend_range(3),
        },
        Row {
            name: "a data increment on the target",
            stored: stored_with_range![(0, 96, 0)],
            entry_chase: &[(101, 0), (100, 0), (6, 2)],
            entry_delivered: &[(101, 0), (100, 0), (6, 2), (96, 0)],
            wrap_chase: &[(101, 0), (100, 0), (6, 2), (96, 0)],
            wrap_delivered: &[(96, 0), (101, 0), (100, 0), (6, 2), (96, 0)],
            expected: bend_range(3),
        },
        Row {
            name: "a data increment after the target",
            stored: stored_with_range![(64, 96, 0)],
            entry_chase: &[(101, 0), (100, 0), (6, 2)],
            entry_delivered: &[(101, 0), (100, 0), (6, 2), (96, 0)],
            wrap_chase: &[(101, 0), (100, 0), (6, 2)],
            wrap_delivered: &[(101, 0), (100, 0), (6, 2), (96, 0)],
            expected: bend_range(3),
        },
    ];

    fn at(offset: i64) -> u64 {
        TARGET
            .checked_add_signed(offset)
            .expect("a frame on the timeline")
    }

    fn stored_entries(row: &Row) -> Vec<TimedMidiNote> {
        row.stored
            .iter()
            .map(|&(offset, controller, value)| {
                timed_message(at(offset), 0, control(controller, value))
            })
            .collect()
    }

    fn entry_drain(chase: &[Cc]) -> Vec<GraphCommand> {
        let mut commands = vec![
            GraphCommand::SetTransportPlayback {
                is_playing: true,
                song_pos_seconds: TARGET as f64 / SAMPLE_RATE,
            },
            GraphCommand::SeekFrames(TARGET),
        ];
        commands.extend(chase.iter().map(|&(controller, value)| {
            GraphCommand::ChaseMidi(
                7,
                MidiNoteEvent::channel_message(0, control(controller, value)),
            )
        }));
        commands
    }

    fn controls(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<Cc> {
        delivered(received)
            .into_iter()
            .map(|entry| match entry {
                Delivered::Control(controller, value) => (controller, value),
                other => panic!("a row stores no key, and {other:?} was delivered"),
            })
            .collect()
    }

    fn assert_row(row: &Row, entry: &str, got: &[Cc], expected: &[Cc]) {
        assert_eq!(
            got, expected,
            "{}: {entry}: what the instrument is handed",
            row.name
        );
        assert_eq!(
            instrument_after(got),
            row.expected,
            "{}: {entry}: the instrument's state, each stored message applied once",
            row.name
        );
    }

    /// A locate beyond what the old store holds: nothing is stored around the
    /// target and the re-arm's entries for it arrive after the playhead has
    /// passed, so the chase alone carries what sits on the target frame.
    struct FarRow {
        name: &'static str,
        chase: &'static [Cc],
        expected: Instrument,
    }

    const FAR_ROWS: &[FarRow] = &[
        FarRow {
            name: "a sustain press on the target",
            chase: &[(64, 127)],
            expected: DOWN,
        },
        FarRow {
            name: "a controller write on the target",
            chase: &[(1, 90)],
            expected: cc1(90),
        },
        FarRow {
            name: "a data entry on the target",
            chase: &[(101, 0), (100, 0), (6, 12)],
            expected: bend_range(12),
        },
        FarRow {
            name: "a data increment on the target",
            chase: &[(101, 0), (100, 0), (6, 2)],
            expected: bend_range(2),
        },
    ];

    #[test]
    fn a_far_locate_and_a_play_start_with_an_empty_store_are_carried_by_the_chase_alone() {
        for row in FAR_ROWS {
            for locate in [false, true] {
                let mut harness = Harness::new(32);
                let received = track_with_message_recorder(&mut harness, 1, 7);
                if locate {
                    harness.playing();
                    harness.render(BLOCK);
                }
                harness.send_in_one_drain(entry_drain(row.chase));
                for _ in 0..3 {
                    harness.render(BLOCK);
                }

                let got = controls(&received);
                assert_eq!(got, row.chase, "{}: locate {locate}", row.name);
                assert_eq!(instrument_after(&got), row.expected, "{}", row.name);
            }
        }
    }

    #[test]
    fn a_play_start_hands_the_instrument_each_message_once() {
        for row in ROWS {
            let mut harness = Harness::new(32);
            let received = track_with_message_recorder(&mut harness, 1, 7);
            harness.send(schedule(7, stored_entries(row)));
            harness.send_in_one_drain(entry_drain(row.entry_chase));
            for _ in 0..3 {
                harness.render(BLOCK);
            }

            assert_row(row, "play start", &controls(&received), row.entry_delivered);
        }
    }

    #[test]
    fn a_locate_during_playback_hands_the_instrument_each_message_once() {
        for row in ROWS {
            let mut harness = Harness::new(32);
            let received = track_with_message_recorder(&mut harness, 1, 7);
            harness.send(schedule(7, stored_entries(row)));
            harness.playing();
            for _ in 0..4 {
                harness.render(BLOCK);
            }
            harness.send_in_one_drain(entry_drain(row.entry_chase));
            for _ in 0..3 {
                harness.render(BLOCK);
            }

            assert_row(row, "locate", &controls(&received), row.entry_delivered);
        }
    }

    #[test]
    fn a_loop_wrap_restores_the_state_at_the_loop_start_whatever_the_old_store_held() {
        for row in ROWS {
            let mut harness = Harness::new(32);
            let received = track_with_message_recorder(&mut harness, 1, 7);
            harness.send(GraphCommand::SetLoopRegion(LoopRegion {
                enabled: true,
                start_frame: TARGET,
                end_frame: TARGET + LOOP_FRAMES,
            }));
            harness.send_in_one_drain([
                GraphCommand::SetTransportPlayback {
                    is_playing: true,
                    song_pos_seconds: (TARGET + LOOP_FRAMES - BLOCK as u64) as f64 / SAMPLE_RATE,
                },
                GraphCommand::SeekFrames(TARGET + LOOP_FRAMES - BLOCK as u64),
            ]);
            let mut entries = stored_entries(row);
            entries.extend(
                row.wrap_chase.iter().map(|&(controller, value)| {
                    timed_message(TARGET, 0, control(controller, value))
                }),
            );
            entries.sort_by_key(|entry| entry.at_frame);
            harness.send(schedule(7, entries));
            for _ in 0..(1 + 3) {
                harness.render(BLOCK);
            }

            assert_row(row, "loop wrap", &controls(&received), row.wrap_delivered);
        }
    }

    /// What the entry chase must not be: folded through the target's own frame
    /// steps, it restores the step that frame's stored message writes, and the
    /// store then writes it again. A data increment steps twice.
    #[test]
    fn a_play_start_chase_that_includes_the_target_frame_steps_a_data_increment_twice() {
        let row = ROWS
            .iter()
            .find(|row| row.name == "a data increment on the target")
            .expect("the table holds the on-target data increment row");
        let mut harness = Harness::new(32);
        let received = track_with_message_recorder(&mut harness, 1, 7);
        harness.send(schedule(7, stored_entries(row)));
        harness.send_in_one_drain(entry_drain(row.wrap_chase));
        for _ in 0..3 {
            harness.render(BLOCK);
        }

        assert_eq!(instrument_after(&controls(&received)), bend_range(4));
    }
}
