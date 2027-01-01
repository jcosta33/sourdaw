use super::*;

impl StoredPedals {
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
    pub(super) fn claims_at(&self, pedal: usize, channel: usize, queue: &[MidiNoteEvent]) -> bool {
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
}
