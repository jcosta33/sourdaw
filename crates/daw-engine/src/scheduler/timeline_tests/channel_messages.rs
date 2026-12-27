//! Channel messages — control change, pitch bend, channel pressure — ride the
//! note store to a hosted instrument on the frame they were written for, are
//! never keys, and a stop lifts a pedal the store pressed.

use super::*;
use std::sync::{Arc, Mutex};

mod chase;
mod live_hold_sequences;
mod overflow;
mod release_live_holds;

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

/// A bypass later in the same drain discards the queued live press before the
/// instrument reads it, so it claims nothing either.
#[test]
fn a_stop_lifts_a_stored_press_after_a_live_press_a_bypass_in_its_drain_discarded() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send_in_one_drain([live_control(64, 127), GraphCommand::SetBypass(7, true)]);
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

/// The player's lift, queued and then discarded by a bypass in the same
/// drain, still ends their claim: they let go, so a stored press after the
/// un-bypass is the arrangement's and the stop lifts it.
#[test]
fn a_stop_lifts_a_stored_press_after_a_live_lift_a_bypass_in_its_drain_discarded() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send_in_one_drain([live_control(64, 0), GraphCommand::SetBypass(7, true)]);
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(220, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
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
        "the un-bypass pays the discarded lift, and the stop lifts the stored press after it"
    );
}

fn message_recorder() -> (
    Box<MessageRecordingInstrument>,
    Arc<Mutex<Vec<ReceivedMessage>>>,
) {
    let received = Arc::new(Mutex::new(Vec::with_capacity(256)));
    let instrument = Box::new(MessageRecordingInstrument {
        processed: 0,
        received: Arc::clone(&received),
    });
    (instrument, received)
}

/// A live press queued in the drain that ends with `discard` is discarded
/// unread at the site `discard` sends the device to, and claims nothing: once
/// `restore` hands the device a block again, a stored press is the
/// arrangement's and the stop lifts it. The stored press falls due in the
/// first block after `restore`, so a press whose queued mark outlived its
/// discard would be confirmed against it.
fn assert_a_live_press_discarded_by_claims_nothing(
    harness: &mut Harness,
    received: &Arc<Mutex<Vec<ReceivedMessage>>>,
    discard: GraphCommand,
    restore: GraphCommand,
) {
    const BLOCK: usize = 64;

    harness.playing();
    harness.send_in_one_drain([live_control(64, 127), discard]);
    harness.render(BLOCK);
    harness.send(restore);
    harness.send(schedule(7, vec![timed_message(140, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 0)],
        "only the stored press reached the instrument, and the stop lifts it"
    );
}

/// The master insert chain's bypass discards the queue.
#[test]
fn a_live_press_a_master_insert_bypass_discarded_claims_nothing() {
    let mut harness = Harness::new(32);
    let (instrument, received) = message_recorder();
    harness.send(GraphCommand::AddPlugin(
        7,
        instrument,
        Some(MidiNoteStore::new()),
    ));
    assert_a_live_press_discarded_by_claims_nothing(
        &mut harness,
        &received,
        GraphCommand::SetBypass(7, true),
        GraphCommand::SetBypass(7, false),
    );
}

/// A track chain's bypass of a device placed as an effect discards the queue.
#[test]
fn a_live_press_a_track_effect_bypass_discarded_claims_nothing() {
    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 8_192);
    let (instrument, received) = message_recorder();
    harness.send(GraphCommand::AddHostedPlugin(
        7,
        instrument,
        MidiNoteStore::new(),
    ));
    harness.send(insert_track_device(1, effect(7), 0));
    assert_a_live_press_discarded_by_claims_nothing(
        &mut harness,
        &received,
        GraphCommand::SetBypass(7, true),
        GraphCommand::SetBypass(7, false),
    );
}

fn live_bend(value: u16) -> GraphCommand {
    GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value }),
    )
}

/// The player's lift and bend, queued in the drain that ends with `discard`,
/// are discarded unread at the site `discard` sends the device to and owed
/// as refused ones: the first block `restore` hands the device pays both.
fn assert_a_live_lift_and_bend_discarded_by_are_paid_after(
    harness: &mut Harness,
    received: &Arc<Mutex<Vec<ReceivedMessage>>>,
    discard: GraphCommand,
    restore: GraphCommand,
) {
    const BLOCK: usize = 64;

    harness.playing();
    harness.send(live_control(64, 127));
    harness.send(live_bend(12_000));
    harness.render(BLOCK);
    harness.send_in_one_drain([live_control(64, 0), live_bend(3_000), discard]);
    harness.render(BLOCK);
    harness.send(restore);
    harness.render(BLOCK);

    assert_eq!(
        delivered(received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 0)],
        "the discarded lift is paid in the first block after the restore"
    );
    assert_eq!(
        bends_delivered(received),
        vec![12_000, 3_000],
        "the discarded bend is paid in the first block after the restore"
    );
}

/// The master insert chain's bypass discards the player's lift and bend, and
/// owes them.
#[test]
fn a_live_lift_and_bend_a_master_insert_bypass_discarded_are_paid_after_the_un_bypass() {
    let mut harness = Harness::new(32);
    let (instrument, received) = message_recorder();
    harness.send(GraphCommand::AddPlugin(
        7,
        instrument,
        Some(MidiNoteStore::new()),
    ));
    assert_a_live_lift_and_bend_discarded_by_are_paid_after(
        &mut harness,
        &received,
        GraphCommand::SetBypass(7, true),
        GraphCommand::SetBypass(7, false),
    );
}

/// A track chain's bypass of a device placed as an effect discards the
/// player's lift and bend, and owes them.
#[test]
fn a_live_lift_and_bend_a_track_effect_bypass_discarded_are_paid_after_the_un_bypass() {
    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 8_192);
    let (instrument, received) = message_recorder();
    harness.send(GraphCommand::AddHostedPlugin(
        7,
        instrument,
        MidiNoteStore::new(),
    ));
    harness.send(insert_track_device(1, effect(7), 0));
    assert_a_live_lift_and_bend_discarded_by_are_paid_after(
        &mut harness,
        &received,
        GraphCommand::SetBypass(7, true),
        GraphCommand::SetBypass(7, false),
    );
}

/// Taking the device off its chain leaves it placed nowhere, and the pending
/// cleanup discards its queue.
#[test]
fn a_live_press_a_device_placed_nowhere_discarded_claims_nothing() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    assert_a_live_press_discarded_by_claims_nothing(
        &mut harness,
        &received,
        GraphCommand::RemoveTrackDevice {
            track_id: 1,
            effect_id: 7,
        },
        insert_track_device(1, generator(7), 0),
    );
}

/// What the drain's end spared is spared only until the queue is delivered. A
/// chain device is handed the callback in spans, and a wrap in the middle of
/// it makes a second one: its stored pushes follow the ordinary shedding rule,
/// so a full buffer takes the slot of the stored press queued first rather
/// than refusing the key behind it.
#[test]
fn a_chain_devices_second_span_sheds_a_stored_press_for_a_key_once_the_first_delivered_the_queue() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: 1_000,
    }));
    harness.send(GraphCommand::SeekFrames(960));
    harness.playing();
    let mut stored = vec![timed_message(0, 0, control(64, 127))];
    stored.extend((0..=127).map(|note| timed_key(1 + u64::from(note) / 8, note, true)));
    harness.send(schedule(7, stored));
    harness.send(live_control(64, 127));
    harness.render(BLOCK);

    let delivered = delivered(&received);
    assert!(
        delivered.contains(&Delivered::NoteOn(127)),
        "the last key found room by shedding the stored press"
    );
    assert_eq!(
        delivered
            .iter()
            .filter(|delivery| **delivery == Delivered::Control(64, 127))
            .count(),
        1,
        "only the player's press arrived; the stored one after the wrap was shed"
    );
}

/// What a drain pays a device it hands a block again goes ahead of the block
/// in a fixed order: the lift a refused live message left owed first, then the
/// release of a note a stop left held.
#[test]
fn an_un_bypass_pays_the_owed_live_lift_ahead_of_the_owed_note_release() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_key(2, 60, true)]));
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(64, 0));
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::NoteOn(60),
            Delivered::Control(64, 0),
            Delivered::NoteOff(60),
        ],
        "the owed lift, then the owed note-off, ahead of anything else the block carries"
    );
}

/// A track chain's bypass of a generator discards the player's lift and bend,
/// and owes them.
#[test]
fn a_live_lift_and_bend_a_track_generator_bypass_discarded_are_paid_after_the_un_bypass() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    assert_a_live_lift_and_bend_discarded_by_are_paid_after(
        &mut harness,
        &received,
        GraphCommand::SetBypass(7, true),
        GraphCommand::SetBypass(7, false),
    );
}

/// The pending cleanup of a device placed nowhere discards the player's lift
/// and bend as the bypass does, and owes them.
#[test]
fn a_live_lift_and_bend_a_device_placed_nowhere_discarded_are_paid_once_it_is_placed_again() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    assert_a_live_lift_and_bend_discarded_by_are_paid_after(
        &mut harness,
        &received,
        GraphCommand::RemoveTrackDevice {
            track_id: 1,
            effect_id: 7,
        },
        insert_track_device(1, generator(7), 0),
    );
}

/// A full buffer sheds a pedal press ahead of any key, so a live press the
/// keys behind it pushed out never reached the instrument and claims nothing.
#[test]
fn a_stop_lifts_a_stored_press_after_a_live_press_the_full_buffer_shed() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, note_on(note)));
    }
    harness.render(BLOCK);
    // Let the keys go, so the stop below has no live key left to release
    // ahead of the lift it owes.
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, release_note(0, note, 0)));
    }
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(200, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    let controls: Vec<Delivered> = delivered(&received)
        .into_iter()
        .filter(|delivery| matches!(delivery, Delivered::Control(..)))
        .collect();
    assert_eq!(
        controls,
        vec![Delivered::Control(64, 127), Delivered::Control(64, 0)],
        "the shed live press never arrived; the stored press did, and the stop lifts it"
    );
}

/// A locate decides the player's claim from the press queued ahead of it, and
/// a block of stored presses at the new position, enough to fill the buffer,
/// must not shed that press: it reaches the instrument, and the edge's lift
/// stays spared rather than being left for the stored presses to settle.
#[test]
fn a_locate_spares_a_live_press_queued_ahead_of_it_from_a_stored_flood() {
    const BLOCK: usize = 64;
    const LOCATE_FRAME: u64 = 1_000;
    const STORED_PRESSES: u64 = 140;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(2, 0, control(64, 127))]));
    harness.render(BLOCK);
    let flood = (0..STORED_PRESSES)
        .map(|index| timed_message(LOCATE_FRAME + index / 4, 0, control(64, 100)))
        .collect();
    harness.send(schedule(7, flood));
    harness.send(live_control(64, 127));
    harness.send(GraphCommand::SeekFrames(LOCATE_FRAME));
    harness.render(BLOCK);

    let delivered = delivered(&received);
    assert_eq!(
        delivered
            .iter()
            .filter(|delivery| **delivery == Delivered::Control(64, 127))
            .count(),
        2,
        "the stored press, then the player's press the flood must not shed"
    );
    assert!(
        !delivered.contains(&Delivered::Control(64, 0)),
        "no lift under the player's foot"
    );
}

/// Block length and loop end of the seam tests below: the wrap falls at the
/// end of the block that renders frames 960 to 1024.
const SEAM_BLOCK: usize = 64;
const SEAM_LOOP_END: u64 = 1_024;

/// A looping harness with a master-insert instrument one block short of its
/// seam, with `stored` scheduled and rendered through, then the player's
/// sustain press queued ahead of the seam behind keys that fill the block
/// buffer: nothing but the press is sheddable, so any push the seam makes
/// either spares it or takes its slot. A master insert is drained once per
/// callback, so the seam's pushes meet the queue the drain left; a track
/// device is drained per span and meets an empty one.
fn harness_one_block_before_a_seam_with_the_players_press_queued_in_a_full_buffer(
    stored: Vec<TimedMidiNote>,
    live_notes: impl Iterator<Item = u8>,
) -> (Harness, Arc<Mutex<Vec<ReceivedMessage>>>) {
    let mut harness = Harness::new(32);
    let (instrument, received) = message_recorder();
    harness.send(GraphCommand::AddPlugin(
        7,
        instrument,
        Some(MidiNoteStore::new()),
    ));
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: SEAM_LOOP_END,
    }));
    harness.playing();
    harness.send(schedule(7, stored));
    for _ in 0..(SEAM_LOOP_END as usize / SEAM_BLOCK) - 1 {
        harness.render(SEAM_BLOCK);
    }
    harness.send(live_control(64, 127));
    for note in live_notes {
        harness.send(GraphCommand::SendMidiNote(7, note_on(note)));
    }
    (harness, received)
}

fn controls_delivered(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<Delivered> {
    delivered(received)
        .into_iter()
        .filter(|delivery| matches!(delivery, Delivered::Control(..)))
        .collect()
}

/// The seam pays a stored pedal's lift through the same push rule as any
/// stored event: the player's press queued ahead of it, in a buffer full of
/// keys, is not shed for the lift. The lift is refused, stays owed, and is
/// paid at the next block.
#[test]
fn a_loop_seam_lift_does_not_shed_the_players_press_queued_ahead_of_it() {
    let (mut harness, received) =
        harness_one_block_before_a_seam_with_the_players_press_queued_in_a_full_buffer(
            vec![timed_message(900, 0, control(66, 127))],
            0..127,
        );

    harness.render(SEAM_BLOCK);

    assert_eq!(
        controls_delivered(&received),
        vec![Delivered::Control(66, 127), Delivered::Control(64, 127)],
        "the stored press, then the player's press the seam's lift must not shed"
    );

    // A drain pays what is owed; this one changes nothing else.
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(SEAM_BLOCK);

    assert_eq!(
        controls_delivered(&received).last(),
        Some(&Delivered::Control(66, 0)),
        "the refused lift is paid at the next block"
    );
}

/// The seam's note-off is a push like any other: it does not shed the player's
/// press queued ahead of it either. Refused, it leaves the note held, and the
/// next stop releases it.
#[test]
fn a_loop_seam_note_off_does_not_shed_the_players_press_queued_ahead_of_it() {
    let (mut harness, received) =
        harness_one_block_before_a_seam_with_the_players_press_queued_in_a_full_buffer(
            vec![timed_key(896, 60, true)],
            (0..128).filter(|note| *note != 60),
        );

    harness.render(SEAM_BLOCK);

    let seam_block = delivered(&received);
    assert!(
        seam_block.contains(&Delivered::Control(64, 127)),
        "the player's press reaches the instrument"
    );
    assert!(
        !seam_block.contains(&Delivered::NoteOff(60)),
        "the note-off found no room that does not cost the press"
    );

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(SEAM_BLOCK);

    assert!(
        delivered(&received).contains(&Delivered::NoteOff(60)),
        "the note the seam could not release is released by the stop"
    );
}

/// What the last drain's end spared is spared from the render's pushes only.
/// A release the next drain pays is an ordinary push: into a buffer full of
/// keys it takes the slot of the player's press queued there, and arrives.
#[test]
fn a_stop_release_takes_the_slot_of_a_press_the_previous_drain_spared() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_key(2, 60, true)]));
    harness.render(BLOCK);
    harness.send(live_control(64, 127));
    for note in (0..128).filter(|note| *note != 60) {
        harness.send(GraphCommand::SendMidiNote(7, note_on(note)));
    }
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    let delivered = delivered(&received);
    assert!(
        delivered
            .iter()
            .any(|delivery| matches!(delivery, Delivered::NoteOff(_))),
        "the stop's releases found room by shedding the press"
    );
    assert!(
        !delivered.contains(&Delivered::Control(64, 127)),
        "the shed press never arrived"
    );
}

/// The press the drain's end finds queued is the player's once it arrives,
/// even when a stored press of the same pedal queued behind it is shed in the
/// same block: one sheddable press left in the queue cannot say whose it is,
/// so the drain's end has already spared the player's. The foot is on the
/// pedal, and a stored press the next pass brings is not lifted by the stop.
#[test]
fn a_press_the_drain_spared_stays_the_players_when_a_stored_press_behind_it_is_shed() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    for note in 0..126 {
        harness.send(GraphCommand::SendMidiNote(7, note_on(note)));
    }
    // The block queues the stored press into the last free slot, then a key
    // that finds the buffer full and sheds the one press it may: the stored.
    harness.send(schedule(
        7,
        vec![
            timed_message(2, 0, control(64, 127)),
            timed_key(3, 126, true),
        ],
    ));
    harness.render(BLOCK);
    for note in 0..126 {
        harness.send(GraphCommand::SendMidiNote(7, release_note(0, note, 0)));
    }
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(150, 0, control(64, 127))]));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        controls_delivered(&received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 127)],
        "the player's press, then the next pass's stored one; the stop lifts nothing under the foot"
    );
}

/// A pedal the instrument already took from the player stays theirs through
/// a bypass and an un-bypass: the bypass discards a queue, not the foot.
#[test]
fn a_stop_spares_the_players_delivered_pedal_after_a_bypass_and_an_un_bypass() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(140, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 127)],
        "the player's press and the stored one; the stop lifts nothing under the foot"
    );
}

/// A second press of a pedal the player already holds, shed by a flooded
/// buffer, leaves the foot where it was: the instrument still has the first
/// press, so a stored press after it is spared at the stop.
#[test]
fn a_stop_spares_the_players_pedal_after_a_full_buffer_shed_their_second_press() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(live_control(64, 100));
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, note_on(note)));
    }
    harness.render(BLOCK);
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, release_note(0, note, 0)));
    }
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(260, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    let controls: Vec<Delivered> = delivered(&received)
        .into_iter()
        .filter(|delivery| matches!(delivery, Delivered::Control(..)))
        .collect();
    assert_eq!(
        controls,
        vec![Delivered::Control(64, 127), Delivered::Control(64, 127)],
        "the player's first press and the stored one; the shed second press moves no claim"
    );
}

/// The player's lift, refused by a bypassed device, still ends their claim:
/// the instrument has the pedal down from the player's press and from the
/// stored press since, so the first block after the un-bypass lifts it.
#[test]
fn a_live_lift_a_bypassed_device_refused_is_paid_after_the_un_bypass_over_a_stored_press() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(140, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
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
        "the un-bypass lifts the pedal once, and the stop owes nothing more"
    );
}

/// The player's lift a bypassed device refused is owed over a stored press,
/// and a stop arriving in the un-bypass's drain owes the stored press's lift
/// too: the drain's end pays the player's lift first, and that one lift
/// answers the stop's, so the instrument is lifted exactly once.
#[test]
fn a_stop_in_the_un_bypass_drain_lifts_once_over_a_refused_live_lift() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(7, vec![timed_message(20, 0, control(64, 127))]));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send_in_one_drain([
        GraphCommand::SetBypass(7, false),
        GraphCommand::SetTransport(TransportState::default()),
    ]);
    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 0)],
        "the stored press, then one lift for both the player's lift and the stop"
    );
}

/// A stored lift and re-press under the player's foot leave the instrument
/// with the pedal down, however it got there: the stop spares it as the
/// player's, so the player's lift the bypassed device refused owes the lift
/// the un-bypass pays.
#[test]
fn a_refused_live_lift_after_a_stored_lift_and_re_press_under_the_foot_is_paid() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(schedule(
        7,
        vec![
            timed_message(100, 0, control(64, 0)),
            timed_message(110, 0, control(64, 127)),
        ],
    ));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "the player's press, the stored lift and re-press, and the lift the refused lift owed"
    );
}

/// The same law when a loop seam, not a stop, spares the re-pressed pedal.
#[test]
fn a_refused_live_lift_after_a_stored_re_press_a_loop_wrap_spared_is_paid() {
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
    harness.send(schedule(
        7,
        vec![
            timed_message(900, 0, control(64, 0)),
            timed_message(910, 0, control(64, 127)),
        ],
    ));
    for _ in 0..(LOOP_END as usize / BLOCK) + 1 {
        harness.render(BLOCK);
    }
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "the seam spares the pedal, and the refused lift owes the lift the un-bypass pays"
    );
}

/// With no stored press, the refused lift is still owed, and it reaches the
/// instrument ahead of anything else the block after the un-bypass carries.
#[test]
fn a_live_lift_a_bypassed_device_refused_lifts_the_instrument_first_after_the_un_bypass() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    harness.send_in_one_drain([
        GraphCommand::SetBypass(7, false),
        GraphCommand::SendMidiNote(7, note_on(60)),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::NoteOn(60),
        ],
        "the owed lift lands at the head of the first block, ahead of the next key"
    );
}

/// A refused Reset All Controllers ends the claim on every pedal of its
/// channel, and each pedal the player held there is lifted after the
/// un-bypass.
#[test]
fn a_live_reset_all_controllers_a_bypassed_device_refused_lifts_the_pedals_the_player_held() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.send(live_control(66, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(121, 0));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(66, 127),
            Delivered::Control(64, 0),
            Delivered::Control(66, 0),
        ],
        "the sustain and the sostenuto the player held are lifted; the soft pedal was never down"
    );
}

/// A refused All Notes Off moves nothing: it would not have lifted the pedal
/// on the instrument, and the player's foot may still be down.
#[test]
fn a_live_all_notes_off_a_bypassed_device_refused_leaves_the_players_pedal() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(live_control(123, 0));
    harness.render(BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    harness.send(schedule(7, vec![timed_message(200, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![Delivered::Control(64, 127), Delivered::Control(64, 127)],
        "no lift after the un-bypass, and the stop spares the stored press under the foot"
    );
}

/// A lift the device refuses because its buffer holds nothing but keys ends
/// the claim the same way, and is paid as soon as the buffer takes it.
#[test]
fn a_live_lift_a_buffer_full_of_keys_refused_is_paid_at_the_next_block() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, note_on(note)));
    }
    harness.send(live_control(64, 0));
    harness.render(BLOCK);
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, release_note(0, note, 0)));
    }
    harness.render(BLOCK);
    harness.send(schedule(7, vec![timed_message(260, 0, control(64, 127))]));
    harness.render(BLOCK * 2);
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    let controls: Vec<Delivered> = delivered(&received)
        .into_iter()
        .filter(|delivery| matches!(delivery, Delivered::Control(..)))
        .collect();
    assert_eq!(
        controls,
        vec![
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
            Delivered::Control(64, 127),
            Delivered::Control(64, 0),
        ],
        "the refused lift arrives a block late, and the stored press after it is the arrangement's"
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

/// Reset All Controllers and All Notes Off end the player's claim on their
/// channel's pedals, so a later stored press is the arrangement's and lifted.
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

fn lift_channels(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<i16> {
    messages(received)
        .into_iter()
        .filter(|(_, _, message)| *message == control(64, 0))
        .map(|(_, channel, _)| channel)
        .collect()
}

/// Reset All Controllers on one channel ends the player's claim on that
/// channel's pedals and no other's: a stop spares a stored press on a channel
/// the reset did not name, and lifts one stored after the reset on the
/// channel it did. A stored press ahead of the reset is answered by the reset
/// itself, which lifted the pedal.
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
    own.send(live_control_on(0, 64, 127));
    own.render(BLOCK);
    own.send(live_control_on(0, 121, 0));
    own.render(BLOCK);
    own.send(schedule(7, vec![timed_message(140, 0, control(64, 127))]));
    own.render(BLOCK);
    own.send(GraphCommand::SetTransport(TransportState::default()));
    own.render(BLOCK);

    assert_eq!(
        lift_channels(&reset),
        vec![0],
        "the reset handed channel 0's pedal back, so the stop lifts the stored press"
    );
}

/// The player's foot stays down through a locate: a stored press on the same
/// channel is owed a lift by the edge, and the edge settles it without lifting
/// the pedal under the player. The locate still releases the stored note, and
/// the player's own lift arrives afterwards.
#[test]
fn a_locate_leaves_a_live_sustain_down_and_the_players_lift_still_arrives() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(
        7,
        vec![
            timed_key(2, 60, true),
            timed_message(2, 0, control(64, 127)),
        ],
    ));
    harness.render(BLOCK);
    harness.send(live_control(64, 127));
    harness.render(BLOCK);
    harness.send(GraphCommand::SeekFrames(1_000));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received),
        vec![
            Delivered::NoteOn(60),
            Delivered::Control(64, 127),
            Delivered::Control(64, 127),
            Delivered::NoteOff(60),
        ],
        "the locate releases the stored note and lifts nothing under the player's foot"
    );

    harness.send(live_control(64, 0));
    harness.render(BLOCK);

    assert_eq!(
        delivered(&received)[4..],
        [Delivered::Control(64, 0)],
        "the player's own lift reaches the instrument"
    );
}

/// No edge moves the player's wheel: a bend played live stays where the
/// player left it through a locate and a loop wrap. Both edges release the
/// stored note they leave behind, which shows each of them ran.
#[test]
fn a_live_pitch_bend_is_not_moved_by_a_locate_or_a_loop_wrap() {
    const LOOP_END: u64 = 1_024;
    const LOCATE_TO: u64 = 512;
    const BLOCK: usize = 64;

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
        MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value: 12_000 }),
    ));
    harness.send(schedule(
        7,
        vec![timed_key(100, 60, true), timed_key(900, 62, true)],
    ));
    harness.render(BLOCK);
    harness.render(BLOCK);
    harness.send(GraphCommand::SeekFrames(LOCATE_TO));
    for _ in 0..=((LOOP_END - LOCATE_TO) as usize / BLOCK) {
        harness.render(BLOCK);
    }

    assert_eq!(
        keys(&received)
            .into_iter()
            .map(|(_, note, is_note_on)| (note, is_note_on))
            .collect::<Vec<_>>(),
        vec![(60, true), (60, false), (62, true), (62, false)],
        "the locate released the first stored note and the seam the second"
    );
    assert_eq!(
        bends_delivered(&received),
        vec![12_000],
        "only the player's bend reached the instrument"
    );
}
