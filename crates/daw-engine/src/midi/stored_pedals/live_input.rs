use super::*;

impl StoredPedals {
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
}
