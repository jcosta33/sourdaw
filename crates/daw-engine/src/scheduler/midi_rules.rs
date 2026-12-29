//! Shared scheduler-side MIDI constants and channel-message predicates.

use crate::plugin_slot::MidiChannelMessage;

/// MIDI channels a note can sound on — the sixteen addresses
/// [`NoteAddressSet`] holds a bit per.
pub(in crate::scheduler) const MIDI_CHANNELS: i16 = 16;
/// The member channel a note's `i16` channel names, or `None` for a channel
/// MIDI itself has no address for — the same addresses [`NoteAddressSet`]
/// refuses, and the same ones the note store will not take. Shared by every
/// body that addresses its instrument per channel, so one reading of an
/// unaddressable channel serves them all.
pub(in crate::scheduler) fn member_channel(channel: i16) -> Option<u8> {
    if !(0..MIDI_CHANNELS).contains(&channel) {
        return None;
    }
    Some(channel as u8)
}
/// The full-scale 7-bit MIDI velocity, which is the divisor that turns the
/// figure a producer wrote into the `0..1` fraction the instrument takes.
///
/// The same divisor the web runtime applies on the way in
/// (`velocityTransform` in `scheduleMidiNotes.ts`), so one performance sounds
/// at one dynamic on both runtimes.
pub(in crate::scheduler) const MIDI_VELOCITY_FULL_SCALE: f32 = 127.0;

/// The full-scale 7-bit controller value, the divisor that turns a continuous
/// controller's byte into the `0..1` position an instrument takes.
///
/// The same divisor the web runtime applies to CC64 before it reaches the
/// Grand Boule node (`controlChange.normalized` in `handleWebMidiCC.ts`), so
/// one pedal sweep lands on one damper curve on both runtimes.
pub(in crate::scheduler) const MIDI_CONTROLLER_FULL_SCALE: f32 = 127.0;

/// Where a MIDI switch controller reads as engaged, per the specification's
/// 0..=63 off / 64..=127 on split.
pub(in crate::scheduler) const MIDI_SWITCH_THRESHOLD: u8 = 64;

/// The registered- and non-registered-parameter controllers: the NRPN and RPN
/// selects (99, 98, 101, 100), Data Entry (6, 38) and Data Increment and
/// Decrement (96, 97).
pub(in crate::scheduler) const REGISTERED_PARAMETER_CONTROLLERS: [u8; 8] =
    [99, 98, 101, 100, 6, 38, 96, 97];

/// The RPN select controllers, in the order MIDI RP-015 nulls the selection.
pub(in crate::scheduler) const RPN_SELECT_CONTROLLERS: [u8; 2] = [101, 100];

/// The value RP-015 writes to both RPN selects to null the selection.
pub(in crate::scheduler) const RPN_NULL_SELECT_VALUE: u8 = 127;

/// Whether a live channel message makes a chase banked earlier in the drain on
/// its channel stale.
///
/// Reset All Controllers returns every controller, bend and pressure the chase
/// restored, except the controllers MIDI RP-015 leaves as they were
/// ([`reset_all_controllers_leaves_unchanged`]) and the registered-parameter
/// family, whose data restore stays: RP-015 nulls the RPN/NRPN selection and
/// keeps the parameter data, so
/// [`AudioScheduler::supersede_banked_chases`] keeps the channel's banked
/// registered-parameter block and ends it on the null selection. The chase of
/// an exempted controller still restores state the reset did not touch. A
/// registered-parameter message changes which parameter the channel's Data
/// Entry means, so it outdates the whole banked registered-parameter block: a
/// fragment of it delivered behind the player's message would write the chased
/// data under the player's selection. Any other message outdates only a chase
/// of the same state.
pub(in crate::scheduler) fn live_message_supersedes_chase(
    live: MidiChannelMessage,
    banked: MidiChannelMessage,
) -> bool {
    if is_control_change(live, CC_RESET_ALL_CONTROLLERS) {
        return reset_all_controllers_changes(banked) && !is_registered_parameter_message(banked);
    }
    if is_registered_parameter_message(live) {
        return is_registered_parameter_message(banked);
    }
    same_message_key(banked, live)
}

/// Whether a Reset All Controllers resets the state `message` restored.
///
/// MIDI RP-015 leaves bank select (0, 32), volume (7), pan (10), sound
/// controllers (70 to 79) and effect depths (91 to 95) as they were, and
/// channel mode messages (120 to 127) are never banked as a chase. Everything
/// else is reset. The registered-parameter family is reset in its selection
/// alone: RP-015 nulls the RPN/NRPN selection while the parameter data stays,
/// so its chase is transformed to end on the null selection rather than
/// dropped ([`live_message_supersedes_chase`]).
pub(in crate::scheduler) fn reset_all_controllers_changes(message: MidiChannelMessage) -> bool {
    match message {
        MidiChannelMessage::ControlChange { controller, .. } => {
            !reset_all_controllers_leaves_unchanged(controller)
        }
        MidiChannelMessage::PitchBend { .. } | MidiChannelMessage::ChannelPressure { .. } => true,
        MidiChannelMessage::Note => false,
    }
}

pub(in crate::scheduler) fn reset_all_controllers_leaves_unchanged(controller: u8) -> bool {
    controller == 0
        || controller == 32
        || controller == 7
        || controller == 10
        || (70..=79).contains(&controller)
        || (91..=95).contains(&controller)
}

pub(in crate::scheduler) fn is_control_change(message: MidiChannelMessage, number: u8) -> bool {
    matches!(message, MidiChannelMessage::ControlChange { controller, .. } if controller == number)
}

pub(in crate::scheduler) fn is_registered_parameter_message(message: MidiChannelMessage) -> bool {
    matches!(
        message,
        MidiChannelMessage::ControlChange { controller, .. }
            if REGISTERED_PARAMETER_CONTROLLERS.contains(&controller)
    )
}

/// Whether two channel messages write the same state: the same controller, or
/// both a bend, or both channel pressure.
pub(in crate::scheduler) fn same_message_key(
    left: MidiChannelMessage,
    right: MidiChannelMessage,
) -> bool {
    match (left, right) {
        (
            MidiChannelMessage::ControlChange { controller: a, .. },
            MidiChannelMessage::ControlChange { controller: b, .. },
        ) => a == b,
        (MidiChannelMessage::PitchBend { .. }, MidiChannelMessage::PitchBend { .. }) => true,
        (
            MidiChannelMessage::ChannelPressure { .. },
            MidiChannelMessage::ChannelPressure { .. },
        ) => true,
        _ => false,
    }
}

/// The damper pedal's controller number.
pub(in crate::scheduler) const CC_SUSTAIN_PEDAL: u8 = 64;

/// The sostenuto pedal's controller number.
pub(in crate::scheduler) const CC_SOSTENUTO_PEDAL: u8 = 66;

/// The una corda (soft) pedal's controller number.
pub(in crate::scheduler) const CC_UNA_CORDA_PEDAL: u8 = 67;

/// The All Sound Off channel-mode message's controller number.
pub(in crate::scheduler) const CC_ALL_SOUND_OFF: u8 = 120;

/// The Reset All Controllers channel-mode message's controller number.
pub(in crate::scheduler) const CC_RESET_ALL_CONTROLLERS: u8 = 121;

/// The All Notes Off channel-mode message's controller number.
pub(in crate::scheduler) const CC_ALL_NOTES_OFF: u8 = 123;
