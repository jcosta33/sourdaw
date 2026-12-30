//! The pedals a device's note store has pressed, and the lifts a stop owes.
//!
//! A stored pedal is arrangement material, not the player's foot: the store
//! pressed it at a frame of the timeline, and a stop or a locate leaves behind
//! the frame its lift was written for exactly as it leaves a note-off behind.
//! Left down, it holds every note the stop released ringing under a stopped
//! transport. So a transport edge lifts the pedals stored playback pressed —
//! the law the Web Audio carrier keeps — and nothing else: a pedal a player
//! holds live arrives as a controller state write
//! ([`crate::scheduler::GraphCommand::SendMidiControl`]) or a live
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

mod delivery;
mod live_controls;
mod live_input;
mod payments;
mod release;

pub(crate) use release::centred_bend;
pub use release::{LiveHolds, WheelRelease};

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
    /// the Web Audio carrier. A stored Reset All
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
mod test_support;

#[cfg(test)]
mod edge_lift_tests;

#[cfg(test)]
mod stored_lane_tests;

#[cfg(test)]
mod live_claim_tests;

#[cfg(test)]
mod live_claim_endings_tests;

#[cfg(test)]
mod owed_live_tests;

#[cfg(test)]
mod instrument_receipt_tests;

#[cfg(test)]
mod live_control_tests;
