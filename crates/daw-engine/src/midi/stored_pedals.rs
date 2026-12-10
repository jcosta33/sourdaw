//! The pedals a device's note store has pressed, and the lifts a stop owes.
//!
//! A stored pedal is arrangement material, not the player's foot: the store
//! pressed it at a frame of the timeline, and a stop or a locate leaves behind
//! the frame its lift was written for exactly as it leaves a note-off behind.
//! Left down, it holds every note the stop released ringing under a stopped
//! transport. So a transport edge lifts the pedals stored playback pressed —
//! the law the Web Audio carrier keeps (`releaseStoredControllers.ts`) — and
//! nothing else: a pedal a player holds live arrives as a controller state
//! write ([`crate::scheduler::GraphCommand::SendMidiControl`]) or a live
//! channel message, never through the store. It is noted apart (`live`), only
//! so an edge does not lift it: a stored press on a channel the player holds
//! is settled without a lift reaching the instrument. The foot is the
//! player's only while input reaches the device: Reset All Controllers lifts
//! the channel's pedals on the instrument, and it and All Notes Off (which
//! releases notes but leaves a pedal down, MIDI 1.0) both clear the channel's
//! live marks so a later stored press is lifted at the next edge. The renderer
//! sends a value-0 pedal when input stops reaching a device. A controller that
//! is not a pedal keeps the value it last applied, on both carriers.

use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent};

/// The damper (sustain) pedal.
const CC_SUSTAIN: u8 = 64;
/// The sostenuto pedal.
const CC_SOSTENUTO: u8 = 66;
/// The una corda (soft) pedal.
const CC_SOFT: u8 = 67;
/// Where a MIDI switch controller reads as engaged.
const SWITCH_ENGAGED: u8 = 64;

/// Channel mode message: Reset All Controllers.
const CC_RESET_ALL_CONTROLLERS: u8 = 121;
/// Channel mode message: All Notes Off.
const CC_ALL_NOTES_OFF: u8 = 123;

const PEDALS: [u8; 3] = [CC_SUSTAIN, CC_SOSTENUTO, CC_SOFT];
const MIDI_CHANNELS: i16 = 16;

/// One bit per channel for each of the three pedals.
///
/// Inline and fixed, because the audio thread sets bits on every stored
/// controller it delivers and walks them on a stop.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StoredPedals {
    /// Pedals stored playback has pressed and not yet lifted.
    engaged: [u16; 3],
    /// Pedals a stop or a locate owes a lift, paid at the head of the first
    /// block the device is handed.
    owed: [u16; 3],
    /// Pedals the player holds down live, set from the live channel messages
    /// the device was handed and never from stored or chased ones. A lift an
    /// edge owes is not paid for a pedal the player holds: the foot is theirs.
    live: [u16; 3],
}

impl StoredPedals {
    /// Record what one delivered stored event does to the pedals.
    ///
    /// Sustain is a continuous position, so anything above 0 holds; the two
    /// switch pedals engage from the 64 the MIDI specification sets for a
    /// switch controller — the same reading stored playback gives a pedal on
    /// the Web Audio carrier (`isPianoPedalMoveEngaged`).
    pub fn track(&mut self, event: &MidiNoteEvent) {
        let Some((pedal, bit, engaged)) = pedal_reading(event) else {
            return;
        };
        if engaged {
            self.engaged[pedal] |= bit;
        } else {
            self.engaged[pedal] &= !bit;
        }
    }

    /// Record what one live channel message does to the pedals the player
    /// holds, with the same engaged reading a stored event gets. A stored
    /// press on a channel the player also holds is not lifted by an edge.
    ///
    /// Reset All Controllers lifts the channel's pedals on the instrument, and
    /// All Notes Off does not (MIDI 1.0: it releases notes, and a note the
    /// sustain holds goes on sounding). Both end the player's claim on the
    /// channel's pedals for the transport's edges, so a stored press after
    /// either is lifted at the next edge.
    pub fn track_live(&mut self, event: &MidiNoteEvent) {
        if let MidiChannelMessage::ControlChange { controller, .. } = event.message {
            if controller == CC_RESET_ALL_CONTROLLERS || controller == CC_ALL_NOTES_OFF {
                self.clear_live_channel(event.channel);
                return;
            }
        }
        let Some((pedal, bit, engaged)) = pedal_reading(event) else {
            return;
        };
        if engaged {
            self.live[pedal] |= bit;
        } else {
            self.live[pedal] &= !bit;
        }
    }

    fn clear_live_channel(&mut self, channel: i16) {
        if !(0..MIDI_CHANNELS).contains(&channel) {
            return;
        }
        let bit = 1u16 << channel;
        for live in &mut self.live {
            *live &= !bit;
        }
    }

    /// Owe a lift for every pedal stored playback holds down now.
    pub fn owe_lifts(&mut self) {
        for (owed, engaged) in self.owed.iter_mut().zip(self.engaged) {
            *owed |= engaged;
        }
    }

    /// Pay the owed lifts through `push`, oldest record first, answering
    /// whether any was queued.
    ///
    /// A pedal a later stored event already lifted is owed nothing. A lift
    /// `push` refuses stays owed and the pedal stays engaged, so the next
    /// block pays it: the pedal is down whether or not its lift found room,
    /// the same law a refused note-off keeps.
    pub fn pay_owed(&mut self, mut push: impl FnMut(MidiNoteEvent) -> bool) -> bool {
        let mut queued = false;
        for (pedal, controller) in PEDALS.into_iter().enumerate() {
            for channel in 0..MIDI_CHANNELS {
                let bit = 1u16 << channel;
                if self.owed[pedal] & bit == 0 {
                    continue;
                }
                if self.engaged[pedal] & bit == 0 {
                    self.owed[pedal] &= !bit;
                    continue;
                }
                if self.live[pedal] & bit != 0 {
                    // The player's foot is on it: settled as if paid, but no
                    // lift reaches the instrument.
                    self.owed[pedal] &= !bit;
                    self.engaged[pedal] &= !bit;
                    continue;
                }
                let lift = MidiNoteEvent::channel_message(
                    channel,
                    MidiChannelMessage::ControlChange {
                        controller,
                        value: 0,
                    },
                );
                if !push(lift) {
                    continue;
                }
                self.owed[pedal] &= !bit;
                self.engaged[pedal] &= !bit;
                queued = true;
            }
        }
        queued
    }

    /// Whether any lift is owed.
    pub fn owes_lifts(&self) -> bool {
        self.owed.iter().any(|owed| *owed != 0)
    }
}

/// The pedal, channel bit and engaged reading of a pedal message, or `None`
/// for anything else.
fn pedal_reading(event: &MidiNoteEvent) -> Option<(usize, u16, bool)> {
    let MidiChannelMessage::ControlChange { controller, value } = event.message else {
        return None;
    };
    let (pedal, bit) = pedal_bit(controller, event.channel)?;
    let engaged = if controller == CC_SUSTAIN {
        value > 0
    } else {
        value >= SWITCH_ENGAGED
    };
    Some((pedal, bit, engaged))
}

fn pedal_bit(controller: u8, channel: i16) -> Option<(usize, u16)> {
    let pedal = PEDALS.iter().position(|pedal| *pedal == controller)?;
    if !(0..MIDI_CHANNELS).contains(&channel) {
        return None;
    }
    Some((pedal, 1u16 << channel))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control(channel: i16, controller: u8, value: u8) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(
            channel,
            MidiChannelMessage::ControlChange { controller, value },
        )
    }

    fn lifts(pedals: &mut StoredPedals) -> Vec<(i16, MidiChannelMessage)> {
        let mut paid = Vec::new();
        pedals.pay_owed(|event| {
            paid.push((event.channel, event.message));
            true
        });
        paid
    }

    #[test]
    fn a_stop_lifts_exactly_the_pedals_stored_playback_holds_down() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 100));
        pedals.track(&control(3, 66, 127));
        pedals.track(&control(1, 67, 30)); // a switch below 64 holds nothing
        pedals.track(&control(2, 64, 90));
        pedals.track(&control(2, 64, 0)); // pressed then lifted by the lane
        pedals.track(&control(0, 1, 127)); // the mod wheel is no pedal

        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![
                (
                    0,
                    MidiChannelMessage::ControlChange {
                        controller: 64,
                        value: 0
                    }
                ),
                (
                    3,
                    MidiChannelMessage::ControlChange {
                        controller: 66,
                        value: 0
                    }
                ),
            ]
        );
        assert!(!pedals.owes_lifts());
        pedals.owe_lifts();
        assert!(lifts(&mut pedals).is_empty(), "a paid lift is owed once");
    }

    #[test]
    fn nothing_is_owed_without_a_transport_edge() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        assert!(lifts(&mut pedals).is_empty());
    }

    #[test]
    fn a_pedal_the_lane_lifts_before_payment_is_owed_nothing() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();
        pedals.track(&control(0, 64, 0));
        assert!(lifts(&mut pedals).is_empty());
        assert!(!pedals.owes_lifts());
    }

    #[test]
    fn a_refused_lift_stays_owed_and_the_pedal_stays_down() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(5, 64, 127));
        pedals.owe_lifts();

        assert!(!pedals.pay_owed(|_| false));
        assert!(pedals.owes_lifts());
        assert_eq!(lifts(&mut pedals).len(), 1);
    }
}
