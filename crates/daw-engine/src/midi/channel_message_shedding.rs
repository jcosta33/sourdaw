//! The one overflow rule for every fixed MIDI buffer between the note store
//! and a plugin.
//!
//! Channel messages ride the same fixed [`MidiEventBuffer`] as keys, so a
//! block dense with controller moves can leave no slot for a note-off or a
//! pedal lift — and a lost note-off is a hung key, a lost lift a pedal held
//! down with nothing left to raise it. Hardware and DAW MIDI thinning sheds
//! controller data, never a release: a superseded controller value is
//! redundant, because only the latest one per controller is heard once the
//! block lands. So:
//!
//! - a key, a pedal lift (sustain, sostenuto or soft below 64) and a channel
//!   mode message (controllers 120 to 127, all-notes-off among them) are never
//!   shed — they are *held* events;
//! - before anything else is dropped, a value a later message on the same
//!   channel's controller, pressure or wheel replaces is shed (coalescing);
//! - only then is the oldest standing controller or pressure value shed, and
//!   last a standing bend.
//!
//! A buffer holding nothing but held events still refuses, and its caller
//! keeps what it owes (a key stays in the sounding set, a lift stays owed).
//!
//! A push may also name a prefix of the queue whose pedal presses it must not
//! shed ([`push_sparing_pedal_presses`]): a transport edge decides the
//! player's claim on a pedal from the press queued ahead of it, and no later
//! push may falsify that decision. With nothing else to shed, the push is
//! refused.
//!
//! Allocation-free: one fixed mark array on the stack and bounded loops over
//! at most [`MIDI_EVENT_BUFFER_CAPACITY`] events.

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::midi_fx::{MidiEventBuffer, MIDI_EVENT_BUFFER_CAPACITY};
use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent};

const PEDALS: [u8; 3] = [64, 66, 67];
const PEDAL_ENGAGED: u8 = 64;
const FIRST_CHANNEL_MODE_CONTROLLER: u8 = 120;

/// What one channel message sets: a later message with the same key replaces
/// its value. Keys are never shed, so they have none.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SupersedeKey {
    Controller { channel: i16, controller: u8 },
    Pressure { channel: i16 },
    Bend { channel: i16 },
}

fn supersede_key(event: &MidiNoteEvent) -> Option<SupersedeKey> {
    let channel = event.channel;
    match event.message {
        MidiChannelMessage::Note => None,
        MidiChannelMessage::ControlChange { controller, .. } => Some(SupersedeKey::Controller {
            channel,
            controller,
        }),
        MidiChannelMessage::ChannelPressure { .. } => Some(SupersedeKey::Pressure { channel }),
        MidiChannelMessage::PitchBend { .. } => Some(SupersedeKey::Bend { channel }),
    }
}

/// Whether `event` is never shed: a key, a pedal lift, or a channel mode
/// message. A lift is what releases every note the pedal holds, and the
/// engine records it delivered once it is queued, so shedding it afterwards
/// would leave the pedal down with nothing owing its lift.
pub fn is_held_event(event: &MidiNoteEvent) -> bool {
    match event.message {
        MidiChannelMessage::Note => true,
        MidiChannelMessage::ControlChange { controller, value } => {
            controller >= FIRST_CHANNEL_MODE_CONTROLLER
                || (PEDALS.contains(&controller) && value < PEDAL_ENGAGED)
        }
        MidiChannelMessage::ChannelPressure { .. } | MidiChannelMessage::PitchBend { .. } => false,
    }
}

fn sheddable_key(event: &MidiNoteEvent) -> Option<SupersedeKey> {
    if is_held_event(event) {
        return None;
    }
    supersede_key(event)
}

/// Whether the rule above may ever shed `event`.
pub(crate) fn is_sheddable(event: &MidiNoteEvent) -> bool {
    sheddable_key(event).is_some()
}

const CHANNELS: usize = 16;
/// Per channel: 128 controllers, then pressure, then the wheel.
const KEYS_PER_CHANNEL: usize = 130;
const KEY_WORDS: usize = (CHANNELS * KEYS_PER_CHANNEL).div_ceil(64);

impl SupersedeKey {
    /// This key's bit in [`SeenKeys`]; `None` off the sixteen MIDI channels,
    /// where nothing is coalesced.
    fn bit(self) -> Option<usize> {
        let (channel, slot) = match self {
            Self::Controller {
                channel,
                controller,
            } => (channel, usize::from(controller)),
            Self::Pressure { channel } => (channel, 128),
            Self::Bend { channel } => (channel, 129),
        };
        let channel = usize::try_from(channel)
            .ok()
            .filter(|&channel| channel < CHANNELS)?;
        Some(channel * KEYS_PER_CHANNEL + slot)
    }
}

/// The keys a later message has already set, as one fixed bit set.
struct SeenKeys([u64; KEY_WORDS]);

impl SeenKeys {
    /// Record `key` seen, answering whether it had been seen already.
    fn insert(&mut self, key: SupersedeKey) -> bool {
        let Some(bit) = key.bit() else {
            return false;
        };
        let mask = 1 << (bit % 64);
        let seen = self.0[bit / 64] & mask != 0;
        self.0[bit / 64] |= mask;
        seen
    }
}

#[cfg(test)]
thread_local! {
    static VISITED_EVENTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// How many queued events the shedding scan has visited on this thread.
#[cfg(test)]
fn visited_events() -> usize {
    VISITED_EVENTS.with(std::cell::Cell::get)
}

#[cfg(test)]
fn note_visit() {
    VISITED_EVENTS.with(|visited| visited.set(visited.get() + 1));
}

#[cfg(not(test))]
fn note_visit() {}

/// Which queued events a later message on the same key replaces — `incoming`
/// counting as the latest of all. One pass from the newest end.
fn superseded_events(
    events: &[MidiNoteEvent],
    incoming: Option<&MidiNoteEvent>,
) -> [bool; MIDI_EVENT_BUFFER_CAPACITY] {
    let mut seen = SeenKeys([0; KEY_WORDS]);
    if let Some(key) = incoming.and_then(supersede_key) {
        seen.insert(key);
    }
    let mut superseded = [false; MIDI_EVENT_BUFFER_CAPACITY];
    for (index, event) in events.iter().enumerate().rev() {
        note_visit();
        if let Some(key) = supersede_key(event) {
            superseded[index] = seen.insert(key);
        }
    }
    superseded
}

/// Whether `event` presses a pedal (sustain, sostenuto or soft at 64 or
/// above), which is a sheddable value rather than a held lift.
fn is_pedal_press(event: &MidiNoteEvent) -> bool {
    matches!(
        event.message,
        MidiChannelMessage::ControlChange { controller, value }
            if PEDALS.contains(&controller) && value >= PEDAL_ENGAGED
    )
}

/// Mark sheddable channel messages, oldest first, until `wanted` are marked
/// or none `admits` remain. A pedal press among the first `spared_prefix`
/// events is never marked. Returns how many it marked.
fn mark_oldest(
    events: &[MidiNoteEvent],
    marks: &mut [bool; MIDI_EVENT_BUFFER_CAPACITY],
    spared_prefix: usize,
    wanted: usize,
    admits: impl Fn(usize, SupersedeKey) -> bool,
) -> usize {
    let mut marked = 0;
    for (index, event) in events.iter().enumerate() {
        if marked == wanted {
            break;
        }
        let Some(key) = sheddable_key(event) else {
            continue;
        };
        if index < spared_prefix && is_pedal_press(event) {
            continue;
        }
        if !marks[index] && admits(index, key) {
            marks[index] = true;
            marked += 1;
        }
    }
    marked
}

/// Free up to `needed` slots, `incoming` being the event that will take the
/// first of them (it counts as the latest value of its own key). A pedal
/// press among the first `spared_prefix` events is not shed for it. Answers
/// how many it shed.
fn shed_for(
    events: &mut MidiEventBuffer,
    needed: usize,
    spared_prefix: usize,
    incoming: Option<&MidiNoteEvent>,
) -> usize {
    let free = events.capacity() - events.len();
    if free >= needed || events.sheddable_count() == 0 {
        return 0;
    }
    let wanted = needed - free;
    let mut marks = [false; MIDI_EVENT_BUFFER_CAPACITY];
    let slice = events.as_slice();
    let superseded = superseded_events(slice, incoming);
    let mut shed = mark_oldest(slice, &mut marks, spared_prefix, wanted, |index, _| {
        superseded[index]
    });
    shed += mark_oldest(slice, &mut marks, spared_prefix, wanted - shed, |_, key| {
        !matches!(key, SupersedeKey::Bend { .. })
    });
    shed += mark_oldest(slice, &mut marks, spared_prefix, wanted - shed, |_, _| true);

    let mut index = 0;
    events.retain_mut(|_| {
        let keep = !marks[index];
        index += 1;
        keep
    });
    shed
}

/// Free at least `needed` slots by the rule above, and answer how many
/// channel messages it shed. Held events are never shed, so a buffer of them
/// alone may stay short of room.
pub fn shed_channel_messages_for_room(events: &mut MidiEventBuffer, needed: usize) -> usize {
    shed_for(events, needed, 0, None)
}

/// What one [`push_keeping_held_events`] did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PushOutcome {
    /// Whether the event reached the buffer.
    pub pushed: bool,
    /// How many queued channel messages were shed to make room for it.
    pub shed: usize,
}

impl PushOutcome {
    /// Every event this push lost — shed or refused — which is what the
    /// caller counts as overflow.
    pub fn lost(self) -> u64 {
        self.shed as u64 + u64::from(!self.pushed)
    }
}

/// Append `event`, and when the buffer is full make room by the rule above
/// first. A sheddable channel message is itself shed rather than pushing out
/// a held event: with nothing sheddable queued, it is refused.
pub fn push_keeping_held_events(events: &mut MidiEventBuffer, event: MidiNoteEvent) -> PushOutcome {
    push_sparing_pedal_presses(events, event, 0)
}

/// [`push_keeping_held_events`] that never sheds a pedal press among the
/// first `spared_prefix` queued events. A transport edge decides the
/// player's claim on a pedal from the press queued ahead of it, so a later
/// push must not take that press away: with nothing else to shed, `event` is
/// refused.
pub(crate) fn push_sparing_pedal_presses(
    events: &mut MidiEventBuffer,
    event: MidiNoteEvent,
    spared_prefix: usize,
) -> PushOutcome {
    if events.try_push(event) {
        return PushOutcome {
            pushed: true,
            shed: 0,
        };
    }
    let shed = shed_for(events, 1, spared_prefix, Some(&event));
    PushOutcome {
        pushed: events.try_push(event),
        shed,
    }
}

/// [`push_keeping_held_events`], counting every event the push lost — shed
/// or refused — as scheduler buffer overflow. Answers whether `event` was
/// queued.
pub fn queue_keeping_held_events(
    events: &mut MidiEventBuffer,
    event: MidiNoteEvent,
    diagnostics: &mut ActiveMidiRtDiagnostics,
) -> bool {
    queue_sparing_pedal_presses(events, event, 0, diagnostics)
}

/// [`push_sparing_pedal_presses`], counting every event the push lost as
/// scheduler buffer overflow. Answers whether `event` was queued.
pub(crate) fn queue_sparing_pedal_presses(
    events: &mut MidiEventBuffer,
    event: MidiNoteEvent,
    spared_prefix: usize,
    diagnostics: &mut ActiveMidiRtDiagnostics,
) -> bool {
    let outcome = push_sparing_pedal_presses(events, event, spared_prefix);
    diagnostics.record_scheduler_event_buffer_overflow(outcome.lost());
    outcome.pushed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control(controller: u8, value: u8) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(0, MidiChannelMessage::ControlChange { controller, value })
    }

    fn bend(value: u16) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value })
    }

    fn messages(events: &MidiEventBuffer) -> Vec<MidiChannelMessage> {
        events.iter().map(|event| event.message).collect()
    }

    #[test]
    fn a_buffer_with_room_sheds_nothing() {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(control(1, 10)));

        assert_eq!(shed_channel_messages_for_room(&mut events, 2), 0);
        assert_eq!(events.len(), 1);
    }

    /// The oldest superseded values go first; the latest value of every
    /// controller and the latest bend stay, in their order.
    #[test]
    fn superseded_values_are_shed_oldest_first_and_every_latest_value_stays() {
        let mut events = MidiEventBuffer::new();
        for value in 0..(MIDI_EVENT_BUFFER_CAPACITY - 4) as u8 {
            assert!(events.try_push(control(1 + value % 3, value)));
        }
        assert!(events.try_push(bend(100)));
        assert!(events.try_push(control(7, 90)));
        assert!(events.try_push(bend(200)));
        assert!(events.try_push(control(64, 127)));

        assert_eq!(shed_channel_messages_for_room(&mut events, 2), 2);

        let kept = messages(&events);
        assert_eq!(kept.len(), MIDI_EVENT_BUFFER_CAPACITY - 2);
        assert_eq!(
            kept[0],
            MidiChannelMessage::ControlChange {
                controller: 3,
                value: 2
            }
        );
        assert_eq!(
            kept[kept.len() - 4..],
            [
                MidiChannelMessage::PitchBend { value: 100 },
                MidiChannelMessage::ControlChange {
                    controller: 7,
                    value: 90
                },
                MidiChannelMessage::PitchBend { value: 200 },
                MidiChannelMessage::ControlChange {
                    controller: 64,
                    value: 127
                },
            ]
        );
    }

    /// With nothing superseded, a standing controller value goes before a
    /// standing bend, the oldest first.
    #[test]
    fn with_nothing_superseded_the_oldest_controller_goes_before_the_bend() {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(bend(4000)));
        for controller in 0..(MIDI_EVENT_BUFFER_CAPACITY - 1) as u8 {
            assert!(events.try_push(control(controller, 1)));
        }

        assert_eq!(shed_channel_messages_for_room(&mut events, 1), 1);

        let kept = messages(&events);
        assert_eq!(kept[0], MidiChannelMessage::PitchBend { value: 4000 });
        assert_eq!(
            kept[1],
            MidiChannelMessage::ControlChange {
                controller: 1,
                value: 1
            }
        );
    }

    #[test]
    fn keys_are_never_shed() {
        let mut events = MidiEventBuffer::new();
        for note in 0..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(MidiNoteEvent {
                note,
                ..MidiNoteEvent::channel_message(0, MidiChannelMessage::Note)
                voice_id: None,
            }));
        }

        assert_eq!(shed_channel_messages_for_room(&mut events, 2), 0);
        assert_eq!(events.len(), MIDI_EVENT_BUFFER_CAPACITY);
    }

    fn key(note: u8, is_note_on: bool) -> MidiNoteEvent {
        MidiNoteEvent {
            note,
            is_note_on,
            voice_id: None,
            ..MidiNoteEvent::channel_message(0, MidiChannelMessage::Note)
        }
    }

    /// The oldest message is the only value its controller has, so it is the
    /// latest one: superseded moves of another controller go first even
    /// though they are younger.
    #[test]
    fn an_oldest_value_that_still_stands_outlives_younger_superseded_ones() {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(control(7, 99)));
        for value in 0..(MIDI_EVENT_BUFFER_CAPACITY - 1) as u8 {
            assert!(events.try_push(control(1, value)));
        }

        assert_eq!(shed_channel_messages_for_room(&mut events, 2), 2);

        let kept = messages(&events);
        assert_eq!(
            kept[0],
            MidiChannelMessage::ControlChange {
                controller: 7,
                value: 99
            }
        );
        assert_eq!(
            kept[1],
            MidiChannelMessage::ControlChange {
                controller: 1,
                value: 2
            }
        );
    }

    /// A pedal lift is held like a key: a full block of newer standing values,
    /// none superseded, gives up its oldest standing value rather than the
    /// lone lift ahead of them all.
    #[test]
    fn a_lone_sustain_lift_is_never_shed() {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(control(64, 0)));
        for slot in 0..(MIDI_EVENT_BUFFER_CAPACITY - 1) {
            let message = MidiChannelMessage::ControlChange {
                controller: 1 + (slot % 8) as u8,
                value: 1,
            };
            assert!(events.try_push(MidiNoteEvent::channel_message((slot / 8) as i16, message)));
        }

        shed_channel_messages_for_room(&mut events, 2);

        assert_eq!(
            messages(&events)[0],
            MidiChannelMessage::ControlChange {
                controller: 64,
                value: 0
            }
        );
    }

    #[test]
    fn pedal_lifts_and_channel_mode_messages_are_held_and_presses_are_not() {
        assert!(is_held_event(&key(60, false)));
        assert!(is_held_event(&control(64, 0)));
        assert!(is_held_event(&control(66, 63)));
        assert!(is_held_event(&control(67, 10)));
        assert!(is_held_event(&control(123, 0)));
        assert!(!is_held_event(&control(64, 64)));
        assert!(!is_held_event(&control(1, 0)));
        assert!(!is_held_event(&bend(0)));
    }

    #[test]
    fn a_held_event_pushed_into_a_full_block_of_messages_takes_a_superseded_slot() {
        let mut events = MidiEventBuffer::new();
        for value in 0..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(control(1 + value % 2, value)));
        }

        let outcome = push_keeping_held_events(&mut events, key(60, false));

        assert_eq!(
            outcome,
            PushOutcome {
                pushed: true,
                shed: 1
            }
        );
        assert_eq!(outcome.lost(), 1);
        assert!(events
            .iter()
            .any(|event| event.is_note() && event.note == 60));
    }

    /// A message pushed into a full block coalesces with the earlier value of
    /// its own controller before anything else goes.
    #[test]
    fn a_message_pushed_into_a_full_block_replaces_the_earlier_value_it_supersedes() {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(control(7, 1)));
        for controller in 10..(MIDI_EVENT_BUFFER_CAPACITY as u8 + 9) {
            assert!(events.try_push(control(controller, 1)));
        }

        let outcome = push_keeping_held_events(&mut events, control(7, 2));

        assert_eq!(
            outcome,
            PushOutcome {
                pushed: true,
                shed: 1
            }
        );
        let kept = messages(&events);
        assert!(!kept.contains(&MidiChannelMessage::ControlChange {
            controller: 7,
            value: 1
        }));
        assert_eq!(
            kept[0],
            MidiChannelMessage::ControlChange {
                controller: 10,
                value: 1
            }
        );
        assert_eq!(
            kept[kept.len() - 1],
            MidiChannelMessage::ControlChange {
                controller: 7,
                value: 2
            }
        );
    }

    #[test]
    fn a_block_of_held_events_refuses_and_sheds_nothing() {
        let mut events = MidiEventBuffer::new();
        for note in 0..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(key(note, true)));
        }

        let outcome = push_keeping_held_events(&mut events, key(0, false));

        assert_eq!(
            outcome,
            PushOutcome {
                pushed: false,
                shed: 0
            }
        );
        assert_eq!(outcome.lost(), 1);
    }

    /// A full buffer of held events has nothing to shed, so a refused push
    /// answers without visiting any queued event: a block of held events
    /// takes many refusals, and each must cost the same whatever the
    /// buffer holds.
    #[test]
    fn a_refused_push_into_a_block_of_held_events_visits_no_event() {
        let held_events = [
            key(60, true),
            key(60, false),
            control(64, 0),
            control(123, 0),
        ];
        let mut events = MidiEventBuffer::new();
        for slot in 0..MIDI_EVENT_BUFFER_CAPACITY {
            assert!(events.try_push(held_events[slot % held_events.len()]));
        }
        let visited_before = visited_events();

        let outcome = push_keeping_held_events(&mut events, key(61, false));

        assert_eq!(
            outcome,
            PushOutcome {
                pushed: false,
                shed: 0
            }
        );
        assert_eq!(visited_events() - visited_before, 0);
    }

    /// A full buffer of keys behind a protected live press: nothing else is
    /// sheddable, so the push is refused and the press stays; unprotected, the
    /// same push takes the press's slot.
    #[test]
    fn a_push_is_refused_rather_than_shedding_a_protected_press() {
        let press = control(64, 127);
        let fill = |events: &mut MidiEventBuffer| {
            assert!(events.try_push(press));
            for note in 1..MIDI_EVENT_BUFFER_CAPACITY as u8 {
                assert!(events.try_push(key(note, true)));
            }
        };
        let mut unprotected = MidiEventBuffer::new();
        fill(&mut unprotected);
        let mut protected = MidiEventBuffer::new();
        fill(&mut protected);

        let shed = push_sparing_pedal_presses(&mut unprotected, key(0, false), 0);
        let refused = push_sparing_pedal_presses(&mut protected, key(0, false), 1);

        assert_eq!(
            shed,
            PushOutcome {
                pushed: true,
                shed: 1
            }
        );
        assert_eq!(
            refused,
            PushOutcome {
                pushed: false,
                shed: 0
            }
        );
        assert_eq!(protected.as_slice()[0].message, press.message);
        assert_eq!(protected.len(), MIDI_EVENT_BUFFER_CAPACITY);
    }

    /// With a protected press queued, the push sheds another sheddable value
    /// instead, and the press stays.
    #[test]
    fn a_push_sheds_another_value_before_a_protected_press() {
        let press = control(64, 127);
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(press));
        assert!(events.try_push(control(1, 10)));
        for note in 2..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(key(note, true)));
        }

        let outcome = push_sparing_pedal_presses(&mut events, key(0, false), 1);

        assert_eq!(
            outcome,
            PushOutcome {
                pushed: true,
                shed: 1
            }
        );
        assert_eq!(events.as_slice()[0].message, press.message);
        assert!(
            !messages(&events).contains(&MidiChannelMessage::ControlChange {
                controller: 1,
                value: 10
            })
        );
    }

    /// A press the incoming one would supersede is still protected.
    #[test]
    fn a_protected_press_is_not_shed_for_the_press_that_supersedes_it() {
        let press = control(64, 127);
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(press));
        for note in 1..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(key(note, true)));
        }

        let outcome = push_sparing_pedal_presses(&mut events, control(64, 100), 1);

        assert!(!outcome.pushed);
        assert_eq!(events.as_slice()[0].message, press.message);
    }

    /// The prefix is a count of queued events: a press at the prefix itself is
    /// not protected, so the older press stays and the younger goes.
    #[test]
    fn a_press_at_the_prefix_boundary_is_shed_and_the_one_before_it_stays() {
        let protected = control(64, 127);
        let unprotected = control(66, 127);
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(protected));
        assert!(events.try_push(unprotected));
        for note in 2..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(key(note, true)));
        }

        let outcome = push_sparing_pedal_presses(&mut events, key(0, false), 1);

        assert_eq!(
            outcome,
            PushOutcome {
                pushed: true,
                shed: 1
            }
        );
        assert_eq!(events.as_slice()[0].message, protected.message);
        assert!(!messages(&events).contains(&unprotected.message));
    }

    /// A full buffer: `first`, then keys.
    fn full_buffer_with_first(first: MidiNoteEvent) -> MidiEventBuffer {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(first));
        for note in 1..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(key(note, true)));
        }
        events
    }

    /// A full buffer of keys behind one queued `first` event, pushed into
    /// with a key under a one-event spared prefix.
    fn push_a_key_behind(first: MidiNoteEvent) -> (PushOutcome, MidiEventBuffer) {
        let mut events = full_buffer_with_first(first);
        let outcome = push_sparing_pedal_presses(&mut events, key(0, false), 1);
        (outcome, events)
    }

    /// Room made for a caller with no spared prefix (the arpeggiator) takes a
    /// pedal press like any other sheddable value, and so does a plain push.
    #[test]
    fn room_and_plain_pushes_shed_a_pedal_press_like_any_other_value() {
        let press = control(64, 127);
        let mut room = full_buffer_with_first(press);
        assert_eq!(shed_channel_messages_for_room(&mut room, 1), 1);
        assert!(!messages(&room).contains(&press.message));

        let mut plain = full_buffer_with_first(press);
        let outcome = push_keeping_held_events(&mut plain, key(0, false));
        assert_eq!(
            outcome,
            PushOutcome {
                pushed: true,
                shed: 1
            }
        );
        assert!(!messages(&plain).contains(&press.message));
    }

    /// Only a pedal press is spared: any other controller, even at the top of
    /// its range, is an ordinary sheddable value inside the prefix.
    #[test]
    fn a_controller_that_is_no_pedal_in_the_spared_prefix_is_shed() {
        let wheel = control(1, 127);

        let (outcome, events) = push_a_key_behind(wheel);

        assert_eq!(
            outcome,
            PushOutcome {
                pushed: true,
                shed: 1
            }
        );
        assert!(!messages(&events).contains(&wheel.message));
    }

    /// All three pedals are spared, from the 64 that engages a switch pedal:
    /// the first value above a half press.
    #[test]
    fn every_pedal_press_from_64_up_is_spared_in_the_prefix() {
        for controller in [64, 66, 67] {
            for value in [64, 127] {
                let press = control(controller, value);

                let (outcome, events) = push_a_key_behind(press);

                assert!(!outcome.pushed, "pedal {controller} at {value}");
                assert_eq!(events.as_slice()[0].message, press.message);
            }
        }
    }

    /// The counter above observes the scan: a full buffer with one sheddable
    /// message is scanned whole.
    #[test]
    fn a_push_into_a_full_block_with_one_sheddable_message_scans_the_block() {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(control(1, 10)));
        for note in 1..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(key(note, true)));
        }
        let visited_before = visited_events();

        let outcome = push_keeping_held_events(&mut events, key(0, false));

        assert_eq!(
            outcome,
            PushOutcome {
                pushed: true,
                shed: 1
            }
        );
        assert_eq!(
            visited_events() - visited_before,
            MIDI_EVENT_BUFFER_CAPACITY
        );
    }
}
