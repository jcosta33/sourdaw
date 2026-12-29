//! MIDI delivery into a device: live holds, scheduled enqueues and chases.

use crate::midi::channel_message_shedding::queue_keeping_held_events;
use crate::midi::channel_message_shedding::queue_sparing_pedal_presses;
use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::midi::stored_pedals::centred_bend;
use crate::midi::stored_pedals::LiveHolds;
use crate::midi::stored_pedals::WheelRelease;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::effects::effect::stamp_base_for;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::midi_rules::is_control_change;
use crate::scheduler::midi_rules::is_registered_parameter_message;
use crate::scheduler::midi_rules::live_message_supersedes_chase;
use crate::scheduler::midi_rules::CC_RESET_ALL_CONTROLLERS;
use crate::scheduler::midi_rules::RPN_NULL_SELECT_VALUE;
use crate::scheduler::midi_rules::RPN_SELECT_CONTROLLERS;

impl ActiveEffect {
    /// Queue the pedal lifts and bends refused live messages left owed
    /// ([`StoredPedals::refuse_live`]), at the head of the block, once this
    /// device is handed one again. Each stays owed until the instrument
    /// receives it, so one the buffer refuses or sheds, or a bypass discards,
    /// is queued again at the next payment. Answers whether any was queued.
    #[inline]
    pub(in crate::scheduler) fn pay_owed_live_releases(
        &mut self,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        let owes = self.stored_pedals.owes_live_releases() || self.live_controllers.owes_unpaid();
        if !owes || self.receives_no_block() {
            return false;
        }
        let ActiveEffect {
            stored_pedals,
            live_controllers,
            pending_midi,
            ..
        } = self;
        let mut push = |release| queue_keeping_held_events(pending_midi, release, diagnostics);
        let pedals_queued = stored_pedals.pay_owed_live_releases(&mut push);
        let controllers_queued = live_controllers.pay_owed(&mut push);
        pedals_queued || controllers_queued
    }

    /// Queue one live message the player sent, or a release sends in their
    /// name, answering whether the device took it. What reached the queue is
    /// noted as the player's delivery pending, and what the device refused is
    /// owed ([`StoredPedals::queue_live`], [`StoredPedals::refuse_live`]); a
    /// debt already owed is paid ahead of it. Answers whether anything reached
    /// the queue, the payment included.
    #[inline]
    pub(in crate::scheduler) fn send_live_message(
        &mut self,
        event: MidiNoteEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        // The player's word is newer than a chase this drain banked earlier,
        // whether the device took it or owes it.
        self.supersede_banked_chases(&event, diagnostics);
        self.send_live_message_keeping_chases(event, diagnostics)
    }

    /// [`Self::send_live_message`] without outdating the banked chases. A
    /// release speaks for the player but states no new position, so the chase
    /// it follows in the drain still restores the stored state behind it.
    #[inline]
    pub(in crate::scheduler) fn send_live_message_keeping_chases(
        &mut self,
        event: MidiNoteEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        let paid = self.pay_owed_live_releases(diagnostics);
        if self.enqueue_midi(event, diagnostics) {
            self.stored_pedals.queue_live(&event);
            self.live_controllers.queue_live(&event);
            return true;
        }
        self.stored_pedals.refuse_live(&event);
        self.live_controllers.refuse_live(&event);
        paid
    }

    /// Bank one chased channel message for the end of the drain. A note is no
    /// chase state; a full bank refuses it, counted as an event-buffer overflow.
    /// Whether the device receives a block is decided when the bank flushes
    /// ([`Self::enqueue_chase`]), because a later command in the same drain can
    /// bypass, un-bypass or re-place the device.
    #[inline]
    pub(in crate::scheduler) fn bank_chase(
        &mut self,
        event: MidiNoteEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        if event.is_note() {
            return;
        }
        if !self.deferred_chases.try_push(event) {
            diagnostics.record_scheduler_event_buffer_overflow(1);
        }
    }

    /// A live channel message queued now is newer than a chase banked earlier
    /// in the drain on its channel, so every chase it outdates
    /// ([`live_message_supersedes_chase`]) is dropped rather than delivered
    /// behind it and overriding the player. A Reset All Controllers leaves the
    /// channel's banked registered-parameter messages to restore their data
    /// (RP-015 nulls the selection and keeps the parameter data) and appends
    /// the null RPN selection after them, through this device's fixed-size
    /// bank, when a registered message was kept. A chase banked after it, by an
    /// edge later in the drain, is the newer word and is kept.
    pub(in crate::scheduler) fn supersede_banked_chases(
        &mut self,
        live: &MidiNoteEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        if live.is_note() {
            return;
        }
        let reset_all_controllers = is_control_change(live.message, CC_RESET_ALL_CONTROLLERS);
        let mut kept_registered_parameter = false;
        self.deferred_chases.retain_mut(|banked| {
            let on_live_channel = banked.channel == live.channel;
            let superseded =
                on_live_channel && live_message_supersedes_chase(live.message, banked.message);
            if !superseded
                && reset_all_controllers
                && on_live_channel
                && is_registered_parameter_message(banked.message)
            {
                kept_registered_parameter = true;
            }
            !superseded
        });
        if !kept_registered_parameter {
            return;
        }
        for controller in RPN_SELECT_CONTROLLERS {
            let null_selection = MidiNoteEvent::channel_message(
                live.channel,
                MidiChannelMessage::ControlChange {
                    controller,
                    value: RPN_NULL_SELECT_VALUE,
                },
            );
            if !self.deferred_chases.try_push(null_selection) {
                diagnostics.record_scheduler_event_buffer_overflow(1);
            }
        }
    }

    /// Queue one banked chase behind the drain's debts and track what reached
    /// the buffer, as a stored render push does: sparing the live pedal
    /// presses queued ahead of it, a pedal it presses owed a lift by the next
    /// edge, a bend ending the player's wheel claim. A lift under the
    /// player's foot is settled without reaching the instrument. Answers
    /// whether anything was queued; a refusal is counted, not retried.
    #[inline]
    pub(in crate::scheduler) fn enqueue_chase(
        &mut self,
        event: MidiNoteEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        if event.is_note() || self.receives_no_block() {
            return false;
        }
        if self
            .stored_pedals
            .lift_is_under_the_players_foot(&event, self.pending_midi.as_slice())
        {
            return false;
        }
        if !queue_sparing_pedal_presses(
            &mut self.pending_midi,
            event,
            self.spared_midi_prefix,
            diagnostics,
        ) {
            return false;
        }
        self.stored_pedals.track(&event);
        true
    }

    /// Let go the live holds of `holds` on the channels of `channels` (bit `n`
    /// for channel `n`), at their place in the command drain: each is sent as
    /// the player's own lift or centred bend
    /// ([`StoredPedals::release_pedal`], [`StoredPedals::release_wheel`]), so
    /// a live message sent after supersedes it. A release outdates no banked
    /// chase: it states no position, and the chase restores the stored state
    /// behind it. Answers whether anything was queued.
    pub(in crate::scheduler) fn release_live_holds(
        &mut self,
        channels: u16,
        holds: LiveHolds,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        let mut queued = false;
        for channel in 0..16i16 {
            if channels & (1u16 << channel) == 0 {
                continue;
            }
            for pedal in 0..3 {
                if !holds.pedal(pedal) {
                    continue;
                }
                if let Some(lift) = self.stored_pedals.release_pedal(channel, pedal) {
                    queued |= self.send_live_message_keeping_chases(lift, diagnostics);
                }
            }
            if !holds.wheel {
                continue;
            }
            if self.stored_pedals.release_wheel(channel) == WheelRelease::Recentre {
                queued |= self.send_live_message_keeping_chases(centred_bend(channel), diagnostics);
            }
        }
        queued
    }

    /// Where a span's first frame sits in the block this device is handed,
    /// which every event stamp for the span is measured from.
    #[inline]
    pub(in crate::scheduler) fn stamp_base(&self, span_offset: usize) -> u32 {
        stamp_base_for(self.placement, span_offset)
    }

    /// Queue one live note at the head of whatever this device renders next.
    ///
    /// The note is tracked in this device's live set, apart from the stored
    /// notes: a stop and a locate release both, and a loop wrap releases the
    /// stored ones alone. A live note carries no scheduled note-off, so those
    /// triggers are the only thing besides the player's own release that ever
    /// lifts the key.
    ///
    /// An event addressed to a device that [`Self::receives_no_block`] is
    /// dropped at the door: nothing is pushed and nothing is tracked. That is
    /// not an overflow, so it is not counted as one — it is the discard law a
    /// bypassed or detached device is held to everywhere else. Deciding both
    /// on the same gate is what keeps them paired: a bypass or placement
    /// change landing between a live note-on and its note-off can never leave
    /// a queued event with no bit behind it, or a bit held for an event that
    /// was never queued. What is queued is exactly what is tracked, and
    /// [`Self::release_sounding_notes`] states the same contract the other
    /// way: a release is only ever spent on a device that will be handed the
    /// buffer it is pushed into.
    ///
    /// Answers whether the event was queued, so a caller tracks only what
    /// reached the buffer.
    #[inline]
    pub(in crate::scheduler) fn enqueue_midi(
        &mut self,
        event: MidiNoteEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        if self.receives_no_block() {
            return false;
        }
        // A full block-local buffer sheds channel messages before any key or
        // pedal lift, and refuses the event only when nothing is sheddable.
        if !queue_keeping_held_events(&mut self.pending_midi, event, diagnostics) {
            return false;
        }
        if !event.is_note() {
            return true;
        }
        if event.is_note_on {
            self.live_sounding.hold(event.channel, event.note);
        } else {
            self.live_sounding.release(event.channel, event.note);
        }
        true
    }

    /// Queue every stored note the span `block_start..block_start + frames`
    /// renders, each stamped at the sample that carries its timeline frame.
    ///
    /// `span_offset` is where the span begins inside the callback's buffers.
    /// A chain device is handed that span on its own, so its stamps are
    /// measured from the span's first frame; a master insert drains once per
    /// callback over the whole buffer, so its stamps are measured from the
    /// callback's. Stamping a master insert from the span would put every
    /// delivery after a loop seam a seam's worth early.
    ///
    /// Returns whether the span reached any of them, so the caller can mark
    /// the slot as holding block-local MIDI exactly as the immediate path
    /// does. The store itself is only read: what a pass delivers stays
    /// scheduled, which is what makes a note inside a loop region sound on
    /// every pass over it.
    ///
    /// Nothing is queued or tracked while the device [`Self::receives_no_block`]:
    /// a stored note falling due against a bypassed or detached device is
    /// neither pushed into `pending_midi` nor held or released in `sounding`,
    /// the same discard law [`Self::enqueue_midi`] states for a live note and
    /// [`Self::release_sounding_notes`] states for a release. A note-on that
    /// falls due here is simply dropped rather than banked — this device will
    /// never be handed the buffer it would have landed in — so a bit already
    /// held for an earlier delivery stays held, and its note-off stays owed to
    /// the device's `owed_releases` record, which
    /// [`AudioScheduler::pay_owed_releases`] settles at the head of the first
    /// block the device runs again.
    #[inline]
    pub(in crate::scheduler) fn enqueue_due_midi_notes(
        &mut self,
        block_start: u64,
        frames: usize,
        span_offset: usize,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        if self.receives_no_block() {
            return false;
        }
        let Self {
            midi_notes,
            pending_midi,
            spared_midi_prefix,
            sounding,
            stored_pedals,
            placement,
            ..
        } = self;
        let Some(store) = midi_notes.as_ref() else {
            return false;
        };

        let stamp_base = stamp_base_for(*placement, span_offset);
        let span_end = block_start.saturating_add(frames as u64);
        let entries = store.entries();
        // The store is frame-ordered, so the span's own run is a slice of it:
        // where the frames reach `block_start`, up to where they leave the
        // span. Delivering in that order is what keeps the pending buffer
        // non-decreasing in time, which is what a plugin is owed.
        let first_due = entries.partition_point(|entry| entry.at_frame < block_start);
        let mut delivered = false;
        for entry in &entries[first_due..] {
            if entry.at_frame >= span_end {
                break;
            }
            delivered = true;
            let mut event = entry.event;
            event.frame_offset = stamp_base + (entry.at_frame - block_start) as u32;
            // A stored release passes the probability gate whatever its
            // producer wrote on it, exactly as the release a stop, a locate or
            // a clear supplies does. The gate decides whether a note sounds,
            // and it decides that on the note-on: a note-on the gate rolls
            // away still marked the note sounding here, so the release it
            // earns is a note-off an instrument that never heard the note-on
            // ignores — while a release rolled away leaves a key that did go
            // down held for good.
            if !event.is_note_on {
                event.probability_cutoff = crate::midi_fx::PROBABILITY_CUTOFF_RANGE;
            }
            if !queue_sparing_pedal_presses(pending_midi, event, *spared_midi_prefix, diagnostics) {
                continue;
            }
            // Only what reached the buffer is tracked: a note-on the overflow
            // dropped never sounds, so a release owed for it would be a
            // note-off the instrument never asked for. A channel message is no
            // key; a pedal it presses is what a stop owes a lift.
            if !event.is_note() {
                stored_pedals.track(&event);
                continue;
            }
            if event.is_note_on {
                sounding.hold(event.channel, event.note);
            } else {
                sounding.release(event.channel, event.note);
            }
        }
        delivered
    }
}
