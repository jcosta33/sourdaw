use super::*;

impl StoredPedals {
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
}
