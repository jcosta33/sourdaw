use super::*;

impl StoredPedals {
    /// Owe `value` as the channel's wheel position, replacing any bend the
    /// channel already owes. It is later than any bend still queued on the
    /// channel, so a discard of that queue does not owe the older one over it.
    /// A payment already queued carries an older position, so its arrival
    /// settles nothing: this one is paid behind it.
    pub(super) fn owe_bend(&mut self, channel: i16, value: u16) {
        let Some((index, bit)) = channel_slot(channel) else {
            return;
        };
        self.owed_bend[index] = value;
        self.owed_bends |= bit;
        self.queued_bends &= !bit;
        self.paying_bends &= !bit;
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
