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
//! live marks so a later stored press is lifted at the next edge. A player's
//! lift, or Reset All Controllers, that the device refuses at the door still
//! ends the claim, and each pedal it covered is owed a lift the device is
//! handed as soon as it next reads its queue (`owed_live`), because the
//! instrument still has it down. The renderer sends a value-0 pedal when input
//! stops reaching a device. A controller that is not a pedal keeps the value
//! it last applied, on both carriers.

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
    /// the device was handed and never from stored ones. A lift an edge owes
    /// is not paid for a pedal the player holds: the foot is theirs.
    live: [u16; 3],
    /// Pedals a live message still waiting in the device's queue moves, and
    /// which way (`queued_live_down`). The claim follows only once the queue
    /// reaches the instrument: a bypass can discard it and a full buffer can
    /// shed a press, and a mark for a press the instrument never received
    /// would spare the next stored press its lift.
    queued_live: [u16; 3],
    queued_live_down: [u16; 3],
    /// Pedals the player's claim covered when the device refused the lift, or
    /// the Reset All Controllers, that ended it: the instrument still has them
    /// down, so each is owed a lift at the head of the first block the device
    /// is handed.
    owed_live: [u16; 3],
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

    /// Note one live channel message queued for the device, with the same
    /// engaged reading a stored event gets. It moves the pedals the player
    /// holds only once [`Self::confirm_queued_live`] finds it delivered; a
    /// stored press on a channel the player holds is not lifted by an edge.
    ///
    /// Reset All Controllers lifts the channel's pedals on the instrument, and
    /// All Notes Off does not (MIDI 1.0: it releases notes, and a note the
    /// sustain holds goes on sounding). Both end the player's claim on the
    /// channel's pedals for the transport's edges, so a stored press after
    /// either is lifted at the next edge.
    pub fn queue_live(&mut self, event: &MidiNoteEvent) {
        if let MidiChannelMessage::ControlChange { controller, .. } = event.message {
            if controller == CC_RESET_ALL_CONTROLLERS || controller == CC_ALL_NOTES_OFF {
                self.queue_live_channel_release(event.channel);
                return;
            }
        }
        let Some((pedal, bit, engaged)) = pedal_reading(event) else {
            return;
        };
        self.queued_live[pedal] |= bit;
        if engaged {
            self.queued_live_down[pedal] |= bit;
        } else {
            self.queued_live_down[pedal] &= !bit;
        }
    }

    fn queue_live_channel_release(&mut self, channel: i16) {
        let Some(bit) = channel_bit(channel) else {
            return;
        };
        for queued in &mut self.queued_live {
            *queued |= bit;
        }
        for down in &mut self.queued_live_down {
            *down &= !bit;
        }
    }

    /// Note one live message the device refused at the door. A refused press
    /// reached nothing and claims nothing, and a refused All Notes Off leaves
    /// the pedal down and the foot where it was. A refused lift, or Reset All
    /// Controllers, still ends the player's claim on its pedal and channel
    /// (every pedal of the channel for Reset All Controllers), and each pedal
    /// that claim covered, a press still queued included, is owed a lift: the
    /// instrument has it down, and the message that would have lifted it
    /// never arrived.
    pub fn refuse_live(&mut self, event: &MidiNoteEvent) {
        if let MidiChannelMessage::ControlChange { controller, .. } = event.message {
            if controller == CC_RESET_ALL_CONTROLLERS {
                if let Some(bit) = channel_bit(event.channel) {
                    for pedal in 0..PEDALS.len() {
                        self.end_live_claim_owing_lift(pedal, bit);
                    }
                }
                return;
            }
        }
        let Some((pedal, bit, false)) = pedal_reading(event) else {
            return;
        };
        self.end_live_claim_owing_lift(pedal, bit);
    }

    /// End the claim on one pedal and channel, owing a lift if it held one.
    /// The pedal is marked queued up, so a press queued ahead of the refusal
    /// does not claim it again once delivered.
    fn end_live_claim_owing_lift(&mut self, pedal: usize, bit: u16) {
        let claimed = self.live[pedal] | (self.queued_live[pedal] & self.queued_live_down[pedal]);
        self.owed_live[pedal] |= claimed & bit;
        self.live[pedal] &= !bit;
        self.queued_live[pedal] |= bit;
        self.queued_live_down[pedal] &= !bit;
    }

    /// Settle the queued live messages against the events the instrument was
    /// handed. A queued lift ends the claim: no full buffer sheds a lift or a
    /// channel mode message. A queued press claims the pedal only if a press
    /// of it on that channel is among `delivered`; a press the buffer shed
    /// leaves the claim as it was.
    pub fn confirm_queued_live(&mut self, delivered: &[MidiNoteEvent]) {
        if self.queued_live == [0; 3] {
            return;
        }
        let mut delivered_down = [0u16; 3];
        for event in delivered {
            if let Some((pedal, bit, true)) = pedal_reading(event) {
                delivered_down[pedal] |= bit;
            }
        }
        for (pedal, live) in self.live.iter_mut().enumerate() {
            let queued = self.queued_live[pedal];
            let down = self.queued_live_down[pedal];
            *live &= !(queued & !down);
            *live |= queued & down & delivered_down[pedal];
        }
        self.forget_queued_live();
    }

    /// Forget the queued live messages, discarded unread with the queue that
    /// held them: the instrument never received them, so the claim stands as
    /// it was.
    pub fn forget_queued_live(&mut self) {
        self.queued_live = [0; 3];
        self.queued_live_down = [0; 3];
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
                if self.queued_live[pedal] & bit != 0 {
                    // The player moved it in a message still queued: decided
                    // by the first payment after that queue is delivered or
                    // discarded.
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

    /// Pay the lifts refused live messages left owed through `push`,
    /// answering whether any was queued. A lift `push` refuses stays owed, as
    /// [`Self::pay_owed`] keeps it. A paid lift also settles a stored press of
    /// the same pedal, because the instrument has it up now.
    pub fn pay_owed_live(&mut self, mut push: impl FnMut(MidiNoteEvent) -> bool) -> bool {
        let mut queued = false;
        for (pedal, controller) in PEDALS.into_iter().enumerate() {
            for channel in 0..MIDI_CHANNELS {
                let bit = 1u16 << channel;
                if self.owed_live[pedal] & bit == 0 {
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
                self.owed_live[pedal] &= !bit;
                self.engaged[pedal] &= !bit;
                queued = true;
            }
        }
        queued
    }

    /// Whether a refused live message left any lift owed.
    pub fn owes_live_lifts(&self) -> bool {
        self.owed_live.iter().any(|owed| *owed != 0)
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
    Some((pedal, channel_bit(channel)?))
}

fn channel_bit(channel: i16) -> Option<u16> {
    if !(0..MIDI_CHANNELS).contains(&channel) {
        return None;
    }
    Some(1u16 << channel)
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

    fn deliver_live(pedals: &mut StoredPedals, event: MidiNoteEvent) {
        pedals.queue_live(&event);
        pedals.confirm_queued_live(&[event]);
    }

    /// Reset All Controllers ends the player's claim on its own channel and
    /// no other.
    #[test]
    fn a_reset_on_one_channel_ends_the_players_claim_there_and_leaves_channel_0s() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        deliver_live(&mut pedals, control(3, 64, 127));
        deliver_live(&mut pedals, control(3, CC_RESET_ALL_CONTROLLERS, 0));
        pedals.track(&control(0, 64, 127));
        pedals.track(&control(3, 64, 127));

        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![(
                3,
                MidiChannelMessage::ControlChange {
                    controller: 64,
                    value: 0
                }
            )],
            "channel 3's stored press is lifted; channel 0's stays under the player's foot"
        );
    }

    /// A lift refused behind a press still queued owes the lift the press will
    /// need, and the press, once delivered, claims nothing: a stored press
    /// after it is the arrangement's.
    #[test]
    fn a_lift_refused_behind_a_queued_press_owes_its_lift_and_leaves_no_claim() {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&control(0, 64, 127));
        pedals.refuse_live(&control(0, 64, 0));
        pedals.confirm_queued_live(&[control(0, 64, 127)]);

        let mut paid = Vec::new();
        assert!(pedals.pay_owed_live(|event| {
            paid.push((event.channel, event.message));
            true
        }));
        assert_eq!(
            paid,
            vec![(
                0,
                MidiChannelMessage::ControlChange {
                    controller: 64,
                    value: 0
                }
            )]
        );
        assert!(!pedals.owes_live_lifts());

        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();
        assert_eq!(lifts(&mut pedals).len(), 1, "the stored press is lifted");
    }

    /// A lift owed while the player's press is still queued waits for that
    /// queue: delivered, the press is the player's and the lift is settled
    /// without reaching the instrument; shed, the lift is paid.
    #[test]
    fn a_lift_owed_under_a_queued_live_press_waits_for_its_delivery() {
        for (delivered, expected_lifts) in [(true, 0), (false, 1)] {
            let mut pedals = StoredPedals::default();
            pedals.track(&control(0, 64, 127));
            pedals.queue_live(&control(0, 64, 127));
            pedals.owe_lifts();

            assert!(
                lifts(&mut pedals).is_empty(),
                "nothing is paid while queued"
            );
            assert!(pedals.owes_lifts());

            let survivors = if delivered {
                vec![control(0, 64, 127)]
            } else {
                Vec::new()
            };
            pedals.confirm_queued_live(&survivors);

            assert_eq!(lifts(&mut pedals).len(), expected_lifts);
            assert!(!pedals.owes_lifts());
        }
    }
}
