use super::*;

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

impl StoredPedals {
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
}
