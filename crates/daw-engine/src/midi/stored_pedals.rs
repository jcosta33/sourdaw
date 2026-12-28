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
//! live marks so a later stored press is lifted at the next edge. Apart from
//! that claim, the store follows which pedals the instrument has down
//! (`instrument_down`) from every pedal event it receives, live or stored: a
//! press holds one, and only a lift or Reset All Controllers it receives lets
//! one go, so All Notes Off leaves it. A player's lift, or Reset All
//! Controllers, that the device refuses at the door still ends the claim, and
//! each pedal the instrument has down, however it went down, is owed a lift
//! the device is handed as soon as it next reads its queue (`owed_live`). A
//! refused bend is owed the same way, as the channel's latest refused
//! position, and a refused Reset All Controllers owes the centred wheel it
//! would have set (`owed_bend`). A queue a bypass or a removal discards
//! unread is answered the same way: the lifts and the latest bend it
//! swallowed are owed, and so is a queued bend a full buffer shed before the
//! instrument read it. Input that stops reaching a device lifts nothing on its
//! own: the claim stands until a lift, a recentre or Reset All Controllers
//! reaches the instrument, or a release lets it go ([`StoredPedals::release_pedal`],
//! [`StoredPedals::release_wheel`]): the pedal the player claims or has down on
//! the instrument is lifted as their own lift would be, unless stored playback
//! holds it too (then only the claim ends), and a wheel the player left off
//! centre (`wheel_claim`) is recentred. A controller that is neither a pedal
//! nor the wheel keeps the value it last applied, on both carriers, and one
//! the device refused is owed as its latest value
//! ([`crate::midi::live_controllers::LiveControllers`]).

use crate::midi::channel_message_shedding::is_held_event;
use crate::midi_fx::MidiEventBuffer;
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
/// The sixteen MIDI channels, by index.
const CHANNELS: [i16; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const PEDAL_CHANNELS: usize = CHANNELS.len();
/// The wheel at rest, where Reset All Controllers returns it.
const PITCH_BEND_CENTRE: u16 = 8_192;

/// One bit per channel for each of the three pedals.
///
/// Inline and fixed, because the audio thread sets bits on every stored
/// controller it delivers and walks them on a stop.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StoredPedals {
    /// Pedals stored playback has pressed and the instrument has not since
    /// received a lift of, whoever sent the lift.
    engaged: [u16; 3],
    /// Pedals a queued lift or Reset All Controllers, the player's or an owed
    /// payment's, will lift with no stored press queued behind it. Once it is
    /// delivered the stored press is answered (`engaged` drops it); a discard
    /// forgets the mark, so a lift that never arrived settles nothing.
    lifted_in_queue: [u16; 3],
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
    /// How many sheddable stored presses of each pedal on each channel were
    /// queued behind the player's queued press of it, saturating. A full
    /// buffer sheds the older of two values on one controller first, so the
    /// sheddable presses of a pedal that reach the instrument are always its
    /// latest: the player's sheddable press arrived only if more of them
    /// arrive than were queued behind it. A held press (a sustain half-press,
    /// below 64) is never shed, so it counts on neither side.
    stored_presses_behind_live: [[u8; 16]; 3],
    /// Pedals with a held live press queued since the claim last ended: the
    /// shedding rule never drops one, so it reaches the instrument unless the
    /// queue is discarded.
    queued_live_held_press: [u16; 3],
    /// Pedals whose queued live press was in the queue when the drain ended
    /// and so is never shed after it ([`Self::spare_queued_presses`]): the
    /// stored presses the render queues behind it are shed first, which the
    /// count in `stored_presses_behind_live` cannot see.
    spared_live_press: [u16; 3],
    /// Pedals whose claim a queued live lift, Reset All Controllers or All
    /// Notes Off ends: a press queued after it claims only if it arrives.
    queued_claim_ended: [u16; 3],
    /// Pedals a queued live lift, or Reset All Controllers, would lift on the
    /// instrument, and the latest bend queued on each channel whose bit is
    /// set in `queued_bends` (a centred one for Reset All Controllers). A
    /// discarded queue owes what they would have done, as a refusal does.
    queued_live_lift: [u16; 3],
    /// Pedals a queued live press leaves down on the instrument. A queued
    /// lift or Reset All Controllers clears the mark and All Notes Off does
    /// not, because it leaves the pedal down while it ends the claim.
    queued_live_pressed: [u16; 3],
    queued_bend: [u16; 16],
    queued_bends: u16,
    /// Channels whose latest bend queued, live or paid, is the centred one a
    /// queued Reset All Controllers sets. Only then does that Reset All
    /// Controllers, delivered, count as the channel's bend: a bend queued
    /// after it is the player's later position.
    reset_is_latest_bend: u16,
    /// Pedals the instrument has down, from the last pedal event of each it
    /// received, live or stored. Unlike `live`, All Notes Off does not let one
    /// go: the instrument keeps the pedal down, so only a lift or Reset All
    /// Controllers it receives does.
    instrument_down: [u16; 3],
    /// Pedals the instrument had down when the device refused the lift, or
    /// the Reset All Controllers, meant for them: each is owed a lift at the
    /// head of the first block the device is handed.
    owed_live: [u16; 3],
    /// The latest bend the device refused on each channel whose bit is set in
    /// `owed_bends`, a centred one for a refused Reset All Controllers: the
    /// instrument's wheel is wherever the last bend it received left it, so
    /// the position it missed is owed alongside the lifts.
    owed_bend: [u16; 16],
    owed_bends: u16,
    /// The owed lifts and bends queued for the next block. Each stays owed
    /// until the instrument receives a lift of that pedal, or a bend, on its
    /// channel: a bypass can discard the queue and a full buffer can shed a
    /// bend after payment, and a debt settled at the push would then be lost.
    /// A lift or a bend owed anew while one is queued drops its mark, so the
    /// older payment's arrival does not settle the newer debt.
    paying_live: [u16; 3],
    paying_bends: u16,
    /// Owed edge lifts a lift in the current queue answers: the edge's own,
    /// or one queued ahead of the edge with no stored press between. Each is
    /// settled once that lift reaches the instrument; a discard leaves it
    /// owed, so a stored press queued after the edge (the next pass's) is
    /// never lifted by the old debt.
    edge_answered: [u16; 3],
    /// Owed edge lifts spared for the player's press, still queued ahead of
    /// the edge: settled once the instrument has the press.
    edge_spared: [u16; 3],
    /// Of those, the pedals a stored press queued after the edge put down
    /// again: that press is the next pass's, so it stays engaged. It settles
    /// no debt.
    pressed_after_edge: [u16; 3],
    /// Channels whose wheel is the player's: a live bend off centre reached
    /// the instrument and no centred bend, Reset All Controllers or stored bend
    /// has reached it since. A release lets it go
    /// ([`Self::release_wheel`]).
    wheel_claim: u16,
    /// Channels a stored bend or Reset All Controllers was queued on after the
    /// latest live bend of the queue: when one arrives the player's position
    /// is no longer the wheel's, whatever the live bend was.
    stored_wheel_queued: u16,
    /// Single-instrument bodies (Grand Boule, Levain) share one pedal surface
    /// across all MIDI channels. When set, pedal bitmasks fold channels 0..=15
    /// onto channel 0 so a live `SendMidiControl` on one channel spares stored
    /// presses on another across stop, locate, and loop wrap.
    channel_agnostic_pedals: bool,
}

/// The live holds a release lets go: the pedals the player's foot holds, and
/// the wheel the player's hand holds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LiveHolds {
    pub sustain: bool,
    pub sostenuto: bool,
    pub soft: bool,
    pub wheel: bool,
}

impl LiveHolds {
    /// Every hold.
    pub const ALL: Self = Self {
        sustain: true,
        sostenuto: true,
        soft: true,
        wheel: true,
    };

    /// Whether the hold of pedal `pedal` (sustain, sostenuto, soft, in that
    /// order) is among them.
    pub(crate) fn pedal(self, pedal: usize) -> bool {
        match pedal {
            0 => self.sustain,
            1 => self.sostenuto,
            _ => self.soft,
        }
    }
}

/// What a release does about the player's wheel on one channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WheelRelease {
    /// The player holds the wheel nowhere the instrument is or will be.
    Nothing,
    /// A bend is owed: the centred one replaced it, nothing is sent.
    Replaced,
    /// Send the centred bend ([`centred_bend`]).
    Recentre,
}

/// The centred bend a release sends on `channel`.
pub(crate) fn centred_bend(channel: i16) -> MidiNoteEvent {
    MidiNoteEvent::channel_message(
        channel,
        MidiChannelMessage::PitchBend {
            value: PITCH_BEND_CENTRE,
        },
    )
}

/// What one pedal message does: which pedal, on which channel, and whether
/// it holds the pedal.
struct PedalReading {
    pedal: usize,
    channel: usize,
    bit: u16,
    engaged: bool,
}

impl StoredPedals {
    /// Configure whether pedal bitmasks fold all MIDI channels onto channel 0.
    pub const fn with_channel_agnostic_pedals(mut self, enabled: bool) -> Self {
        self.channel_agnostic_pedals = enabled;
        self
    }

    #[inline]
    fn normalize_channel(&self, channel: i16) -> i16 {
        if self.channel_agnostic_pedals && (0..PEDAL_CHANNELS as i16).contains(&channel) {
            0
        } else {
            channel
        }
    }

    #[inline]
    fn channel_bit_for(&self, channel: i16) -> Option<u16> {
        channel_bit(self.normalize_channel(channel))
    }

    #[inline]
    fn pedal_reading_for(&self, event: &MidiNoteEvent) -> Option<PedalReading> {
        let mut reading = pedal_reading(event)?;
        if self.channel_agnostic_pedals {
            reading.channel = 0;
            reading.bit = 1;
        }
        Some(reading)
    }

    /// Record what one delivered stored event does to the pedals.
    ///
    /// Sustain is a continuous position, so anything above 0 holds; the two
    /// switch pedals engage from the 64 the MIDI specification sets for a
    /// switch controller — the same reading stored playback gives a pedal on
    /// the Web Audio carrier (`isPianoPedalMoveEngaged`). A stored Reset All
    /// Controllers lifts every pedal of its channel on the instrument, so it
    /// answers the stored presses there as a stored lift answers its own.
    pub fn track(&mut self, event: &MidiNoteEvent) {
        if let MidiChannelMessage::ControlChange {
            controller: CC_RESET_ALL_CONTROLLERS,
            ..
        } = event.message
        {
            self.lift_stored_channel(event.channel);
            self.queue_stored_wheel_move(event.channel);
            return;
        }
        if let MidiChannelMessage::PitchBend { .. } = event.message {
            self.queue_stored_wheel_move(event.channel);
            return;
        }
        let Some(PedalReading {
            pedal,
            channel,
            bit,
            engaged,
        }) = self.pedal_reading_for(event)
        else {
            return;
        };
        if !engaged {
            self.engaged[pedal] &= !bit;
            return;
        }
        self.engaged[pedal] |= bit;
        self.lifted_in_queue[pedal] &= !bit;
        self.pressed_after_edge[pedal] |= bit & self.edge_spared[pedal];
        let behind_live_press = self.queued_live[pedal] & self.queued_live_down[pedal] & bit != 0;
        if behind_live_press && !is_held_event(event) {
            let behind = &mut self.stored_presses_behind_live[pedal][channel];
            *behind = behind.saturating_add(1);
        }
    }

    /// A stored bend or Reset All Controllers queued on `channel` moves the
    /// wheel after any live bend queued before it: once it arrives the wheel
    /// is no longer the player's.
    fn queue_stored_wheel_move(&mut self, channel: i16) {
        if let Some(bit) = channel_bit(channel) {
            self.stored_wheel_queued |= bit;
        }
    }

    fn lift_stored_channel(&mut self, channel: i16) {
        let Some(bit) = self.channel_bit_for(channel) else {
            return;
        };
        for engaged in &mut self.engaged {
            *engaged &= !bit;
        }
    }

    /// Note one live controller state write applied directly to a built-in
    /// body ([`crate::scheduler::GraphCommand::SendMidiControl`]), bypassing
    /// the block-local event queue.
    ///
    /// Clears `lifted_in_queue` and `owed` for the affected pedal(s) so a
    /// stale queued or owed lift cannot override this immediate write; returns
    /// `true` when the event is a pedal move or Reset All Controllers whose
    /// conflicting queued events should be stripped from `pending_midi`.
    pub fn apply_live_control(&mut self, event: &MidiNoteEvent) -> bool {
        match event.message {
            MidiChannelMessage::ControlChange {
                controller: CC_RESET_ALL_CONTROLLERS,
                ..
            } => {
                let Some(bit) = self.channel_bit_for(event.channel) else {
                    return false;
                };
                for pedal in 0..PEDALS.len() {
                    self.live[pedal] &= !bit;
                    self.instrument_down[pedal] &= !bit;
                    self.engaged[pedal] &= !bit;
                    self.lifted_in_queue[pedal] &= !bit;
                    self.owed[pedal] &= !bit;
                }
                true
            }
            MidiChannelMessage::ControlChange {
                controller: CC_ALL_NOTES_OFF,
                ..
            } => {
                let Some(bit) = self.channel_bit_for(event.channel) else {
                    return false;
                };
                for pedal in 0..PEDALS.len() {
                    self.live[pedal] &= !bit;
                }
                false
            }
            _ => {
                let Some(PedalReading {
                    pedal,
                    bit,
                    engaged,
                    ..
                }) = self.pedal_reading_for(event)
                else {
                    return false;
                };
                self.lifted_in_queue[pedal] &= !bit;
                self.owed[pedal] &= !bit;
                if engaged {
                    self.live[pedal] |= bit;
                    self.instrument_down[pedal] |= bit;
                } else {
                    self.live[pedal] &= !bit;
                    self.instrument_down[pedal] &= !bit;
                    self.engaged[pedal] &= !bit;
                }
                true
            }
        }
    }

    /// Whether a direct live control write (`SendMidiControl`) supersedes a
    /// queued pedal or Reset All Controllers event in `pending_midi`.
    pub fn live_control_supersedes(&self, live: &MidiNoteEvent, queued: &MidiNoteEvent) -> bool {
        match live.message {
            MidiChannelMessage::ControlChange {
                controller: CC_RESET_ALL_CONTROLLERS,
                ..
            } => {
                let Some(live_bit) = self.channel_bit_for(live.channel) else {
                    return false;
                };
                match queued.message {
                    MidiChannelMessage::ControlChange {
                        controller: CC_RESET_ALL_CONTROLLERS,
                        ..
                    } => self.channel_bit_for(queued.channel) == Some(live_bit),
                    _ => self
                        .pedal_reading_for(queued)
                        .is_some_and(|reading| reading.bit == live_bit),
                }
            }
            _ => {
                let Some(live_reading) = self.pedal_reading_for(live) else {
                    return false;
                };
                self.pedal_reading_for(queued)
                    .is_some_and(|queued_reading| {
                        queued_reading.pedal == live_reading.pedal
                            && queued_reading.bit == live_reading.bit
                    })
            }
        }
    }

    /// Clear queued, owed, and edge bookkeeping for pedal/CC121 events that a
    /// direct `SendMidiControl` write stripped from `pending_midi`.
    ///
    /// For a single-pedal write, flags are left untouched if a non-superseded
    /// `CC_RESET_ALL_CONTROLLERS` on the matching channel still remains in
    /// `remaining_pending`. For `CC_RESET_ALL_CONTROLLERS`, bend queue flags
    /// on that channel are cleared only when no bend event remains queued.
    pub fn clear_superseded_queued_state(
        &mut self,
        event: &MidiNoteEvent,
        remaining_pending: &[MidiNoteEvent],
    ) {
        match event.message {
            MidiChannelMessage::ControlChange {
                controller: CC_RESET_ALL_CONTROLLERS,
                ..
            } => {
                let Some((channel, bit)) = channel_slot(self.normalize_channel(event.channel))
                else {
                    return;
                };
                for pedal in 0..PEDALS.len() {
                    self.clear_pedal_queued_state(pedal, channel, bit);
                }
                if self.channel_agnostic_pedals {
                    for ch in 0..PEDAL_CHANNELS as i16 {
                        let raw_bit = 1u16 << ch;
                        let has_queued_bend = remaining_pending.iter().any(|queued| {
                            matches!(queued.message, MidiChannelMessage::PitchBend { .. })
                                && queued.channel == ch
                        });
                        if !has_queued_bend {
                            self.queued_bends &= !raw_bit;
                            self.reset_is_latest_bend &= !raw_bit;
                            self.paying_bends &= !raw_bit;
                        }
                    }
                } else if let Some(raw_bit) = channel_bit(event.channel) {
                    let has_queued_bend = remaining_pending.iter().any(|queued| {
                        matches!(queued.message, MidiChannelMessage::PitchBend { .. })
                            && queued.channel == event.channel
                    });
                    if !has_queued_bend {
                        self.queued_bends &= !raw_bit;
                        self.reset_is_latest_bend &= !raw_bit;
                        self.paying_bends &= !raw_bit;
                    }
                }
            }
            _ => {
                let Some(PedalReading {
                    pedal,
                    channel,
                    bit,
                    ..
                }) = self.pedal_reading_for(event)
                else {
                    return;
                };
                let has_queued_reset = remaining_pending.iter().any(|queued| {
                    matches!(
                        queued.message,
                        MidiChannelMessage::ControlChange {
                            controller: CC_RESET_ALL_CONTROLLERS,
                            ..
                        }
                    ) && self.channel_bit_for(queued.channel) == Some(bit)
                });
                if has_queued_reset {
                    return;
                }
                self.clear_pedal_queued_state(pedal, channel, bit);
            }
        }
    }

    fn clear_pedal_queued_state(&mut self, pedal: usize, channel: usize, bit: u16) {
        self.queued_live[pedal] &= !bit;
        self.queued_live_down[pedal] &= !bit;
        self.queued_live_lift[pedal] &= !bit;
        self.queued_live_pressed[pedal] &= !bit;
        self.queued_live_held_press[pedal] &= !bit;
        self.spared_live_press[pedal] &= !bit;
        self.queued_claim_ended[pedal] &= !bit;
        self.stored_presses_behind_live[pedal][channel] = 0;
        self.owed_live[pedal] &= !bit;
        self.paying_live[pedal] &= !bit;
        self.edge_answered[pedal] &= !bit;
        self.edge_spared[pedal] &= !bit;
        self.pressed_after_edge[pedal] &= !bit;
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
        match event.message {
            MidiChannelMessage::PitchBend { value } => self.queue_live_bend(event.channel, value),
            MidiChannelMessage::ControlChange {
                controller: CC_RESET_ALL_CONTROLLERS,
                ..
            } => {
                self.queue_live_channel_release(event.channel);
                self.queue_live_channel_lift(event.channel);
                self.queue_live_bend(event.channel, PITCH_BEND_CENTRE);
                if let Some(bit) = channel_bit(event.channel) {
                    self.reset_is_latest_bend |= bit;
                }
            }
            MidiChannelMessage::ControlChange {
                controller: CC_ALL_NOTES_OFF,
                ..
            } => self.queue_live_channel_release(event.channel),
            _ => self.queue_live_pedal(event),
        }
    }

    fn queue_live_pedal(&mut self, event: &MidiNoteEvent) {
        let Some(PedalReading {
            pedal,
            channel,
            bit,
            engaged,
        }) = self.pedal_reading_for(event)
        else {
            return;
        };
        self.queued_live[pedal] |= bit;
        self.spared_live_press[pedal] &= !bit;
        self.stored_presses_behind_live[pedal][channel] = 0;
        if engaged {
            self.queued_live_down[pedal] |= bit;
            self.queued_live_pressed[pedal] |= bit;
            if is_held_event(event) {
                self.queued_live_held_press[pedal] |= bit;
            }
        } else {
            self.queued_live_down[pedal] &= !bit;
            self.queued_live_pressed[pedal] &= !bit;
            self.queued_live_held_press[pedal] &= !bit;
            self.queued_claim_ended[pedal] |= bit;
            self.queued_live_lift[pedal] |= bit;
            self.lifted_in_queue[pedal] |= bit;
        }
    }

    fn queue_live_channel_release(&mut self, channel: i16) {
        let Some(bit) = self.channel_bit_for(channel) else {
            return;
        };
        for pedal in 0..PEDALS.len() {
            self.queued_live[pedal] |= bit;
            self.queued_live_down[pedal] &= !bit;
            self.queued_live_held_press[pedal] &= !bit;
            self.queued_claim_ended[pedal] |= bit;
        }
    }

    fn queue_live_channel_lift(&mut self, channel: i16) {
        let Some(bit) = self.channel_bit_for(channel) else {
            return;
        };
        for lift in &mut self.queued_live_lift {
            *lift |= bit;
        }
        for lifted in &mut self.lifted_in_queue {
            *lifted |= bit;
        }
        for pressed in &mut self.queued_live_pressed {
            *pressed &= !bit;
        }
    }

    fn queue_live_bend(&mut self, channel: i16, value: u16) {
        let Some((index, bit)) = channel_slot(channel) else {
            return;
        };
        self.queued_bend[index] = value;
        self.queued_bends |= bit;
        self.reset_is_latest_bend &= !bit;
        self.stored_wheel_queued &= !bit;
    }

    /// Note one live message the device refused at the door. A refused press
    /// reached nothing and claims nothing, and a refused All Notes Off leaves
    /// the pedal down and the foot where it was. A refused lift, or Reset All
    /// Controllers, still ends the player's claim on its pedal and channel
    /// (every pedal of the channel for Reset All Controllers), and each pedal
    /// the instrument has down, a live press still queued included, is owed a
    /// lift: the message that would have lifted it never arrived. A refused
    /// bend is owed as the channel's latest refused position, and a refused
    /// Reset All Controllers owes the centred wheel it would have set (MIDI
    /// RP-015).
    pub fn refuse_live(&mut self, event: &MidiNoteEvent) {
        match event.message {
            MidiChannelMessage::PitchBend { value } => self.owe_bend(event.channel, value),
            MidiChannelMessage::ControlChange {
                controller: CC_RESET_ALL_CONTROLLERS,
                ..
            } => self.refuse_reset_all_controllers(event.channel),
            _ => {
                if let Some(PedalReading {
                    pedal,
                    bit,
                    engaged: false,
                    ..
                }) = self.pedal_reading_for(event)
                {
                    self.end_live_claim_owing_lift(pedal, bit);
                }
            }
        }
    }

    fn refuse_reset_all_controllers(&mut self, channel: i16) {
        let Some(bit) = self.channel_bit_for(channel) else {
            return;
        };
        for pedal in 0..PEDALS.len() {
            self.end_live_claim_owing_lift(pedal, bit);
        }
        self.owe_bend(channel, PITCH_BEND_CENTRE);
    }

    /// Whether a release has `pedal` on the channel of `bit` to let go: a claim
    /// no queued lift or Reset All Controllers has let go, a live press still
    /// queued, or a pedal the instrument has down. A queued All Notes Off does
    /// not count against the claim: it leaves the pedal down, and a discard of
    /// the queue would leave the claim standing, so a release decided on it
    /// would strand the pedal. A delivered All Notes Off ends the claim and
    /// leaves the pedal down, so the instrument's own record carries it: with
    /// no stored press holding the pedal (`engaged`), it can only be down from
    /// the player's press, because a stored press stops being engaged only
    /// through a delivered lift, which also lets the pedal go, or through an
    /// edge spared under the player's foot.
    fn player_holds_pedal(&self, pedal: usize, bit: u16) -> bool {
        let standing = self.live[pedal] & !self.queued_live_lift[pedal];
        (standing | self.queued_live_pressed[pedal] | self.instrument_down[pedal]) & bit != 0
    }

    /// Let the player's hold on `pedal` and `channel` go, as if they had sent
    /// its lift, and answer the lift to send, if any.
    ///
    /// Nothing is sent where the player neither claims the pedal nor put it
    /// down on the instrument: a stored press the player does not hold is the
    /// store's, and a stop lifts it. A pedal stored playback also
    /// holds stays down on the instrument for it: only the claim ends, so the
    /// next edge or the written lift raises it, and a lift sent now would
    /// raise a pedal the arrangement has down. Otherwise the lift is the
    /// player's own, and the caller sends it as such
    /// ([`Self::queue_live`], [`Self::refuse_live`]).
    pub fn release_pedal(&mut self, channel: i16, pedal: usize) -> Option<MidiNoteEvent> {
        let bit = self.channel_bit_for(channel)?;
        if !self.player_holds_pedal(pedal, bit) {
            return None;
        }
        let held_by_store = self.engaged[pedal] & !self.lifted_in_queue[pedal];
        if held_by_store & bit != 0 {
            self.live[pedal] &= !bit;
            self.queued_live_down[pedal] &= !bit;
            self.queued_live_held_press[pedal] &= !bit;
            return None;
        }
        let controller = *PEDALS.get(pedal)?;
        Some(MidiNoteEvent::channel_message(
            channel,
            MidiChannelMessage::ControlChange {
                controller,
                value: 0,
            },
        ))
    }

    /// Let the player's hold on the wheel of `channel` go: recentre it if the
    /// wheel is, or will be, off centre where the player left it.
    ///
    /// The latest position known decides: the latest queued bend, else the
    /// bend owed, else the claim. A bend owed is replaced by the centred one,
    /// which also leaves any payment already queued settling nothing; any
    /// other recentring is sent, as the player's own bend would be.
    pub fn release_wheel(&mut self, channel: i16) -> WheelRelease {
        let Some((index, bit)) = channel_slot(channel) else {
            return WheelRelease::Nothing;
        };
        let off_centre = if self.queued_bends & bit != 0 {
            self.queued_bend[index] != PITCH_BEND_CENTRE
        } else if self.owed_bends & bit != 0 {
            self.owed_bend[index] != PITCH_BEND_CENTRE
        } else {
            self.wheel_claim & bit != 0
        };
        if !off_centre {
            return WheelRelease::Nothing;
        }
        if self.owed_bends & bit != 0 {
            self.owe_bend(channel, PITCH_BEND_CENTRE);
            return WheelRelease::Replaced;
        }
        WheelRelease::Recentre
    }

    /// Owe `value` as the channel's wheel position, replacing any bend the
    /// channel already owes. It is later than any bend still queued on the
    /// channel, so a discard of that queue does not owe the older one over it.
    /// A payment already queued carries an older position, so its arrival
    /// settles nothing: this one is paid behind it.
    fn owe_bend(&mut self, channel: i16, value: u16) {
        let Some((index, bit)) = channel_slot(channel) else {
            return;
        };
        self.owed_bend[index] = value;
        self.owed_bends |= bit;
        self.queued_bends &= !bit;
        self.paying_bends &= !bit;
    }

    /// End the claim on one pedal and channel, owing a lift if the instrument
    /// has it down or a press queued ahead of the refusal will put it down,
    /// All Notes Off queued after that press included. The press is marked
    /// up, so it does not claim the pedal again once delivered. A lift
    /// payment already queued may land before that press, so its arrival
    /// settles nothing: this lift is paid behind it.
    fn end_live_claim_owing_lift(&mut self, pedal: usize, bit: u16) {
        let owed = (self.instrument_down[pedal] | self.queued_live_pressed[pedal]) & bit;
        self.owed_live[pedal] |= owed;
        self.paying_live[pedal] &= !owed;
        self.live[pedal] &= !bit;
        self.queued_live_down[pedal] &= !bit;
        self.queued_live_held_press[pedal] &= !bit;
    }

    /// Settle the queued live messages against the events the instrument was
    /// handed. A queued lift ends the claim: no full buffer sheds a lift or a
    /// channel mode message. A queued press claims the pedal only if that
    /// press itself is among `delivered`, and a stored press of the pedal
    /// queued behind it can arrive alone (`stored_presses_behind_live`); a
    /// press the buffer shed leaves the claim as it was, unless a lift queued
    /// ahead of it reached the instrument, which then has the pedal up and
    /// ends the claim.
    ///
    /// Every pedal event the instrument is handed moves the pedal it has down,
    /// in the order it is handed them ([`Self::follow_instrument`]). A lift
    /// or Reset All Controllers it receives, the player's or an owed one,
    /// answers a stored press queued ahead of it, so an edge owes that press
    /// nothing: the instrument has the pedal up. Lifts and channel mode
    /// messages are never shed, so one queued is one received unless a
    /// discard took the queue.
    ///
    /// An owed lift is settled by any lift of its pedal the instrument
    /// receives, and by a live press of it: the pedal is down again under the
    /// player's foot, and their own lift will lift it, so paying the old lift
    /// would lift the pedal they hold. An owed bend whose payment is queued is
    /// settled by any bend on its channel: payment queues
    /// the owed bend ahead of the player's later ones, and the buffer sheds a
    /// superseded bend before a standing one, so a bend that arrives is never
    /// older than the one owed. One payment queued and the instrument did not
    /// receive is paid again. By the same reading, a queued live bend is
    /// received when any bend on its channel is: one a full buffer shed, with
    /// none arriving on its channel, is owed as a refused bend is. A Reset All
    /// Controllers the instrument receives centres the wheel, so it counts as
    /// the channel's bend unless a bend was queued after it on that channel
    /// (`reset_is_latest_bend`): a Reset All Controllers is never shed, so it
    /// can arrive older than the bend the buffer shed.
    pub fn confirm_queued_live(&mut self, delivered: &[MidiNoteEvent]) {
        self.follow_instrument(delivered);
        if self.queue_carries_nothing() {
            return;
        }
        let mut delivered_presses = [[0u8; 16]; 3];
        let mut delivered_up = [0u16; 3];
        let mut delivered_bends = 0u16;
        for event in delivered {
            match event.message {
                MidiChannelMessage::ControlChange {
                    controller: CC_RESET_ALL_CONTROLLERS,
                    ..
                } => {
                    if let Some(bit) = self.channel_bit_for(event.channel) {
                        for up in &mut delivered_up {
                            *up |= bit;
                        }
                    }
                    if let Some(bit) = channel_bit(event.channel) {
                        delivered_bends |= bit & self.reset_is_latest_bend;
                    }
                }
                MidiChannelMessage::PitchBend { .. } => {
                    if let Some(bit) = channel_bit(event.channel) {
                        delivered_bends |= bit;
                    }
                }
                _ => match self.pedal_reading_for(event) {
                    Some(PedalReading {
                        pedal,
                        channel,
                        engaged: true,
                        ..
                    }) => {
                        if !is_held_event(event) {
                            let presses = &mut delivered_presses[pedal][channel];
                            *presses = presses.saturating_add(1);
                        }
                    }
                    Some(PedalReading {
                        pedal,
                        bit,
                        engaged: false,
                        ..
                    }) => delivered_up[pedal] |= bit,
                    None => {}
                },
            }
        }
        for pedal in 0..PEDALS.len() {
            let live_press_delivered =
                self.live_presses_delivered(pedal, &delivered_presses[pedal]);
            // A queued lift always reaches the instrument, so when the press
            // queued after it was shed, the lift is the last live move it got.
            self.live[pedal] =
                (self.live[pedal] & !self.queued_claim_ended[pedal]) | live_press_delivered;
            self.owed_live[pedal] &=
                !((self.paying_live[pedal] & delivered_up[pedal]) | live_press_delivered);
            self.settle_edge_lifts(pedal, delivered_up[pedal]);
            self.engaged[pedal] &= !(self.lifted_in_queue[pedal] & delivered_up[pedal]);
        }
        self.follow_wheel_claim(delivered);
        self.owed_bends &= !(self.paying_bends & delivered_bends);
        self.owe_queued_bends(self.queued_bends & !delivered_bends);
        self.clear_queued_live();
    }

    /// Move the player's wheel claim through what the instrument was handed,
    /// in the order it was handed it: a bend off centre claims the wheel, a
    /// centred bend or a Reset All Controllers lets it go. The device queues
    /// the player's bends and the payments of the bends they were owed ahead of
    /// the stored events the render pushes, so a stored bend or Reset All
    /// Controllers that arrives on a channel (`stored_wheel_queued`) is the
    /// last move there, and the wheel is no longer the player's whatever the
    /// live bend before it was. A live bend the buffer shed is never handed to
    /// the instrument, so it claims nothing until its payment arrives.
    fn follow_wheel_claim(&mut self, delivered: &[MidiNoteEvent]) {
        let mut moved = 0u16;
        for event in delivered {
            let Some(bit) = channel_bit(event.channel) else {
                continue;
            };
            match event.message {
                MidiChannelMessage::PitchBend { value } => {
                    moved |= bit;
                    if value == PITCH_BEND_CENTRE {
                        self.wheel_claim &= !bit;
                    } else {
                        self.wheel_claim |= bit;
                    }
                }
                MidiChannelMessage::ControlChange {
                    controller: CC_RESET_ALL_CONTROLLERS,
                    ..
                } => {
                    moved |= bit;
                    self.wheel_claim &= !bit;
                }
                _ => {}
            }
        }
        self.wheel_claim &= !(self.stored_wheel_queued & moved);
    }

    /// Whether no live message, payment or edge decision waits on the queue.
    fn queue_carries_nothing(&self) -> bool {
        self.stored_wheel_queued == 0
            && self.queued_live == [0; 3]
            && self.lifted_in_queue == [0; 3]
            && self.queued_bends == 0
            && self.paying_live == [0; 3]
            && self.paying_bends == 0
            && self.edge_answered == [0; 3]
            && self.edge_spared == [0; 3]
    }

    /// Settle the edge lifts this queue decided, once the instrument has it
    /// (`delivered_up` are the pedals a lift or Reset All Controllers in it
    /// let go). A lift that arrived answers its debt. A debt spared for the
    /// player's press is settled if the press arrived, and the stored press
    /// under it with it, unless a stored press after the edge is the next
    /// pass's, which stays engaged. The render never sheds the press the edge
    /// spared for, so it fails to arrive only when a discard takes the queue,
    /// which leaves the debt owed: a stored press after the edge settles
    /// nothing.
    fn settle_edge_lifts(&mut self, pedal: usize, delivered_up: u16) {
        let spared = self.edge_spared[pedal];
        let claimed = spared & self.live[pedal];
        let pressed_after = spared & self.pressed_after_edge[pedal];
        self.owed[pedal] &= !((self.edge_answered[pedal] & delivered_up) | claimed);
        self.engaged[pedal] &= !(claimed & !pressed_after);
    }

    /// The channels whose queued live press of `pedal` reached the
    /// instrument, given how many sheddable presses of it on each channel did.
    fn live_presses_delivered(&self, pedal: usize, delivered_presses: &[u8; 16]) -> u16 {
        let mut delivered = 0;
        for (channel, presses) in delivered_presses.iter().enumerate() {
            if self.live_press_arrives(pedal, channel, *presses) {
                delivered |= 1u16 << channel;
            }
        }
        delivered
    }

    /// Whether the player's press of `pedal` on `channel`, the last live
    /// move queued for it, is among events carrying `sheddable_presses`
    /// sheddable presses of that pedal and channel. A held press is never
    /// shed; a sheddable one is there only if more sheddable presses are than
    /// stored ones were queued behind it.
    fn live_press_arrives(&self, pedal: usize, channel: usize, sheddable_presses: u8) -> bool {
        let bit = 1u16 << channel;
        if self.queued_live[pedal] & self.queued_live_down[pedal] & bit == 0 {
            return false;
        }
        self.queued_live_held_press[pedal] & bit != 0
            || self.spared_live_press[pedal] & bit != 0
            || sheddable_presses > self.stored_presses_behind_live[pedal][channel]
    }

    /// Note that the presses `queue` holds at the end of the drain are never
    /// shed afterwards: the render's pushes spare every pedal press already
    /// queued, so a press that is in `queue` arrives, whatever stored presses
    /// are queued behind it. Called once the drain's payments and edges have
    /// run.
    pub fn spare_queued_presses(&mut self, queue: &[MidiNoteEvent]) {
        for pedal in 0..PEDALS.len() {
            let queued_press = self.queued_live[pedal] & self.queued_live_down[pedal];
            if queued_press == 0 {
                continue;
            }
            for channel in 0..PEDAL_CHANNELS {
                let bit = 1u16 << channel;
                if queued_press & bit != 0
                    && self.live_press_arrives(
                        pedal,
                        channel,
                        sheddable_presses_for(queue, pedal, channel, self.channel_agnostic_pedals),
                    )
                {
                    self.spared_live_press[pedal] |= bit;
                }
            }
        }
    }

    /// Forget which presses are spared: a drain pushes to the queue under the
    /// ordinary shedding rule, which can shed a press the last drain's end had
    /// spared if no block delivered the queue between the two.
    pub fn forget_spared_presses(&mut self) {
        self.spared_live_press = [0; 3];
    }

    /// Whether the player holds `pedal` on `channel` at the end of `queue`:
    /// their press there, or a claim nothing queued has ended.
    fn claims_at(&self, pedal: usize, channel: usize, queue: &[MidiNoteEvent]) -> bool {
        let bit = 1u16 << channel;
        let standing = self.live[pedal] & !self.queued_claim_ended[pedal] & bit != 0;
        standing
            || self.live_press_arrives(
                pedal,
                channel,
                sheddable_presses_for(queue, pedal, channel, self.channel_agnostic_pedals),
            )
    }

    /// Whether `event` is a pedal lift the player's foot answers at the end of
    /// `queue`: a chased lift (a stored Reset All Controllers folds to one)
    /// never lifts a pedal the player holds, as an edge's owed lift does not
    /// ([`Self::pay_owed`]).
    pub fn lift_is_under_the_players_foot(
        &self,
        event: &MidiNoteEvent,
        queue: &[MidiNoteEvent],
    ) -> bool {
        let Some(reading) = self.pedal_reading_for(event) else {
            return false;
        };
        !reading.engaged && self.claims_at(reading.pedal, reading.channel, queue)
    }

    /// Move the pedals the instrument has down through the events it was
    /// handed, in order: a press holds its pedal and a lift or Reset All
    /// Controllers lets it go, whoever sent it — the player, stored playback,
    /// an owed payment or an edge. A refused or discarded lift owes a lift for
    /// a pedal held this way however it went down, so a stored press under the
    /// player's foot is lifted when their lift never arrives.
    fn follow_instrument(&mut self, delivered: &[MidiNoteEvent]) {
        for event in delivered {
            if let MidiChannelMessage::ControlChange {
                controller: CC_RESET_ALL_CONTROLLERS,
                ..
            } = event.message
            {
                self.lift_instrument_channel(event.channel);
                continue;
            }
            match self.pedal_reading_for(event) {
                Some(PedalReading {
                    pedal,
                    bit,
                    engaged: true,
                    ..
                }) => self.instrument_down[pedal] |= bit,
                Some(PedalReading {
                    pedal,
                    bit,
                    engaged: false,
                    ..
                }) => self.instrument_down[pedal] &= !bit,
                None => {}
            }
        }
    }

    fn lift_instrument_channel(&mut self, channel: i16) {
        let Some(bit) = self.channel_bit_for(channel) else {
            return;
        };
        for down in &mut self.instrument_down {
            *down &= !bit;
        }
    }

    /// Answer the queued live messages a discard took unread, as
    /// [`Self::refuse_live`] answers a refusal: the instrument never received
    /// them. A press claims nothing, so the claim stands as it was unless a
    /// lift or Reset All Controllers was queued: that ends the claim on its
    /// pedals and owes a lift for each the instrument has down. The latest
    /// queued bend on each channel is owed, a centred one for Reset All
    /// Controllers, and an owed lift or bend the queue carried is owed again,
    /// as is an edge lift it carried or relied on.
    pub fn forget_queued_live(&mut self) {
        if self.queue_carries_nothing() {
            return;
        }
        for pedal in 0..PEDALS.len() {
            let lifted = self.queued_live_lift[pedal];
            self.owed_live[pedal] |= lifted & self.instrument_down[pedal];
            self.live[pedal] &= !lifted;
        }
        self.owe_queued_bends(self.queued_bends);
        self.clear_queued_live();
    }

    /// Owe the latest queued live bend on each channel in `channels`, which
    /// the instrument never received.
    fn owe_queued_bends(&mut self, channels: u16) {
        for (index, number) in CHANNELS.into_iter().enumerate() {
            if channels & (1u16 << index) != 0 {
                self.owe_bend(number, self.queued_bend[index]);
            }
        }
    }

    /// Forget the queued live messages and the payments they carried.
    fn clear_queued_live(&mut self) {
        self.queued_live = [0; 3];
        self.queued_live_down = [0; 3];
        self.queued_live_lift = [0; 3];
        self.queued_live_pressed = [0; 3];
        self.queued_live_held_press = [0; 3];
        self.spared_live_press = [0; 3];
        self.queued_claim_ended = [0; 3];
        self.lifted_in_queue = [0; 3];
        self.stored_presses_behind_live = [[0; 16]; 3];
        self.queued_bends = 0;
        self.reset_is_latest_bend = 0;
        self.stored_wheel_queued = 0;
        self.paying_live = [0; 3];
        self.paying_bends = 0;
        self.edge_answered = [0; 3];
        self.edge_spared = [0; 3];
        self.pressed_after_edge = [0; 3];
    }

    /// Owe a lift for every pedal stored playback holds down now.
    pub fn owe_lifts(&mut self) {
        for (owed, engaged) in self.owed.iter_mut().zip(self.engaged) {
            *owed |= engaged;
        }
    }

    /// Pay the owed lifts into `queue` through `push`, oldest record first,
    /// answering whether any was queued.
    ///
    /// Each owed lift is decided where the edge sits in `queue`. A pedal a
    /// later stored event already lifted is owed nothing. A lift queued ahead
    /// of the edge, with no stored press between, answers the debt. A pedal
    /// the player holds there, by a standing claim or a press in `queue`, is
    /// spared: settled now for a standing claim, and once the press arrives
    /// for a queued one. Any other is paid. Every debt a lift answers stays
    /// owed until the instrument receives that lift
    /// ([`Self::confirm_queued_live`]), so a lift `push` refuses, or a
    /// discard takes, is paid at the next block: the pedal is down whether
    /// or not its lift found room, the same law a refused note-off keeps.
    pub fn pay_owed(
        &mut self,
        queue: &mut MidiEventBuffer,
        mut push: impl FnMut(&mut MidiEventBuffer, MidiNoteEvent) -> bool,
    ) -> bool {
        let mut queued = false;
        for (pedal, controller) in PEDALS.into_iter().enumerate() {
            for (channel, number) in CHANNELS.into_iter().enumerate() {
                let bit = 1u16 << channel;
                if self.owed[pedal] & bit == 0 {
                    continue;
                }
                if self.engaged[pedal] & bit == 0 {
                    self.owed[pedal] &= !bit;
                    continue;
                }
                if self.lifted_in_queue[pedal] & bit != 0 {
                    self.edge_answered[pedal] |= bit;
                    continue;
                }
                if self.claims_at(pedal, channel, queue.as_slice()) {
                    self.spare_edge_lift(pedal, bit);
                    continue;
                }
                let lift = MidiNoteEvent::channel_message(
                    number,
                    MidiChannelMessage::ControlChange {
                        controller,
                        value: 0,
                    },
                );
                if !push(queue, lift) {
                    continue;
                }
                self.edge_answered[pedal] |= bit;
                self.lifted_in_queue[pedal] |= bit;
                queued = true;
            }
        }
        queued
    }

    /// Spare the edge lift for a pedal the player holds: no lift reaches the
    /// instrument. A standing claim settles it now; one that rests on a press
    /// still queued waits for that press ([`Self::settle_edge_lifts`]).
    fn spare_edge_lift(&mut self, pedal: usize, bit: u16) {
        if self.queued_live[pedal] & bit == 0 {
            self.owed[pedal] &= !bit;
            self.engaged[pedal] &= !bit;
            return;
        }
        self.edge_spared[pedal] |= bit;
        self.pressed_after_edge[pedal] &= !bit;
    }

    /// Whether any lift is owed.
    pub fn owes_lifts(&self) -> bool {
        self.owed.iter().any(|owed| *owed != 0)
    }

    /// Queue, through `push`, the lifts and then the bends refused live
    /// messages left owed and no queue yet carries, answering whether any was
    /// queued. Each stays owed until [`Self::confirm_queued_live`] finds the
    /// instrument received it, and one `push` refuses waits for the next
    /// payment, as [`Self::pay_owed`] keeps it. A lift that arrives also
    /// answers a stored press of the same pedal queued ahead of it, because
    /// the instrument then has the pedal up ([`Self::confirm_queued_live`]).
    pub fn pay_owed_live_releases(&mut self, mut push: impl FnMut(MidiNoteEvent) -> bool) -> bool {
        let lifts_queued = self.pay_owed_live_lifts(&mut push);
        let bends_queued = self.pay_owed_bends(&mut push);
        lifts_queued || bends_queued
    }

    fn pay_owed_bends(&mut self, mut push: impl FnMut(MidiNoteEvent) -> bool) -> bool {
        let mut queued = false;
        for (channel, number) in CHANNELS.into_iter().enumerate() {
            let bit = 1u16 << channel;
            if self.owed_bends & !self.paying_bends & bit == 0 {
                continue;
            }
            let bend = MidiNoteEvent::channel_message(
                number,
                MidiChannelMessage::PitchBend {
                    value: self.owed_bend[channel],
                },
            );
            if !push(bend) {
                continue;
            }
            self.paying_bends |= bit;
            self.reset_is_latest_bend &= !bit;
            queued = true;
        }
        queued
    }

    fn pay_owed_live_lifts(&mut self, mut push: impl FnMut(MidiNoteEvent) -> bool) -> bool {
        let mut queued = false;
        for (pedal, controller) in PEDALS.into_iter().enumerate() {
            for (channel, number) in CHANNELS.into_iter().enumerate() {
                let bit = 1u16 << channel;
                if self.owed_live[pedal] & !self.paying_live[pedal] & bit == 0 {
                    continue;
                }
                let lift = MidiNoteEvent::channel_message(
                    number,
                    MidiChannelMessage::ControlChange {
                        controller,
                        value: 0,
                    },
                );
                if !push(lift) {
                    continue;
                }
                self.paying_live[pedal] |= bit;
                self.lifted_in_queue[pedal] |= bit;
                queued = true;
            }
        }
        queued
    }

    /// Whether a refused live message left a lift or a bend owed that no
    /// queue carries yet.
    pub fn owes_live_releases(&self) -> bool {
        let unpaid_lifts = self
            .owed_live
            .iter()
            .zip(self.paying_live)
            .any(|(owed, paying)| owed & !paying != 0);
        unpaid_lifts || self.owed_bends & !self.paying_bends != 0
    }

    /// Whether a refused live message left any lift the instrument has not
    /// received.
    #[cfg(test)]
    pub(crate) fn owes_live_lifts(&self) -> bool {
        self.owed_live.iter().any(|owed| *owed != 0)
    }

    /// Whether a refused live message left any bend the instrument has not
    /// received.
    #[cfg(test)]
    pub(crate) fn owes_live_bends(&self) -> bool {
        self.owed_bends != 0
    }
}

/// The reading of a pedal message on one of the sixteen channels, or `None`
/// for anything else.
fn pedal_reading(event: &MidiNoteEvent) -> Option<PedalReading> {
    let MidiChannelMessage::ControlChange { controller, value } = event.message else {
        return None;
    };
    let pedal = PEDALS.iter().position(|pedal| *pedal == controller)?;
    let (channel, bit) = channel_slot(event.channel)?;
    let engaged = if controller == CC_SUSTAIN {
        value > 0
    } else {
        value >= SWITCH_ENGAGED
    };
    Some(PedalReading {
        pedal,
        channel,
        bit,
        engaged,
    })
}

/// How many sheddable presses of `pedal` on `channel` `events` carries.
fn sheddable_presses_for(
    events: &[MidiNoteEvent],
    pedal: usize,
    channel: usize,
    channel_agnostic: bool,
) -> u8 {
    let count = events
        .iter()
        .filter(|event| !is_held_event(event))
        .filter_map(pedal_reading)
        .filter(|reading| {
            let reading_channel = if channel_agnostic { 0 } else { reading.channel };
            reading.engaged && reading.pedal == pedal && reading_channel == channel
        })
        .count();
    u8::try_from(count).unwrap_or(u8::MAX)
}

/// The index and bit of a MIDI channel, or `None` off the sixteen channels.
fn channel_slot(channel: i16) -> Option<(usize, u16)> {
    let index = usize::try_from(channel).ok()?;
    if index >= PEDAL_CHANNELS {
        return None;
    }
    Some((index, 1u16 << index))
}

fn channel_bit(channel: i16) -> Option<u16> {
    channel_slot(channel).map(|(_, bit)| bit)
}

#[cfg(test)]
mod reference_model_tests;

#[cfg(test)]
mod release_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn control(channel: i16, controller: u8, value: u8) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(
            channel,
            MidiChannelMessage::ControlChange { controller, value },
        )
    }

    /// Pay the owed edge lifts into `queue`, answering the lifts queued.
    fn pay_edges(
        pedals: &mut StoredPedals,
        queue: &mut MidiEventBuffer,
    ) -> Vec<(i16, MidiChannelMessage)> {
        let before = queue.len();
        pedals.pay_owed(queue, |queue, event| queue.try_push(event));
        queue.as_slice()[before..]
            .iter()
            .map(|event| (event.channel, event.message))
            .collect()
    }

    /// Pay the owed edge lifts into an empty queue and hand the instrument
    /// that queue.
    fn lifts(pedals: &mut StoredPedals) -> Vec<(i16, MidiChannelMessage)> {
        let mut queue = MidiEventBuffer::new();
        let paid = pay_edges(pedals, &mut queue);
        pedals.confirm_queued_live(queue.as_slice());
        paid
    }

    fn queue_of(events: &[MidiNoteEvent]) -> MidiEventBuffer {
        let mut queue = MidiEventBuffer::new();
        for event in events {
            assert!(queue.try_push(*event));
        }
        queue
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

    /// Sustain is a continuous position: the lightest touch above 0 holds it.
    #[test]
    fn the_lightest_sustain_press_is_lifted_at_an_edge() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 1));
        pedals.owe_lifts();
        assert_eq!(lifts(&mut pedals).len(), 1);
    }

    /// A switch pedal engages from the 64 the MIDI specification sets.
    #[test]
    fn a_switch_pedal_engages_from_64_and_not_below() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 66, 64));
        pedals.track(&control(1, 66, 63));
        pedals.owe_lifts();
        assert_eq!(lifts(&mut pedals).len(), 1);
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

        assert!(!pedals.pay_owed(&mut MidiEventBuffer::new(), |_, _| false));
        assert!(pedals.owes_lifts());
        assert_eq!(lifts(&mut pedals).len(), 1);
    }

    #[test]
    fn paying_an_edge_lift_answers_that_one_was_queued() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();

        assert!(
            pedals.pay_owed(&mut MidiEventBuffer::new(), |queue, event| queue
                .try_push(event))
        );
        assert!(
            !pedals.pay_owed(&mut MidiEventBuffer::new(), |queue, event| queue
                .try_push(event))
        );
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

        assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
        assert!(!pedals.owes_live_lifts());

        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();
        assert_eq!(lifts(&mut pedals).len(), 1, "the stored press is lifted");
    }

    /// A press the player's own queued lift follows is up by the time a later
    /// refusal is read, so that refusal owes it no lift.
    #[test]
    fn a_press_lifted_in_the_queue_is_owed_no_lift_by_a_later_refusal() {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&control(0, 64, 127));
        pedals.queue_live(&control(0, 64, 0));
        pedals.refuse_live(&control(0, 64, 0));

        assert!(!pedals.owes_live_lifts());
    }

    /// A press the player's own queued Reset All Controllers follows is up by
    /// the time a later refusal is read, so that refusal owes it no lift.
    #[test]
    fn a_press_reset_in_the_queue_is_owed_no_lift_by_a_later_refusal() {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&control(0, 64, 127));
        pedals.queue_live(&control(0, CC_RESET_ALL_CONTROLLERS, 0));
        pedals.refuse_live(&control(0, 64, 0));

        assert!(!pedals.owes_live_lifts());
    }

    /// A lift the instrument receives lifts the stored press under it, even
    /// when a second refusal took the payment's claim on the queue.
    #[test]
    fn a_received_lift_lifts_a_stored_press_though_a_refusal_unmarked_its_payment() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        pedals.confirm_queued_live(&[control(0, 64, 127)]);
        pedals.refuse_live(&control(0, 64, 0));
        let paid = pay_owed_live(&mut pedals);
        pedals.refuse_live(&control(0, 64, 0));
        pedals.confirm_queued_live(&paid);

        pedals.owe_lifts();
        assert!(!pedals.owes_lifts(), "the instrument has the pedal up");
    }

    /// A lift owed while the player's press is still queued ahead of the
    /// edge is spared, and waits for that press: delivered, the press is the
    /// player's and the lift is settled without reaching the instrument;
    /// shed after the edge, the lift is paid.
    #[test]
    fn a_lift_owed_under_a_queued_live_press_waits_for_its_delivery() {
        for (delivered, expected_lifts) in [(true, 0), (false, 1)] {
            let mut pedals = StoredPedals::default();
            pedals.track(&control(0, 64, 127));
            let press = control(0, 64, 127);
            pedals.queue_live(&press);
            pedals.owe_lifts();

            assert!(
                pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty(),
                "the press is in the queue ahead of the edge"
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

    /// A half press the discard took leaves no mark on the full press the
    /// player makes next: that one is sheddable, so when only the stored press
    /// behind it arrives, the player's press did not.
    #[test]
    fn a_discarded_half_press_does_not_protect_the_next_press_from_shedding() {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&control(0, 64, 30));
        pedals.forget_queued_live();
        pedals.queue_live(&control(0, 64, 127));
        pedals.track(&control(0, 64, 127));
        pedals.confirm_queued_live(&[control(0, 64, 127)]);
        pedals.owe_lifts();

        assert_eq!(pay_edges(&mut pedals, &mut MidiEventBuffer::new()).len(), 1);
    }

    /// An edge's answer ends with its queue: a lift arriving for the next
    /// edge's debt, whose payment was refused, answers nothing.
    #[test]
    fn an_answered_edge_does_not_answer_the_next_edges_refused_debt() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();
        assert_eq!(lifts(&mut pedals).len(), 1);

        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();
        assert!(!pedals.pay_owed(&mut MidiEventBuffer::new(), |_, _| false));
        pedals.queue_live(&bend(0, 12_000));
        pedals.confirm_queued_live(&[control(0, 64, 0), bend(0, 12_000)]);

        assert!(pedals.owes_lifts());
    }

    /// The stored press the player's standing claim spared an edge lift for is
    /// no longer the arrangement's to lift: the next edge owes it nothing.
    #[test]
    fn a_stored_press_under_a_standing_claim_is_owed_nothing_at_the_next_edge() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();
        assert!(pay_edges(&mut pedals, &mut MidiEventBuffer::new()).is_empty());

        pedals.owe_lifts();

        assert!(!pedals.owes_lifts());
    }

    /// A second edge in the same queue spares the player's press again, and
    /// the stored press between the two edges is then the one it spared the
    /// lift for: nothing of it stays engaged.
    #[test]
    fn a_second_spared_edge_covers_the_stored_press_between_the_two() {
        let mut pedals = StoredPedals::default();
        let press = control(0, 64, 127);
        pedals.track(&press);
        pedals.queue_live(&press);
        pedals.owe_lifts();
        assert!(pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty());
        pedals.track(&press);
        pedals.owe_lifts();
        assert!(pay_edges(&mut pedals, &mut queue_of(&[press, press])).is_empty());

        pedals.confirm_queued_live(&[press, press]);

        pedals.owe_lifts();
        assert!(!pedals.owes_lifts());
    }

    /// A spared edge ends with its queue: the player pressing later settles
    /// nothing for the next edge's debt, whose payment was refused.
    #[test]
    fn a_spared_edge_does_not_settle_the_next_edges_refused_debt() {
        let mut pedals = StoredPedals::default();
        let press = control(0, 64, 127);
        pedals.track(&press);
        pedals.queue_live(&press);
        pedals.owe_lifts();
        assert!(pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty());
        pedals.confirm_queued_live(&[press, press]);
        deliver_live(&mut pedals, control(0, 64, 0));

        pedals.track(&press);
        pedals.owe_lifts();
        assert!(!pedals.pay_owed(&mut MidiEventBuffer::new(), |_, _| false));
        deliver_live(&mut pedals, press);

        assert!(pedals.owes_lifts());
    }

    /// A standing claim settles the edge's debt at once. A queue the instrument
    /// has been handed leaves nothing queued, so no later confirmation is
    /// waited on.
    #[test]
    fn a_standing_claim_settles_the_edge_debt_without_waiting_for_a_queue() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();

        assert!(pay_edges(&mut pedals, &mut MidiEventBuffer::new()).is_empty());

        assert!(!pedals.owes_lifts());
    }

    /// A stored press queued after the edge is the next pass's: the player's
    /// press settles the edge's debt but leaves that press engaged.
    #[test]
    fn a_spared_edge_leaves_the_stored_press_queued_after_it_engaged() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        let press = control(0, 64, 127);
        pedals.queue_live(&press);
        pedals.owe_lifts();
        assert!(pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty());
        pedals.track(&control(0, 64, 127));

        pedals.confirm_queued_live(&[press, control(0, 64, 127)]);

        pedals.owe_lifts();
        assert!(pedals.owes_lifts(), "the next pass's press is still down");
    }

    /// An edge debt is answered by the lift the edge queued for it. A lift
    /// that arrives for a debt whose payment was refused is not that lift, so
    /// the debt stays owed until the next payment settles it.
    #[test]
    fn a_lift_arriving_does_not_answer_a_debt_whose_payment_was_refused() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();
        assert!(!pedals.pay_owed(&mut MidiEventBuffer::new(), |_, _| false));
        pedals.queue_live(&bend(0, 12_000));

        pedals.confirm_queued_live(&[control(0, 64, 0), bend(0, 12_000)]);

        assert!(pedals.owes_lifts());
    }

    fn bend(channel: i16, value: u16) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(channel, MidiChannelMessage::PitchBend { value })
    }

    /// Queue the owed lifts and bends, answering them as queued.
    fn pay_owed_live(pedals: &mut StoredPedals) -> Vec<MidiNoteEvent> {
        let mut paid = Vec::new();
        pedals.pay_owed_live_releases(|event| {
            paid.push(event);
            true
        });
        paid
    }

    /// Queue the owed lifts and bends and hand the instrument that queue.
    fn deliver_owed_live(pedals: &mut StoredPedals) -> Vec<(i16, MidiChannelMessage)> {
        let paid = pay_owed_live(pedals);
        pedals.confirm_queued_live(&paid);
        paid.iter()
            .map(|event| (event.channel, event.message))
            .collect()
    }

    fn sustain_lift() -> MidiChannelMessage {
        MidiChannelMessage::ControlChange {
            controller: 64,
            value: 0,
        }
    }

    /// The wheel is wherever the last bend the instrument received left it,
    /// so the position owed is the latest one refused.
    #[test]
    fn a_refused_bend_is_owed_as_the_latest_refused_position() {
        let mut pedals = StoredPedals::default();
        pedals.refuse_live(&bend(2, 12_000));
        pedals.refuse_live(&bend(2, 8_192));
        pedals.refuse_live(&bend(5, 3_000));
        assert!(pedals.owes_live_bends());
        assert!(!pedals.owes_live_lifts());

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![
                (2, MidiChannelMessage::PitchBend { value: 8_192 }),
                (5, MidiChannelMessage::PitchBend { value: 3_000 }),
            ]
        );
        assert!(!pedals.owes_live_releases());
        assert!(!pedals.owes_live_bends());
        assert!(
            deliver_owed_live(&mut pedals).is_empty(),
            "a received bend is owed once"
        );
    }

    /// A lift or a bend payment queued stays owed until the instrument
    /// receives it: one queued is not queued twice, and one the queue lost (a
    /// bypass discarded it, or a full buffer shed the bend) is paid again.
    #[test]
    fn an_owed_release_the_instrument_did_not_receive_is_paid_again() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.refuse_live(&control(0, 64, 0));
        pedals.refuse_live(&bend(0, 8_192));

        assert_eq!(pay_owed_live(&mut pedals).len(), 2);
        assert!(pay_owed_live(&mut pedals).is_empty(), "already queued");
        assert!(pedals.owes_live_lifts() && pedals.owes_live_bends());

        pedals.forget_queued_live();
        assert_eq!(
            pay_owed_live(&mut pedals).len(),
            2,
            "a discarded queue is paid again"
        );

        pedals.confirm_queued_live(&[control(0, 64, 0)]);
        assert!(!pedals.owes_live_lifts(), "the lift arrived");
        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![(0, MidiChannelMessage::PitchBend { value: 8_192 })],
            "the shed bend is paid again"
        );
        assert!(!pedals.owes_live_releases());
    }

    /// Reset All Controllers centres the wheel (MIDI RP-015), so a refused one
    /// owes a centred bend on its channel as well as the lifts.
    #[test]
    fn a_refused_reset_all_controllers_owes_the_held_pedal_and_a_centred_bend() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(1, 64, 127));
        pedals.refuse_live(&bend(1, 12_000));
        pedals.refuse_live(&control(1, CC_RESET_ALL_CONTROLLERS, 0));

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![
                (1, sustain_lift()),
                (1, MidiChannelMessage::PitchBend { value: 8_192 }),
            ],
            "the lift goes first, then the centred bend replaces the refused one"
        );
    }

    /// Reset All Controllers lifts every pedal of its channel, so a refused
    /// one owes a lift for each pedal the instrument has down.
    #[test]
    fn a_refused_reset_all_controllers_owes_every_pedal_the_instrument_holds() {
        let mut pedals = StoredPedals::default();
        for controller in [64, 66, 67] {
            deliver_live(&mut pedals, control(1, controller, 127));
        }
        pedals.refuse_live(&control(1, CC_RESET_ALL_CONTROLLERS, 0));

        let lift = |controller| {
            (
                1,
                MidiChannelMessage::ControlChange {
                    controller,
                    value: 0,
                },
            )
        };
        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![
                lift(64),
                lift(66),
                lift(67),
                (1, MidiChannelMessage::PitchBend { value: 8_192 }),
            ]
        );
    }

    /// Only a bend whose payment is queued is settled by a bend that arrives:
    /// one with no payment queued ahead of it is not known to be older.
    #[test]
    fn a_bend_arriving_settles_an_owed_bend_only_once_its_payment_is_queued() {
        let mut pedals = StoredPedals::default();
        pedals.refuse_live(&bend(0, 12_000));
        deliver_live(&mut pedals, bend(0, 5_000));

        assert!(pedals.owes_live_bends());
    }

    /// An owed bend's payment queued behind a Reset All Controllers is the
    /// later position: the reset arriving alone, the payment shed, does not
    /// settle it.
    #[test]
    fn a_reset_arriving_without_the_bend_paid_behind_it_settles_nothing() {
        let mut pedals = StoredPedals::default();
        let reset = control(0, CC_RESET_ALL_CONTROLLERS, 0);
        pedals.queue_live(&reset);
        pedals.refuse_live(&bend(0, 12_000));
        assert!(pedals.pay_owed_live_releases(|_| true));

        pedals.confirm_queued_live(&[reset]);

        assert!(pedals.owes_live_bends());
    }

    /// A lift whose payment is queued is owed but not unpaid: nothing waits
    /// to be queued until that queue is read.
    #[test]
    fn a_queued_lift_payment_is_no_unpaid_release() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.refuse_live(&control(0, 64, 0));
        assert!(pedals.owes_live_releases());

        assert!(pedals.pay_owed_live_releases(|_| true));

        assert!(pedals.owes_live_lifts());
        assert!(!pedals.owes_live_releases());
    }

    /// A bend whose payment is queued is owed but not unpaid.
    #[test]
    fn a_queued_bend_payment_is_no_unpaid_release() {
        let mut pedals = StoredPedals::default();
        pedals.refuse_live(&bend(0, 12_000));
        assert!(pedals.owes_live_releases());

        assert!(pedals.pay_owed_live_releases(|_| true));

        assert!(pedals.owes_live_bends());
        assert!(!pedals.owes_live_releases());
    }

    /// Paying a lift alone answers that something was queued.
    #[test]
    fn paying_an_owed_lift_answers_that_one_was_queued() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.refuse_live(&control(0, 64, 0));

        assert!(pedals.pay_owed_live_releases(|_| true));
    }

    /// Paying a bend alone answers that something was queued, as paying a
    /// lift does.
    #[test]
    fn paying_an_owed_bend_answers_that_one_was_queued() {
        let mut pedals = StoredPedals::default();
        pedals.refuse_live(&bend(0, 12_000));

        assert!(pedals.pay_owed_live_releases(|_| true));
    }

    #[test]
    fn a_bend_the_buffer_refuses_at_payment_stays_owed() {
        let mut pedals = StoredPedals::default();
        pedals.refuse_live(&bend(0, 12_000));

        assert!(!pedals.pay_owed_live_releases(|_| false));
        assert!(pedals.owes_live_bends());
        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![(0, MidiChannelMessage::PitchBend { value: 12_000 })]
        );
    }

    /// All Notes Off ends the claim an edge reads, but the instrument keeps
    /// the pedal down, so a lift refused after it is still owed.
    #[test]
    fn a_lift_refused_after_all_notes_off_is_owed_for_the_pedal_the_instrument_holds() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        deliver_live(&mut pedals, control(0, CC_ALL_NOTES_OFF, 0));
        pedals.refuse_live(&control(0, 64, 0));

        assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
    }

    /// Only a lift or Reset All Controllers the instrument receives lets go
    /// of the pedal it has down; after one, a refused lift owes nothing.
    #[test]
    fn a_received_lift_or_reset_lets_the_instruments_pedal_go() {
        let received_releases = [control(0, 64, 0), control(0, CC_RESET_ALL_CONTROLLERS, 0)];
        for release in received_releases {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(0, 64, 127));
            pedals.confirm_queued_live(&[release]);
            pedals.refuse_live(&control(0, 64, 0));
            assert!(
                !pedals.owes_live_lifts(),
                "{:?} let the pedal go",
                release.message
            );
        }

        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.refuse_live(&control(0, 64, 0));
        assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
        pedals.refuse_live(&control(0, 64, 0));
        assert!(
            !pedals.owes_live_lifts(),
            "the owed lift the instrument received let the pedal go"
        );
    }

    #[test]
    fn a_discarded_lift_and_bend_are_owed_as_refused_ones() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        deliver_live(&mut pedals, bend(0, 12_000));
        pedals.queue_live(&control(0, 64, 0));
        pedals.queue_live(&bend(0, 9_000));
        pedals.queue_live(&bend(0, 8_192));
        pedals.forget_queued_live();

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![
                (0, sustain_lift()),
                (0, MidiChannelMessage::PitchBend { value: 8_192 }),
            ],
            "the swallowed lift, then the latest swallowed bend"
        );
        assert!(!pedals.owes_live_releases());
    }

    #[test]
    fn a_discarded_reset_all_controllers_owes_the_held_pedal_and_a_centred_bend() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(2, 66, 127));
        pedals.queue_live(&control(2, CC_RESET_ALL_CONTROLLERS, 0));
        pedals.forget_queued_live();

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![
                (
                    2,
                    MidiChannelMessage::ControlChange {
                        controller: 66,
                        value: 0
                    }
                ),
                (2, MidiChannelMessage::PitchBend { value: 8_192 }),
            ]
        );
    }

    #[test]
    fn a_discarded_press_or_all_notes_off_owes_nothing() {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&control(0, 64, 127));
        pedals.forget_queued_live();
        assert!(!pedals.owes_live_releases(), "a press claims nothing");

        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.queue_live(&control(0, CC_ALL_NOTES_OFF, 0));
        pedals.forget_queued_live();
        assert!(
            !pedals.owes_live_releases(),
            "All Notes Off would not have lifted the pedal"
        );
    }

    #[test]
    fn a_bend_refused_after_a_queued_one_stays_the_latest_through_a_discard() {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&bend(0, 12_000));
        pedals.refuse_live(&bend(0, 8_192));
        pedals.forget_queued_live();

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![(0, MidiChannelMessage::PitchBend { value: 8_192 })]
        );
    }

    #[test]
    fn a_queued_bend_the_buffer_shed_is_owed() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, bend(0, 12_000));
        pedals.queue_live(&bend(0, 8_192));
        pedals.confirm_queued_live(&[]);

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![(0, MidiChannelMessage::PitchBend { value: 8_192 })]
        );
        assert!(!pedals.owes_live_releases());
    }

    #[test]
    fn a_queued_bend_superseded_by_a_delivered_one_owes_nothing() {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&bend(0, 12_000));
        pedals.queue_live(&bend(0, 8_192));
        pedals.confirm_queued_live(&[bend(0, 8_192)]);
        assert!(!pedals.owes_live_releases());
    }

    /// A bend the instrument receives settles its own channel's queued bend
    /// and no other: one shed on another channel beside it is owed and paid.
    #[test]
    fn a_bend_delivered_on_one_channel_settles_no_other_channel() {
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&bend(0, 12_000));
        pedals.queue_live(&bend(1, 3_000));
        pedals.confirm_queued_live(&[bend(0, 12_000)]);

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![(1, MidiChannelMessage::PitchBend { value: 3_000 })],
            "channel 1's shed bend is owed; channel 0 owes nothing"
        );
        assert!(!pedals.owes_live_releases());
    }

    /// Reset All Controllers lets go of its own channel's pedals on the
    /// instrument and no other's, so a refused lift on another channel is
    /// still owed.
    #[test]
    fn a_reset_delivered_on_one_channel_leaves_another_channels_pedal_down() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(1, 64, 127));
        deliver_live(&mut pedals, control(0, CC_RESET_ALL_CONTROLLERS, 0));
        pedals.refuse_live(&control(1, 64, 0));

        assert_eq!(deliver_owed_live(&mut pedals), vec![(1, sustain_lift())]);
        assert!(!pedals.owes_live_releases());
    }

    #[test]
    fn a_delivered_queue_owes_nothing_at_a_later_discard() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        deliver_live(&mut pedals, control(0, 64, 0));
        deliver_live(&mut pedals, bend(0, 12_000));
        pedals.forget_queued_live();
        assert!(!pedals.owes_live_releases());
    }

    /// The instrument has a pedal down from a stored press as surely as from
    /// a live one, so the player's refused lift owes it a lift.
    #[test]
    fn a_refused_live_lift_owes_a_lift_for_a_pedal_a_stored_press_put_down() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        pedals.confirm_queued_live(&[control(0, 64, 127)]);
        pedals.refuse_live(&control(0, 64, 0));

        assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
    }

    /// The pedal follows the events in the order the instrument is handed
    /// them: a lift then a press leaves it down, a press then a lift up.
    #[test]
    fn the_instrument_pedal_follows_the_last_event_it_was_handed() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.confirm_queued_live(&[control(0, 64, 0), control(0, 64, 127)]);
        pedals.refuse_live(&control(0, 64, 0));
        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![(0, sustain_lift())],
            "a lift then a press leaves the pedal down"
        );

        pedals.confirm_queued_live(&[control(0, 64, 127), control(0, 64, 0)]);
        pedals.refuse_live(&control(0, 64, 0));
        assert!(
            !pedals.owes_live_lifts(),
            "a press then a lift leaves the pedal up"
        );

        pedals.confirm_queued_live(&[control(0, 64, 127), control(0, CC_RESET_ALL_CONTROLLERS, 0)]);
        pedals.refuse_live(&control(0, 64, 0));
        assert!(
            !pedals.owes_live_lifts(),
            "Reset All Controllers lets the pedal go"
        );
    }

    /// A queued lift and then a queued press of the player's pedal: the lift
    /// reaches the instrument, which never sheds one, and a full buffer sheds
    /// the press. The instrument has the pedal up, so the player's claim ends
    /// and a stored press after it is lifted at the next edge.
    #[test]
    fn a_delivered_lift_ends_the_claim_when_the_press_queued_after_it_is_shed() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.queue_live(&control(0, 64, 0));
        pedals.queue_live(&control(0, 64, 127));
        pedals.confirm_queued_live(&[control(0, 64, 0)]);

        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();

        assert_eq!(
            lifts(&mut pedals),
            vec![(0, sustain_lift())],
            "the stored press is lifted: the player's foot is off"
        );
    }

    /// An older owed bend is being paid when the player's next bend is
    /// refused, or their Reset All Controllers with its centred wheel: the
    /// older payment arriving alone leaves the wheel short of the newer
    /// position, so that one stays owed until it arrives.
    #[test]
    fn a_bend_owed_while_an_older_payment_is_in_flight_stays_owed_until_it_arrives() {
        for refused in [bend(0, 8_192), control(0, CC_RESET_ALL_CONTROLLERS, 0)] {
            let mut pedals = StoredPedals::default();
            pedals.refuse_live(&bend(0, 12_000));
            let older_payment = pay_owed_live(&mut pedals);
            pedals.refuse_live(&refused);
            pedals.confirm_queued_live(&older_payment);

            assert!(
                pedals.owes_live_bends(),
                "{:?} is still owed",
                refused.message
            );
            assert_eq!(
                deliver_owed_live(&mut pedals),
                vec![(0, MidiChannelMessage::PitchBend { value: 8_192 })]
            );
            assert!(!pedals.owes_live_releases());
        }
    }

    /// A stored press is down, the player lifts, presses again and sends All
    /// Notes Off. Their lift reached the instrument, whether delivered at once
    /// or refused and paid ahead of the press, so the stored press is
    /// answered: the stop owes nothing and the player's later press stays down.
    #[test]
    fn a_live_lift_the_instrument_receives_answers_a_stored_press_whatever_its_fate() {
        for refused in [false, true] {
            let mut pedals = StoredPedals::default();
            let stored_press = control(0, 64, 100);
            pedals.track(&stored_press);
            pedals.confirm_queued_live(&[stored_press]);

            let lift = control(0, 64, 0);
            let mut block = Vec::new();
            if refused {
                pedals.refuse_live(&lift);
                block = pay_owed_live(&mut pedals);
            } else {
                pedals.queue_live(&lift);
                block.push(lift);
            }
            for event in [control(0, 64, 127), control(0, CC_ALL_NOTES_OFF, 0)] {
                pedals.queue_live(&event);
                block.push(event);
            }
            pedals.confirm_queued_live(&block);
            pedals.owe_lifts();

            assert!(lifts(&mut pedals).is_empty(), "lift refused: {refused}");
            assert!(!pedals.owes_lifts());
            assert!(!pedals.owes_live_lifts());
        }
    }

    /// A Reset All Controllers stored playback sends lifts every pedal of its
    /// channel on the instrument, so it answers the stored presses there, and
    /// only there: the edge owes those presses nothing.
    #[test]
    fn a_stored_reset_all_controllers_answers_the_stored_presses_of_its_channel() {
        let mut pedals = StoredPedals::default();
        for controller in [CC_SUSTAIN, CC_SOSTENUTO, CC_SOFT] {
            for channel in [0, 5] {
                let press = control(channel, controller, 100);
                pedals.track(&press);
                pedals.confirm_queued_live(&[press]);
            }
        }

        let reset = control(5, CC_RESET_ALL_CONTROLLERS, 0);
        pedals.track(&reset);
        pedals.confirm_queued_live(&[reset]);
        pedals.owe_lifts();

        let mut paid = lifts(&mut pedals);
        paid.sort_by_key(|(_, message)| match message {
            MidiChannelMessage::ControlChange { controller, .. } => *controller,
            _ => 0,
        });
        let lift_on_channel_0 = |controller| {
            (
                0,
                MidiChannelMessage::ControlChange {
                    controller,
                    value: 0,
                },
            )
        };
        assert_eq!(
            paid,
            vec![
                lift_on_channel_0(CC_SUSTAIN),
                lift_on_channel_0(CC_SOSTENUTO),
                lift_on_channel_0(CC_SOFT),
            ],
            "channel 5 is answered by its reset; channel 0 is still owed its three"
        );
    }

    /// A lift payment a bypass discards never reached the instrument, so the
    /// stored press under it stays engaged and the stop still lifts it.
    #[test]
    fn a_discarded_lift_payment_leaves_the_stored_press_engaged() {
        let mut pedals = StoredPedals::default();
        let stored_press = control(0, 64, 100);
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&[stored_press]);
        pedals.refuse_live(&control(0, 64, 0));
        assert_eq!(pay_owed_live(&mut pedals).len(), 1);
        pedals.forget_queued_live();
        pedals.owe_lifts();

        assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
        assert!(
            pedals.owes_live_lifts(),
            "the discarded payment is owed again"
        );
    }

    /// A stop owes the stored press a lift in the block that pays the
    /// player's refused lift. The paid lift answers the press once it
    /// arrives, so the stop sends no second lift beside it.
    #[test]
    fn a_stop_beside_a_lift_payment_waits_for_its_delivery() {
        let mut pedals = StoredPedals::default();
        let stored_press = control(0, 64, 100);
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&[stored_press]);
        pedals.refuse_live(&control(0, 64, 0));
        pedals.owe_lifts();

        let mut queue = queue_of(&pay_owed_live(&mut pedals));
        assert_eq!(queue.len(), 1);
        assert!(
            pay_edges(&mut pedals, &mut queue).is_empty(),
            "no second lift in the block"
        );

        pedals.confirm_queued_live(queue.as_slice());
        assert!(lifts(&mut pedals).is_empty());
        assert!(!pedals.owes_lifts());
        assert!(!pedals.owes_live_lifts());
    }

    /// Reset All Controllers and then a bend are queued, and a full buffer
    /// sheds the bend. The Reset All Controllers that arrives is older than
    /// the bend, so the player's last position is owed and paid. Queued the
    /// other way round, the Reset All Controllers is the channel's latest
    /// wheel move and settles the shed bend.
    #[test]
    fn a_bend_shed_behind_a_delivered_reset_all_controllers_is_owed() {
        let reset = control(0, CC_RESET_ALL_CONTROLLERS, 0);
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&reset);
        pedals.queue_live(&bend(0, 12_000));
        pedals.confirm_queued_live(&[reset]);

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![(0, MidiChannelMessage::PitchBend { value: 12_000 })]
        );
        assert!(!pedals.owes_live_releases());

        let mut pedals = StoredPedals::default();
        pedals.queue_live(&bend(0, 12_000));
        pedals.queue_live(&reset);
        pedals.confirm_queued_live(&[reset]);

        assert!(
            !pedals.owes_live_bends(),
            "the later reset centred the wheel"
        );
    }

    /// The player's press and then All Notes Off are queued, and their lift
    /// is refused. All Notes Off leaves the pedal down, so the press still
    /// puts it down on the instrument, and the refused lift is owed.
    #[test]
    fn a_lift_refused_behind_a_queued_press_and_all_notes_off_is_owed() {
        let mut pedals = StoredPedals::default();
        let queued = [control(0, 64, 127), control(0, CC_ALL_NOTES_OFF, 0)];
        for event in &queued {
            pedals.queue_live(event);
        }
        pedals.refuse_live(&control(0, 64, 0));
        pedals.confirm_queued_live(&queued);

        assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
        assert!(!pedals.owes_live_releases());
    }

    /// The player's lift is refused and its owed lift is queued ahead of their
    /// next press, and then their next lift is refused too. The older payment
    /// lifts the pedal before that press puts it down again, so its arrival
    /// does not settle the newer debt, which is paid behind the press.
    #[test]
    fn a_lift_owed_while_an_older_lift_payment_is_in_flight_stays_owed_until_paid() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.refuse_live(&control(0, 64, 0));
        let mut block = pay_owed_live(&mut pedals);
        let press = control(0, 64, 127);
        pedals.queue_live(&press);
        block.push(press);
        pedals.refuse_live(&control(0, 64, 0));
        pedals.confirm_queued_live(&block);

        assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
        assert!(!pedals.owes_live_releases());
    }

    /// The player's press and a stored press of the same pedal share one
    /// block, and a full buffer sheds the player's: only the stored press
    /// reaches the instrument, so the player holds nothing and the edge lifts
    /// the stored press. Both delivered, the pedal is the player's.
    #[test]
    fn a_stored_press_delivered_beside_a_shed_live_press_leaves_no_claim() {
        let live_press = control(0, 64, 127);
        let stored_press = control(0, 64, 100);
        for (case, delivered, expected_lifts) in [
            (
                "live press shed",
                vec![stored_press],
                vec![(0, sustain_lift())],
            ),
            ("both delivered", vec![live_press, stored_press], Vec::new()),
        ] {
            let mut pedals = StoredPedals::default();
            pedals.queue_live(&live_press);
            pedals.track(&stored_press);
            pedals.confirm_queued_live(&delivered);
            pedals.owe_lifts();

            assert_eq!(lifts(&mut pedals), expected_lifts, "{case}");
            assert!(!pedals.owes_lifts());
        }
    }

    /// The player's half-press is queued, then a refused lift ends the claim
    /// and its payment is queued, then a full press is queued and a full
    /// buffer sheds it. The half-press mark the refusal ended must not credit
    /// the shed press: the instrument took the half-press and the lift, so the
    /// player holds nothing and a later stored press meets the edge's lift.
    #[test]
    fn a_refused_lift_ends_the_half_press_mark_so_a_shed_press_claims_nothing() {
        let half_press = control(0, 64, 30);
        let mut pedals = StoredPedals::default();
        pedals.queue_live(&half_press);
        pedals.refuse_live(&control(0, 64, 0));
        let mut delivered = vec![half_press];
        delivered.extend(pay_owed_live(&mut pedals));
        pedals.queue_live(&control(0, 64, 127));

        pedals.confirm_queued_live(&delivered);
        pedals.track(&control(0, 64, 100));
        pedals.owe_lifts();

        assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
    }

    /// An edge spares its lift for the player's press still queued ahead of
    /// it, and the render then queues stored presses behind that press, the
    /// older of them shed. The press is kept (the render never sheds a press
    /// queued before it), so it arrives whatever the count of stored presses
    /// behind it says, and the edge's debt is settled: nothing is owed.
    #[test]
    fn a_spared_live_press_arrives_though_stored_presses_queue_behind_it() {
        let live_press = control(0, 64, 127);
        let stored_press = control(0, 64, 100);
        let mut pedals = StoredPedals::default();
        pedals.track(&stored_press);
        pedals.queue_live(&live_press);
        pedals.owe_lifts();
        let mut queue = queue_of(&[live_press]);
        assert!(pay_edges(&mut pedals, &mut queue).is_empty());
        pedals.spare_queued_presses(queue.as_slice());

        pedals.track(&stored_press);
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&[live_press, stored_press]);

        assert!(!pedals.owes_lifts(), "the player's press arrived");
    }

    /// The player's sustain press on channel 0 queued, and the drain-end queue
    /// holds `others` but not that press (a full buffer shed it). The edge's
    /// lift for a stored press on channel 0 is paid unless one of `others`
    /// counts as the player's press, which only a press of that pedal on that
    /// channel does.
    fn lifts_paid_with_the_players_press_shed_from_a_queue_of(
        others: &[MidiNoteEvent],
    ) -> Vec<(i16, MidiChannelMessage)> {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        pedals.queue_live(&control(0, 64, 127));
        pedals.owe_lifts();
        let mut queue = queue_of(others);
        pay_edges(&mut pedals, &mut queue)
    }

    fn sustain_lift_on_channel_0() -> Vec<(i16, MidiChannelMessage)> {
        vec![(
            0,
            MidiChannelMessage::ControlChange {
                controller: 64,
                value: 0,
            },
        )]
    }

    /// The model enumerates one channel and sustain only, so the filters that
    /// tell one channel's presses and one pedal's presses apart are held here.
    #[test]
    fn a_press_of_the_same_pedal_on_another_channel_is_not_the_players_press() {
        assert_eq!(
            lifts_paid_with_the_players_press_shed_from_a_queue_of(&[control(1, 64, 127)]),
            sustain_lift_on_channel_0()
        );
    }

    #[test]
    fn a_press_of_another_pedal_on_the_same_channel_is_not_the_players_press() {
        for other_pedal in [66, 67] {
            assert_eq!(
                lifts_paid_with_the_players_press_shed_from_a_queue_of(&[control(
                    0,
                    other_pedal,
                    127
                )]),
                sustain_lift_on_channel_0(),
                "pedal {other_pedal}"
            );
        }
    }

    /// A half press is never shed, so it is not a sheddable press the player's
    /// press could be among.
    #[test]
    fn a_held_half_press_of_the_pedal_is_not_the_players_press() {
        assert_eq!(
            lifts_paid_with_the_players_press_shed_from_a_queue_of(&[control(0, 64, 30)]),
            sustain_lift_on_channel_0()
        );
    }

    /// The same count with the press queued: it is spared, so a press of its
    /// own pedal and channel is what makes the edge keep its lift.
    #[test]
    fn a_queued_press_of_the_pedal_on_its_channel_is_the_players_press() {
        assert!(
            lifts_paid_with_the_players_press_shed_from_a_queue_of(&[control(0, 64, 127)])
                .is_empty()
        );
    }

    /// A lift owed for a refused live lift, whose payment the buffer refuses,
    /// and then the player presses that pedal again and the instrument takes
    /// it. The instrument has the pedal down under the player's foot, so the
    /// old lift is settled: paid now, it would lift the pedal the player holds.
    #[test]
    fn a_delivered_live_press_settles_the_lift_owed_for_that_pedal() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.refuse_live(&control(0, 64, 0));
        assert!(!pedals.pay_owed_live_releases(|_| false));

        deliver_live(&mut pedals, control(0, 64, 127));

        assert!(
            pay_owed_live(&mut pedals).is_empty(),
            "no lift under the player's foot"
        );
        assert!(!pedals.owes_live_lifts());
    }

    /// A stored press is down when an edge owes it a lift, and a lift reaches
    /// the instrument in the same queue: the player's, a refused lift's owed
    /// payment, or the edge's own. A stored press after it in that queue is
    /// the next pass's: the old debt is answered and never lifts it.
    #[test]
    fn a_delivered_lift_answers_the_edge_debt_and_spares_the_next_passs_press() {
        let lift = control(0, 64, 0);
        let next_press = control(0, 64, 127);
        for answer in ["queued live lift", "owed lift payment", "edge lift"] {
            let mut pedals = StoredPedals::default();
            let stored_press = control(0, 64, 127);
            pedals.track(&stored_press);
            pedals.confirm_queued_live(&[stored_press]);
            let mut queue = MidiEventBuffer::new();
            match answer {
                "queued live lift" => {
                    pedals.queue_live(&lift);
                    assert!(queue.try_push(lift));
                }
                "owed lift payment" => {
                    pedals.refuse_live(&lift);
                    queue = queue_of(&pay_owed_live(&mut pedals));
                }
                _ => {}
            }
            pedals.owe_lifts();

            let edge_lifts = pay_edges(&mut pedals, &mut queue);
            let expected_edge_lifts = usize::from(answer == "edge lift");
            assert_eq!(edge_lifts.len(), expected_edge_lifts, "{answer}");
            pedals.track(&next_press);
            assert!(queue.try_push(next_press));
            pedals.confirm_queued_live(queue.as_slice());

            assert!(
                lifts(&mut pedals).is_empty(),
                "{answer}: the next pass's press stays down"
            );
            assert!(!pedals.owes_lifts(), "{answer}");
            pedals.owe_lifts();
            assert_eq!(
                lifts(&mut pedals),
                vec![(0, sustain_lift())],
                "{answer}: the next edge lifts the next pass's press"
            );
        }
    }

    /// The old debt answered on channel 0 leaves channel 1's alone: its lift
    /// is paid, and a stored press after the edge on channel 0 stays down.
    #[test]
    fn a_debt_answered_on_one_channel_leaves_another_channels_lift_owed() {
        let mut pedals = StoredPedals::default();
        let stored = [
            control(0, 64, 127),
            control(1, 64, 127),
            control(1, 66, 127),
        ];
        for event in &stored {
            pedals.track(event);
        }
        pedals.confirm_queued_live(&stored);
        let lift = control(0, 64, 0);
        pedals.queue_live(&lift);
        pedals.owe_lifts();

        let mut queue = queue_of(&[lift]);
        assert_eq!(
            pay_edges(&mut pedals, &mut queue),
            vec![
                (1, sustain_lift()),
                (
                    1,
                    MidiChannelMessage::ControlChange {
                        controller: 66,
                        value: 0
                    }
                ),
            ],
            "channel 1's pedals are lifted beside channel 0's live lift"
        );
        let next_press = control(0, 64, 127);
        pedals.track(&next_press);
        assert!(queue.try_push(next_press));
        pedals.confirm_queued_live(queue.as_slice());

        assert!(!pedals.owes_lifts());
        pedals.owe_lifts();
        assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
    }

    /// An edge lift a bypass discards with its queue never reached the
    /// instrument, so it is still owed and paid at the next block.
    #[test]
    fn an_edge_lift_a_discard_takes_is_paid_again() {
        let mut pedals = StoredPedals::default();
        pedals.track(&control(0, 64, 127));
        pedals.owe_lifts();
        assert_eq!(pay_edges(&mut pedals, &mut MidiEventBuffer::new()).len(), 1);
        pedals.forget_queued_live();

        assert!(pedals.owes_lifts());
        assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
        assert!(!pedals.owes_lifts());
    }

    /// A sustain half-press (below 64) is a held event the buffer never
    /// sheds, so the player's half-pedal that arrives claims the pedal even
    /// when the stored press queued behind it is shed. The other way round,
    /// a stored half-press arriving beside the player's shed press claims
    /// nothing for the player, and one arriving behind the player's press
    /// that also arrived takes nothing from their claim.
    #[test]
    fn a_live_press_claims_the_pedal_exactly_when_it_arrives_whatever_its_value() {
        let mut pedals = StoredPedals::default();
        let half_press = control(0, 64, 30);
        pedals.queue_live(&half_press);
        pedals.track(&control(0, 64, 100));
        pedals.confirm_queued_live(&[half_press]);
        pedals.owe_lifts();
        assert!(
            lifts(&mut pedals).is_empty(),
            "no lift under the player's half-pedal"
        );
        assert!(!pedals.owes_lifts());

        let mut pedals = StoredPedals::default();
        let stored_half_press = control(0, 64, 30);
        pedals.queue_live(&control(0, 64, 127));
        pedals.track(&stored_half_press);
        pedals.confirm_queued_live(&[stored_half_press]);
        pedals.owe_lifts();
        assert_eq!(
            lifts(&mut pedals),
            vec![(0, sustain_lift())],
            "the player's press was shed, so the stored half-press is lifted"
        );

        let mut pedals = StoredPedals::default();
        let live_press = control(0, 64, 127);
        pedals.queue_live(&live_press);
        pedals.track(&stored_half_press);
        pedals.confirm_queued_live(&[live_press, stored_half_press]);
        pedals.owe_lifts();
        assert!(
            lifts(&mut pedals).is_empty(),
            "both arrived, so the player holds the pedal and nothing is lifted"
        );
        assert!(!pedals.owes_lifts());
    }

    /// The player's lift was queued and a bypass discarded it: the lift never
    /// arrived, but the player let go, so the claim ends and a stored press
    /// after it is lifted at the next edge.
    #[test]
    fn a_discarded_live_lift_ends_the_claim() {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.queue_live(&control(0, 64, 0));
        pedals.forget_queued_live();
        let stored_press = control(0, 64, 100);
        pedals.track(&stored_press);
        pedals.confirm_queued_live(&[stored_press]);
        pedals.owe_lifts();

        assert_eq!(lifts(&mut pedals), vec![(0, sustain_lift())]);
    }

    /// A pedal, bend or channel mode message off the sixteen MIDI channels
    /// names no channel the ledger holds: it moves nothing and owes nothing.
    #[test]
    fn a_message_off_the_sixteen_channels_moves_nothing() {
        let mut pedals = StoredPedals::default();
        for channel in [-1, 16, i16::MAX] {
            let press = control(channel, 64, 127);
            pedals.track(&press);
            pedals.queue_live(&press);
            pedals.queue_live(&bend(channel, 12_000));
            pedals.queue_live(&control(channel, CC_RESET_ALL_CONTROLLERS, 0));
            pedals.confirm_queued_live(&[press]);
            pedals.refuse_live(&control(channel, 64, 0));
            pedals.refuse_live(&bend(channel, 3_000));
        }
        pedals.owe_lifts();

        assert!(lifts(&mut pedals).is_empty());
        assert!(!pedals.owes_live_releases());
        assert_eq!(pedals, StoredPedals::default());
    }

    const LAST_CHANNEL: i16 = 15;
    const ALL_PEDALS: [u8; 3] = [CC_SUSTAIN, CC_SOSTENUTO, CC_SOFT];

    fn pedal_lift(controller: u8) -> (i16, MidiChannelMessage) {
        (
            LAST_CHANNEL,
            MidiChannelMessage::ControlChange {
                controller,
                value: 0,
            },
        )
    }

    fn deliver_all_pedal_presses_on_last_channel(pedals: &mut StoredPedals) {
        for controller in ALL_PEDALS {
            deliver_live(pedals, control(LAST_CHANNEL, controller, 127));
        }
    }

    /// A live lift a discard takes owes the lift of the pedal it names, for
    /// every pedal and on the last channel.
    #[test]
    fn a_discarded_live_lift_owes_the_lift_of_each_pedal_on_the_last_channel() {
        for controller in ALL_PEDALS {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(LAST_CHANNEL, controller, 127));
            pedals.queue_live(&control(LAST_CHANNEL, controller, 0));
            pedals.forget_queued_live();

            assert_eq!(
                deliver_owed_live(&mut pedals),
                vec![pedal_lift(controller)],
                "pedal {controller}"
            );
        }
    }

    /// A lift the device refused is owed, whatever the pedal and channel,
    /// until the instrument receives its payment.
    #[test]
    fn a_refused_lift_of_each_pedal_is_owed_until_the_instrument_receives_it() {
        for controller in ALL_PEDALS {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(LAST_CHANNEL, controller, 127));
            pedals.refuse_live(&control(LAST_CHANNEL, controller, 0));

            assert!(pedals.owes_live_lifts(), "pedal {controller}: owed");
            assert!(pedals.owes_live_releases(), "pedal {controller}: unpaid");
            assert_eq!(deliver_owed_live(&mut pedals), vec![pedal_lift(controller)]);
            assert!(!pedals.owes_live_lifts(), "pedal {controller}: received");
            assert!(!pedals.owes_live_releases());
        }
    }

    /// An edge owes the stored press of each pedal on the last channel a lift,
    /// and owes it until the lift reaches the instrument.
    #[test]
    fn an_edge_owes_the_stored_press_of_each_pedal_on_the_last_channel() {
        for controller in ALL_PEDALS {
            let mut pedals = StoredPedals::default();
            pedals.track(&control(LAST_CHANNEL, controller, 100));
            pedals.owe_lifts();

            assert!(pedals.owes_lifts(), "pedal {controller}: owed");
            assert_eq!(lifts(&mut pedals), vec![pedal_lift(controller)]);
            assert!(!pedals.owes_lifts(), "pedal {controller}: paid");
        }
    }

    /// A Reset All Controllers a discard takes lifts every pedal of its
    /// channel on the instrument, so each one the instrument has down is owed.
    #[test]
    fn a_discarded_reset_owes_every_held_pedal_of_the_last_channel() {
        let mut pedals = StoredPedals::default();
        deliver_all_pedal_presses_on_last_channel(&mut pedals);
        pedals.queue_live(&control(LAST_CHANNEL, CC_RESET_ALL_CONTROLLERS, 0));
        pedals.forget_queued_live();

        assert_eq!(
            deliver_owed_live(&mut pedals),
            vec![
                pedal_lift(CC_SUSTAIN),
                pedal_lift(CC_SOSTENUTO),
                pedal_lift(CC_SOFT),
                (LAST_CHANNEL, MidiChannelMessage::PitchBend { value: 8_192 }),
            ]
        );
    }

    /// A Reset All Controllers the instrument receives lets go of every pedal
    /// it has down on the channel, so a refused lift owes none of them.
    #[test]
    fn a_received_reset_lets_every_pedal_of_the_last_channel_go() {
        let mut pedals = StoredPedals::default();
        deliver_all_pedal_presses_on_last_channel(&mut pedals);
        pedals.confirm_queued_live(&[control(LAST_CHANNEL, CC_RESET_ALL_CONTROLLERS, 0)]);
        for controller in ALL_PEDALS {
            pedals.refuse_live(&control(LAST_CHANNEL, controller, 0));
        }

        assert!(!pedals.owes_live_lifts());
    }

    /// A live press queued at the drain's end is spared whatever stored
    /// presses queue behind it, for every pedal and on the last channel.
    #[test]
    fn a_live_press_queued_at_the_drains_end_is_spared_for_each_pedal() {
        for controller in ALL_PEDALS {
            let live_press = control(LAST_CHANNEL, controller, 127);
            let stored_press = control(LAST_CHANNEL, controller, 100);
            let mut pedals = StoredPedals::default();
            pedals.track(&stored_press);
            pedals.queue_live(&live_press);
            pedals.owe_lifts();
            let mut queue = queue_of(&[live_press]);
            assert!(pay_edges(&mut pedals, &mut queue).is_empty());
            pedals.spare_queued_presses(queue.as_slice());

            pedals.track(&stored_press);
            pedals.track(&stored_press);
            pedals.confirm_queued_live(&[live_press, stored_press]);

            assert!(
                !pedals.owes_lifts(),
                "pedal {controller}: the press arrived"
            );
        }
    }

    /// Reset All Controllers and All Notes Off each end the player's claim on
    /// every pedal of the channel, so a stored press after either is lifted at
    /// the next edge.
    #[test]
    fn reset_and_all_notes_off_end_the_claim_on_every_pedal_of_the_last_channel() {
        for ending in [CC_RESET_ALL_CONTROLLERS, CC_ALL_NOTES_OFF] {
            let mut pedals = StoredPedals::default();
            deliver_all_pedal_presses_on_last_channel(&mut pedals);
            deliver_live(&mut pedals, control(LAST_CHANNEL, ending, 0));
            for controller in ALL_PEDALS {
                pedals.track(&control(LAST_CHANNEL, controller, 100));
            }
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![
                    pedal_lift(CC_SUSTAIN),
                    pedal_lift(CC_SOSTENUTO),
                    pedal_lift(CC_SOFT),
                ],
                "controller {ending}"
            );
        }
    }

    /// A live Reset All Controllers the instrument receives answers the stored
    /// presses of its channel on every pedal, so the edge owes them nothing.
    #[test]
    fn a_received_live_reset_answers_every_stored_pedal_press_of_its_channel() {
        let mut pedals = StoredPedals::default();
        for controller in ALL_PEDALS {
            pedals.track(&control(LAST_CHANNEL, controller, 100));
        }
        let reset = control(LAST_CHANNEL, CC_RESET_ALL_CONTROLLERS, 0);
        pedals.queue_live(&reset);
        pedals.confirm_queued_live(&[reset]);
        pedals.owe_lifts();

        assert!(lifts(&mut pedals).is_empty());
    }

    /// A press the player's own queued Reset All Controllers follows is up by
    /// the time a later refusal is read, for every pedal of the channel.
    #[test]
    fn every_pedal_press_reset_in_the_queue_is_owed_no_lift_by_a_later_refusal() {
        let mut pedals = StoredPedals::default();
        for controller in ALL_PEDALS {
            pedals.queue_live(&control(LAST_CHANNEL, controller, 127));
        }
        pedals.queue_live(&control(LAST_CHANNEL, CC_RESET_ALL_CONTROLLERS, 0));
        for controller in ALL_PEDALS {
            pedals.refuse_live(&control(LAST_CHANNEL, controller, 0));
        }

        assert!(!pedals.owes_live_lifts());
    }

    /// The channels a per-pedal scenario runs on: the first and the last, so an
    /// index fixed at channel 0 fails on the last.
    const CHANNELS_UNDER_TEST: [i16; 2] = [0, LAST_CHANNEL];

    /// Run `scenario` for each of the three pedals on each channel under test,
    /// handing it a label naming the pedal and channel.
    fn for_each_pedal_and_channel(mut scenario: impl FnMut(u8, i16, &str)) {
        for controller in ALL_PEDALS {
            for channel in CHANNELS_UNDER_TEST {
                scenario(
                    controller,
                    channel,
                    &format!("CC{controller} on channel {channel}"),
                );
            }
        }
    }

    fn lift_on(channel: i16, controller: u8) -> (i16, MidiChannelMessage) {
        (
            channel,
            MidiChannelMessage::ControlChange {
                controller,
                value: 0,
            },
        )
    }

    /// A stored lift ends the stored press of its own pedal, and no other.
    #[test]
    fn a_stored_lift_ends_the_stored_press_of_each_pedal_on_each_channel() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            pedals.track(&control(channel, controller, 100));
            pedals.track(&control(channel, controller, 0));
            pedals.owe_lifts();

            assert!(!pedals.owes_lifts(), "{label}: nothing is owed");
            assert!(lifts(&mut pedals).is_empty(), "{label}: nothing is paid");
        });
    }

    /// A stored press queued after the player's lift is the next one's: the
    /// lift that arrives does not answer it.
    #[test]
    fn a_stored_press_after_a_queued_lift_is_not_answered_by_that_lift() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            let lift = control(channel, controller, 0);
            let press = control(channel, controller, 100);
            pedals.track(&press);
            pedals.queue_live(&lift);
            pedals.track(&press);
            pedals.confirm_queued_live(&[lift, press]);
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}"
            );
        });
    }

    /// A queued lift that arrives answers the stored press queued ahead of it.
    #[test]
    fn a_queued_live_lift_answers_the_stored_press_ahead_of_it_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            let lift = control(channel, controller, 0);
            pedals.track(&control(channel, controller, 100));
            pedals.queue_live(&lift);
            pedals.confirm_queued_live(&[lift]);
            pedals.owe_lifts();

            assert!(lifts(&mut pedals).is_empty(), "{label}");
        });
    }

    /// The edge's own lift, delivered, settles the debt it was queued for.
    #[test]
    fn a_delivered_edge_lift_settles_its_debt_for_each_pedal_and_channel() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}"
            );
            assert!(!pedals.owes_lifts(), "{label}: the lift arrived");
        });
    }

    /// The press an edge spared its lift for leaves the stored press queued
    /// after the edge engaged, for each pedal.
    #[test]
    fn a_spared_edge_leaves_the_next_passs_press_engaged_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            let press = control(channel, controller, 127);
            pedals.track(&press);
            pedals.queue_live(&press);
            pedals.owe_lifts();
            assert!(
                pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty(),
                "{label}: the lift is spared"
            );
            pedals.track(&press);
            pedals.confirm_queued_live(&[press, press]);
            pedals.owe_lifts();

            assert!(
                pedals.owes_lifts(),
                "{label}: the next pass's press is down"
            );
        });
    }

    /// The player's queued press claims its pedal only when it arrives, and a
    /// full buffer shedding it leaves the stored press behind it to be lifted.
    #[test]
    fn a_queued_live_press_claims_the_pedal_only_when_it_arrives_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let live = control(channel, controller, 127);
            let stored = control(channel, controller, 100);

            let mut shed = StoredPedals::default();
            shed.queue_live(&live);
            shed.track(&stored);
            shed.track(&stored);
            shed.confirm_queued_live(&[stored, stored]);
            shed.owe_lifts();
            assert_eq!(
                lifts(&mut shed),
                vec![lift_on(channel, controller)],
                "{label}: the player's press was shed"
            );

            let mut arrived = StoredPedals::default();
            arrived.queue_live(&live);
            arrived.track(&stored);
            arrived.track(&stored);
            arrived.confirm_queued_live(&[live, stored, stored]);
            arrived.owe_lifts();
            assert!(
                lifts(&mut arrived).is_empty(),
                "{label}: the player's press arrived"
            );
            assert!(!arrived.owes_lifts(), "{label}: nothing is owed");
        });
    }

    /// A press queued anew drops the spare the last one had, so the stored
    /// presses behind it can shed it.
    #[test]
    fn a_live_press_queued_anew_drops_the_spare_of_the_press_before_it() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let live = control(channel, controller, 127);
            let stored = control(channel, controller, 100);
            let mut pedals = StoredPedals::default();
            pedals.track(&stored);
            pedals.queue_live(&live);
            pedals.spare_queued_presses(queue_of(&[live]).as_slice());
            pedals.queue_live(&live);
            pedals.track(&stored);
            pedals.track(&stored);
            pedals.confirm_queued_live(&[stored, stored]);
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}: the older spare no longer holds"
            );
        });
    }

    /// A press queued anew restarts the count of stored presses behind it.
    #[test]
    fn a_live_press_queued_anew_restarts_the_count_of_stored_presses_behind_it() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let live = control(channel, controller, 127);
            let stored = control(channel, controller, 100);
            let mut pedals = StoredPedals::default();
            pedals.queue_live(&live);
            pedals.track(&stored);
            pedals.track(&stored);
            pedals.queue_live(&live);
            pedals.track(&stored);
            pedals.confirm_queued_live(&[live, stored]);
            pedals.owe_lifts();

            assert!(
                lifts(&mut pedals).is_empty(),
                "{label}: the press arrived beside the one stored press after it"
            );
        });
    }

    /// A lift refused while the player's press is still queued owes the lift
    /// of the pedal that press will put down, though the instrument has none
    /// down yet.
    #[test]
    fn a_lift_refused_behind_a_queued_press_owes_that_pedals_lift() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            pedals.queue_live(&control(channel, controller, 127));
            pedals.refuse_live(&control(channel, controller, 0));

            assert_eq!(
                deliver_owed_live(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}"
            );
        });
    }

    /// A lift refused after the player's own queued lift owes nothing: the
    /// pedal is up by then.
    #[test]
    fn a_lift_refused_after_a_queued_lift_owes_nothing_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            pedals.queue_live(&control(channel, controller, 127));
            pedals.queue_live(&control(channel, controller, 0));
            pedals.refuse_live(&control(channel, controller, 0));

            assert!(!pedals.owes_live_lifts(), "{label}");
        });
    }

    /// A press the queued lift follows does not claim the pedal once
    /// delivered, though more presses arrive than were stored behind it.
    #[test]
    fn a_press_lifted_in_the_queue_claims_nothing_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let live = control(channel, controller, 127);
            let lift = control(channel, controller, 0);
            let stored = control(channel, controller, 100);
            let mut pedals = StoredPedals::default();
            pedals.queue_live(&live);
            pedals.queue_live(&lift);
            pedals.track(&stored);
            pedals.confirm_queued_live(&[live, lift, stored]);
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}"
            );
        });
    }

    /// The player's lift, All Notes Off and Reset All Controllers each end a
    /// claim the instrument was handed, for each pedal and channel.
    #[test]
    fn every_ending_of_the_claim_lets_the_next_stored_press_be_lifted_for_each_pedal() {
        let channel_endings = [Some(CC_ALL_NOTES_OFF), Some(CC_RESET_ALL_CONTROLLERS), None];
        for channel_ending in channel_endings {
            for_each_pedal_and_channel(|controller, channel, label| {
                let ending = channel_ending.unwrap_or(controller);
                let mut pedals = StoredPedals::default();
                deliver_live(&mut pedals, control(channel, controller, 127));
                deliver_live(&mut pedals, control(channel, ending, 0));
                pedals.track(&control(channel, controller, 100));
                pedals.owe_lifts();

                assert_eq!(
                    lifts(&mut pedals),
                    vec![lift_on(channel, controller)],
                    "{label} ended by controller {ending}"
                );
            });
        }
    }

    /// An All Notes Off or Reset All Controllers queued behind the player's
    /// press keeps it from claiming the pedal.
    #[test]
    fn a_press_followed_by_a_channel_release_in_the_queue_claims_nothing() {
        for ending in [CC_ALL_NOTES_OFF, CC_RESET_ALL_CONTROLLERS] {
            for_each_pedal_and_channel(|controller, channel, label| {
                let live = control(channel, controller, 127);
                let release = control(channel, ending, 0);
                let stored = control(channel, controller, 100);
                let mut pedals = StoredPedals::default();
                pedals.queue_live(&live);
                pedals.queue_live(&release);
                pedals.track(&stored);
                pedals.confirm_queued_live(&[live, release, stored]);
                pedals.owe_lifts();

                assert_eq!(
                    lifts(&mut pedals),
                    vec![lift_on(channel, controller)],
                    "{label} behind controller {ending}"
                );
            });
        }
    }

    /// A claim stands through a later queue that carries something else.
    #[test]
    fn a_standing_claim_survives_a_queue_that_moves_something_else_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(channel, controller, 127));
            deliver_live(&mut pedals, bend(channel, 12_000));
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();

            assert!(lifts(&mut pedals).is_empty(), "{label}");
        });
    }

    /// A lift the player's refusal owes for a pedal the instrument has down is
    /// owed until it is paid, and the payment settles it.
    #[test]
    fn a_refused_lift_of_a_delivered_press_is_owed_then_settled_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(channel, controller, 127));
            pedals.refuse_live(&control(channel, controller, 0));

            assert_eq!(
                deliver_owed_live(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}"
            );
            assert!(!pedals.owes_live_lifts(), "{label}: the payment arrived");
            assert!(deliver_owed_live(&mut pedals).is_empty(), "{label}");
        });
    }

    /// A refused lift ends the player's claim, so the stored press after it is
    /// lifted at the next edge.
    #[test]
    fn a_refused_lift_ends_the_claim_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(channel, controller, 127));
            pedals.refuse_live(&control(channel, controller, 0));
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}"
            );
        });
    }

    /// A refused lift behind a queued press marks that press up, so it claims
    /// nothing once delivered.
    #[test]
    fn a_press_behind_a_refused_lift_claims_nothing_once_delivered_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let live = control(channel, controller, 127);
            let mut pedals = StoredPedals::default();
            pedals.queue_live(&live);
            pedals.refuse_live(&control(channel, controller, 0));
            pedals.confirm_queued_live(&[live]);
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}"
            );
        });
    }

    /// A lift payment in flight when the same pedal is refused anew settles
    /// nothing: the new debt is paid behind it.
    #[test]
    fn a_lift_owed_anew_beside_a_payment_in_flight_stays_owed_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let press = control(channel, controller, 127);
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, press);
            pedals.refuse_live(&control(channel, controller, 0));
            let mut block = pay_owed_live(&mut pedals);
            pedals.queue_live(&press);
            block.push(press);
            pedals.refuse_live(&control(channel, controller, 0));
            pedals.confirm_queued_live(&block);

            assert_eq!(
                deliver_owed_live(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}"
            );
            assert!(!pedals.owes_live_releases(), "{label}");
        });
    }

    /// A press of the pedal the instrument receives settles the lift owed for
    /// it: the pedal is down again under the player's foot.
    #[test]
    fn a_delivered_press_settles_the_lift_owed_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let press = control(channel, controller, 127);
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, press);
            pedals.refuse_live(&control(channel, controller, 0));
            deliver_live(&mut pedals, press);

            assert!(!pedals.owes_live_lifts(), "{label}");
        });
    }

    /// A queued lift of one pedal never touches the half-press mark of
    /// another: a sustain half-press that is held still arrives.
    #[test]
    fn another_pedals_lift_leaves_the_held_sustain_press_unshed() {
        for lifted in [CC_SOSTENUTO, CC_SOFT] {
            for channel in CHANNELS_UNDER_TEST {
                for refused in [false, true] {
                    let half_press = control(channel, CC_SUSTAIN, 30);
                    let lift = control(channel, lifted, 0);
                    let stored = control(channel, CC_SUSTAIN, 100);
                    let mut pedals = StoredPedals::default();
                    pedals.queue_live(&half_press);
                    if refused {
                        pedals.refuse_live(&lift);
                    } else {
                        pedals.queue_live(&lift);
                    }
                    pedals.track(&stored);
                    pedals.confirm_queued_live(&[half_press, lift, stored]);
                    pedals.owe_lifts();

                    assert!(
                        lifts(&mut pedals).is_empty(),
                        "CC{lifted} lift on channel {channel}, refused {refused}: \
                         the held half-press arrived"
                    );
                }
            }
        }
    }

    /// A held sustain half-press queued on a channel protects no other pedal's
    /// queued press there: the stored presses behind it shed it all the same.
    #[test]
    fn a_held_sustain_press_does_not_protect_another_pedals_queued_press_from_shedding() {
        for controller in [CC_SOSTENUTO, CC_SOFT] {
            for channel in CHANNELS_UNDER_TEST {
                let half_press = control(channel, CC_SUSTAIN, 30);
                let live = control(channel, controller, 127);
                let stored = control(channel, controller, 100);
                let mut pedals = StoredPedals::default();
                pedals.queue_live(&half_press);
                pedals.queue_live(&live);
                pedals.track(&stored);
                pedals.track(&stored);
                pedals.confirm_queued_live(&[half_press, stored, stored]);
                pedals.owe_lifts();

                assert_eq!(
                    lifts(&mut pedals),
                    vec![lift_on(channel, controller)],
                    "CC{controller} on channel {channel}: the player's press was shed"
                );
            }
        }
    }

    /// A player's lift still queued ends the claim of its own pedal for an
    /// edge decided beside it, so the stored press queued after it is lifted.
    #[test]
    fn a_queued_lift_ends_the_claim_of_its_own_pedal_at_an_edge() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(channel, controller, 127));
            pedals.queue_live(&control(channel, controller, 0));
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}: the claim ended in the queue"
            );
        });
    }

    /// A lift the instrument received lets its own pedal go, so a later
    /// refused lift of that pedal owes nothing.
    #[test]
    fn a_received_lift_lets_its_own_pedal_go_for_each_pedal_and_channel() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(channel, controller, 127));
            deliver_live(&mut pedals, control(channel, controller, 0));
            pedals.refuse_live(&control(channel, controller, 0));

            assert!(!pedals.owes_live_lifts(), "{label}: the pedal was up");
        });
    }

    /// A spared edge lift settles the stored press under the player's press
    /// that arrives, for each pedal and channel: it is owed nothing later.
    #[test]
    fn a_spared_edge_settles_the_stored_press_of_its_own_pedal_once_the_press_arrives() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let press = control(channel, controller, 127);
            let mut pedals = StoredPedals::default();
            pedals.track(&press);
            pedals.queue_live(&press);
            pedals.owe_lifts();
            pay_edges(&mut pedals, &mut queue_of(&[press]));
            pedals.confirm_queued_live(&[press]);
            pedals.owe_lifts();

            assert!(!pedals.owes_lifts(), "{label}: the stored press is settled");
        });
    }

    /// A player's lift a discard took ends the claim of its own pedal, so the
    /// stored press after it is lifted at the next edge, for each pedal and
    /// channel.
    #[test]
    fn a_discarded_live_lift_ends_the_claim_of_its_own_pedal_for_each_pedal_and_channel() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            let stored_press = control(channel, controller, 100);
            deliver_live(&mut pedals, control(channel, controller, 127));
            pedals.queue_live(&control(channel, controller, 0));
            pedals.forget_queued_live();
            pedals.track(&stored_press);
            pedals.confirm_queued_live(&[stored_press]);
            pedals.owe_lifts();

            assert_eq!(
                lifts(&mut pedals),
                vec![lift_on(channel, controller)],
                "{label}: the claim ended with the discarded lift"
            );
        });
    }

    /// A pedal a later stored event lifted before payment is owed nothing, and
    /// its debt is struck off, for each pedal and channel.
    #[test]
    fn a_pedal_lifted_before_payment_is_struck_off_for_each_pedal_and_channel() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();
            pedals.track(&control(channel, controller, 0));

            assert!(
                pay_edges(&mut pedals, &mut MidiEventBuffer::new()).is_empty(),
                "{label}: nothing is paid"
            );
            assert!(!pedals.owes_lifts(), "{label}: the debt is struck off");
        });
    }

    /// A lift queued ahead of the edge answers the debt of its own pedal once
    /// it arrives: nothing is paid and nothing stays owed, for each pedal and
    /// channel.
    #[test]
    fn a_lift_queued_ahead_of_the_edge_settles_its_own_pedals_debt_when_it_arrives() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            let lift = control(channel, controller, 0);
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();
            pedals.queue_live(&lift);

            assert!(
                pay_edges(&mut pedals, &mut queue_of(&[lift])).is_empty(),
                "{label}: the queued lift answers the edge"
            );
            pedals.confirm_queued_live(&[lift]);

            assert!(!pedals.owes_lifts(), "{label}: the lift arrived");
        });
    }

    /// A standing claim settles the edge debt of its own pedal at once, even
    /// while another pedal's press waits in the queue: only a press of the
    /// pedal itself makes the edge wait for the queue.
    #[test]
    fn a_standing_claim_settles_its_debt_at_once_beside_another_pedals_queued_press() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let other = if controller == CC_SUSTAIN {
                CC_SOSTENUTO
            } else {
                CC_SUSTAIN
            };
            let other_press = control(channel, other, 127);
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, control(channel, controller, 127));
            pedals.track(&control(channel, controller, 100));
            pedals.owe_lifts();
            pedals.queue_live(&other_press);

            assert!(
                pay_edges(&mut pedals, &mut queue_of(&[other_press])).is_empty(),
                "{label}: the player's foot spares the lift"
            );

            assert!(
                !pedals.owes_lifts(),
                "{label}: the standing claim settled the debt without the queue"
            );
            pedals.owe_lifts();
            assert!(
                !pedals.owes_lifts(),
                "{label}: the settled stored press is owed nothing at the next edge"
            );
        });
    }

    /// A second edge in the same queue spares the player's press again, and
    /// the stored press between the two edges is then covered by it, for each
    /// pedal and channel.
    #[test]
    fn a_second_spared_edge_covers_the_stored_press_between_the_two_for_each_pedal() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let mut pedals = StoredPedals::default();
            let press = control(channel, controller, 127);
            pedals.track(&press);
            pedals.queue_live(&press);
            pedals.owe_lifts();
            assert!(
                pay_edges(&mut pedals, &mut queue_of(&[press])).is_empty(),
                "{label}: the first edge is spared"
            );
            pedals.track(&press);
            pedals.owe_lifts();
            assert!(
                pay_edges(&mut pedals, &mut queue_of(&[press, press])).is_empty(),
                "{label}: the second edge is spared"
            );
            pedals.confirm_queued_live(&[press, press]);
            pedals.owe_lifts();

            assert!(
                !pedals.owes_lifts(),
                "{label}: the stored press between the edges is covered"
            );
        });
    }

    /// An owed live lift paid ahead of the edge in the same queue answers the
    /// stored press of its own pedal: the edge pays no second lift, and
    /// nothing stays owed once the payment arrives, for each pedal and channel.
    #[test]
    fn an_owed_live_lift_paid_ahead_of_the_edge_answers_its_own_pedals_stored_press() {
        for_each_pedal_and_channel(|controller, channel, label| {
            let press = control(channel, controller, 127);
            let mut pedals = StoredPedals::default();
            deliver_live(&mut pedals, press);
            pedals.track(&press);
            pedals.refuse_live(&control(channel, controller, 0));
            pedals.owe_lifts();
            let paid = pay_owed_live(&mut pedals);
            let mut queue = queue_of(&paid);

            assert!(
                pay_edges(&mut pedals, &mut queue).is_empty(),
                "{label}: the payment ahead answers the edge"
            );
            pedals.confirm_queued_live(&paid);

            assert!(!pedals.owes_lifts(), "{label}: the payment arrived");
        });
    }

    #[test]
    fn clearing_superseded_queued_lift_keeps_live_claim_on_empty_confirm() {
        let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
        let queued_lift = control(9, CC_SUSTAIN, 0);
        pedals.queue_live(&queued_lift);
        let live_press = control(0, CC_SUSTAIN, 127);

        assert!(pedals.apply_live_control(&live_press));
        pedals.clear_superseded_queued_state(&live_press, &[]);
        pedals.confirm_queued_live(&[]);

        assert_ne!(
            pedals.live[0] & 1,
            0,
            "stripped queued lift must not clear live[0] on confirm_queued_live(&[])"
        );
    }

    #[test]
    fn clearing_superseded_queued_held_press_does_not_resurrect_phantom_live_claim() {
        let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
        let queued_held_press = control(9, CC_SUSTAIN, 32);
        pedals.queue_live(&queued_held_press);
        let live_lift = control(0, CC_SUSTAIN, 0);

        assert!(pedals.apply_live_control(&live_lift));
        pedals.clear_superseded_queued_state(&live_lift, &[]);
        pedals.confirm_queued_live(&[]);

        assert_eq!(
            pedals.live[0] & 1,
            0,
            "stripped queued held press must not resurrect a phantom live[0] on confirm_queued_live(&[])"
        );
    }

    #[test]
    fn clearing_superseded_single_pedal_preserves_queued_cc121_flags() {
        let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
        let queued_reset = control(9, CC_RESET_ALL_CONTROLLERS, 0);
        pedals.queue_live(&queued_reset);
        let live_press = control(0, CC_SUSTAIN, 127);

        assert!(pedals.apply_live_control(&live_press));
        pedals.clear_superseded_queued_state(&live_press, &[queued_reset]);

        assert_ne!(
            pedals.queued_live_lift[0] & 1,
            0,
            "a remaining CC121 in pending_midi must keep its queued lift flags"
        );
    }

    #[test]
    fn channel_agnostic_release_pedal_releases_live_pedal_from_another_channel() {
        let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
        assert!(pedals.apply_live_control(&control(0, CC_SUSTAIN, 127)));

        let released = pedals
            .release_pedal(9, 0)
            .expect("release_pedal(9, 0) must release live pedal folded onto bit 0");
        assert_eq!(released.channel, 9);
        assert_eq!(
            released.message,
            MidiChannelMessage::ControlChange {
                controller: CC_SUSTAIN,
                value: 0,
            }
        );
    }

    #[test]
    fn channel_agnostic_cc121_clears_queued_bend_bits_on_other_channels() {
        let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
        let queued_reset = control(9, CC_RESET_ALL_CONTROLLERS, 0);
        pedals.queue_live(&queued_reset);
        let live_reset = control(0, CC_RESET_ALL_CONTROLLERS, 0);

        assert!(pedals.apply_live_control(&live_reset));
        pedals.clear_superseded_queued_state(&live_reset, &[]);
        pedals.confirm_queued_live(&[]);

        assert!(
            !pedals.owes_live_bends(),
            "stripped ch9 CC121 must not leave a queued/owed bend bit on ch9"
        );
    }
}
