//! MIDI release debts: sounding bits, owed note-offs and their settlement.

use crate::midi::channel_message_shedding::queue_sparing_pedal_presses;
use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::scheduler::effects::effect::release_note;
use crate::scheduler::effects::effect::scheduled_note_offs_from;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::effects::effect::ReleaseScope;

impl ActiveEffect {
    /// Queue a note-off for every note this device has sounded and not
    /// released — the store's own always, the player's live keys when `scope`
    /// is [`ReleaseScope::All`] — at `frame_offset` inside whatever renders
    /// next.
    ///
    /// Returns whether anything was queued, so the caller marks the slot as
    /// holding block-local MIDI exactly as every other enqueue does.
    ///
    /// The store's own note-offs stay where the producer wrote them. This is
    /// for the frames that are never going to be rendered — a stop, a locate,
    /// or a loop wrap past a scheduled note-off — after which the instrument
    /// would hold that key until something else happened to release it. A live
    /// note has no written note-off at all, so this is the only thing besides
    /// the player's own release that ever lifts one.
    ///
    /// Nothing is released while the device receives no block, and the bits
    /// stay exactly as they were: a release is only ever spent on a device
    /// that will be handed the buffer it is pushed into. A bypassed or
    /// detached device has `pending_midi` discarded unread, so draining here
    /// would spend a live key's only release on nobody and leave the key down
    /// for good. The release stays owed, and the trigger records it on the
    /// device's `owed_releases` set for
    /// [`AudioScheduler::pay_owed_releases`] to pay at the head of the first
    /// block the device is handed again.
    ///
    /// A note-off the full buffer refuses leaves its note held, so the next
    /// trigger owes it again. Counting the overflow and forgetting the note
    /// would turn one dropped event into a key held for the rest of the
    /// session, which is the one outcome worse than releasing it late.
    #[inline]
    pub(in crate::scheduler) fn release_sounding_notes(
        &mut self,
        frame_offset: u32,
        scope: ReleaseScope,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        if self.receives_no_block() {
            return false;
        }
        let Self {
            sounding,
            live_sounding,
            pending_midi,
            spared_midi_prefix,
            ..
        } = self;
        let mut released = false;
        let mut queue_release = |channel: i16, note: u8| {
            if !queue_sparing_pedal_presses(
                pending_midi,
                release_note(channel, note, frame_offset),
                *spared_midi_prefix,
                diagnostics,
            ) {
                return false;
            }
            released = true;
            true
        };
        sounding.drain(&mut queue_release);
        if scope == ReleaseScope::All {
            live_sounding.drain(&mut queue_release);
        }
        released
    }

    /// Record that this device owes the releases its sounding bits name, at
    /// the head of the first block it is actually handed.
    ///
    /// Every trigger that strands a sounding note's note-off while owing a
    /// release at the head of whatever renders next — a stop, a locate, the
    /// device's own un-bypass, a placement back onto a chain — lands here
    /// rather than in [`Self::release_sounding_notes`], because a payment made
    /// the moment the trigger runs can still be taken away: the drain that
    /// carries the trigger can carry a bypass or a detachment after it, and
    /// the arms that skip such a device discard `pending_midi` unread. The
    /// bits are the debt's only ledger, so draining them at the trigger would
    /// lose the note-offs for good. What is recorded instead is a snapshot of
    /// both sets, merged into any record already standing, and the bits stay
    /// exactly as they are until [`Self::pay_owed_releases`] spends it.
    #[inline]
    pub(in crate::scheduler) fn owe_releases(&mut self) {
        let mut owed = self.owed_releases.take().unwrap_or_default();
        let Self {
            sounding,
            live_sounding,
            ..
        } = self;
        // `drain` drops only the bits the closure accepts, so refusing each
        // one copies the set without clearing it.
        sounding.drain(|channel, note| {
            owed.hold(channel, note);
            false
        });
        live_sounding.drain(|channel, note| {
            owed.hold(channel, note);
            false
        });
        self.owed_releases = Some(owed);
    }

    /// Drop every key this device holds, and any release standing for it,
    /// queueing nothing.
    ///
    /// The counterpart of [`Self::owe_releases`] for a body the trigger
    /// silenced outright ([`PluginCore::silence_pedal_held_voices`]). A killed
    /// instrument holds no voice a note-off could release, and on a Grand
    /// Boule a note-off into that silence is worse than redundant: with the
    /// damper up and no capture standing, the instrument's `note_off` finds no
    /// voice to release and fires its damper-lift noise instead, so paying the
    /// record would print one felt thud per key under a stopped transport.
    ///
    /// Both sets, because the kill silenced the voices of both, and any record
    /// an earlier trigger left standing, whose keys this kill has silenced
    /// too. `drain` accepting every entry clears the bits in place — no
    /// allocation, no lock, and a walk of the same fixed sets
    /// [`Self::owe_releases`] walks.
    #[inline]
    pub(in crate::scheduler) fn forget_sounding(&mut self) {
        self.sounding.drain(|_, _| true);
        self.live_sounding.drain(|_, _| true);
        self.owed_releases = None;
        self.owed_by_transport_edge = false;
    }

    /// Pay the releases the owed record names, into `pending_midi` at the
    /// head of this block.
    ///
    /// Runs once per callback, at the end of the command drain, for a device
    /// the drain has left receiving a block: that block is the first one the
    /// device is handed since the trigger, so the note-offs land ahead of
    /// anything the block itself enqueues. A key the clear settlement has
    /// already answered this drain is skipped, so a key is released once
    /// however many triggers named it, exactly as the immediate path's
    /// `is_held` gate answers.
    ///
    /// A note-off the full buffer refuses stays owed: the bit stays held and
    /// the record keeps the key, so the next block pays it. This is the same
    /// law [`Self::release_sounding_notes`] states for the immediate path —
    /// counting the overflow and forgetting the note would turn one dropped
    /// event into a key held for the rest of the session — retried at the
    /// next block rather than the next trigger, because between blocks
    /// nothing new owes the release.
    ///
    /// Returns whether anything was queued, so the caller marks the slot as
    /// holding block-local MIDI exactly as every other enqueue does.
    #[inline]
    pub(in crate::scheduler) fn pay_owed_releases(
        &mut self,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) -> bool {
        let Some(mut owed) = self.owed_releases.take() else {
            return false;
        };
        let Self {
            sounding,
            live_sounding,
            pending_midi,
            spared_midi_prefix,
            ..
        } = self;
        let mut delivered = false;
        let mut refused = false;
        let mut pay = |channel: i16, note: u8| {
            if !sounding.is_held(channel, note) && !live_sounding.is_held(channel, note) {
                // Answered already this drain — the clear settlement releases
                // its candidates before this runs, and a key it lifted is not
                // released a second time.
                return true;
            }
            if !queue_sparing_pedal_presses(
                pending_midi,
                release_note(channel, note, 0),
                *spared_midi_prefix,
                diagnostics,
            ) {
                refused = true;
                return false;
            }
            sounding.release(channel, note);
            live_sounding.release(channel, note);
            delivered = true;
            true
        };
        owed.drain(&mut pay);
        if refused {
            self.owed_releases = Some(owed);
        } else {
            // The whole record is spent, so the edge it was owed for is
            // answered. A refused note-off keeps the mark: the keys still in
            // the record are owed for that same stop or locate, and the next
            // block has to make the same pedal read.
            self.owed_by_transport_edge = false;
        }
        delivered
    }

    /// Clear a window of this device's store, recording every sounding note
    /// whose scheduled note-off the window takes away.
    ///
    /// Returns whether any candidate was recorded, so the caller can flag the
    /// slot for the drain's settlement.
    ///
    /// Nothing is released here. A producer rewrites a bar by clearing it and
    /// scheduling its replacement in the same drain, so a note-off the window
    /// takes out is as likely to be moving as to be going away, and releasing
    /// at the clear cuts short a note the rewrite only meant to lengthen. What
    /// the store holds once the whole drain has applied is what decides it —
    /// see [`Self::settle_stripped_note_offs`]. A note-on the window removes
    /// owes nothing either way; either it never sounded, or it did and its own
    /// note-off is still where the producer wrote it.
    #[inline]
    pub(in crate::scheduler) fn clear_midi_notes(
        &mut self,
        from_frame: u64,
        to_frame: u64,
    ) -> bool {
        let Self {
            midi_notes,
            sounding,
            stripped,
            ..
        } = self;
        let Some(store) = midi_notes.as_mut() else {
            return false;
        };

        let mut recorded = false;
        store.clear_window(from_frame, to_frame, |entry| {
            let event = &entry.event;
            if !event.is_note() || event.is_note_on || !sounding.is_held(event.channel, event.note)
            {
                return;
            }
            stripped.hold(event.channel, event.note);
            recorded = true;
        });
        recorded
    }

    /// Answer the candidates a clear recorded, against the store the whole
    /// drain left behind.
    ///
    /// A candidate the store still holds a note-off for ahead of the playhead,
    /// before any note-on of the same key, is released by that note-off on the
    /// frame the rewrite put it on, so nothing is owed here and the candidate
    /// is simply dropped. A note-off past a later note-on belongs to that
    /// later note and covers nothing. A candidate with no such note-off is
    /// owed a release: the frames that carried it are out of the arrangement,
    /// and the instrument would hold the key — the same position a stop, a
    /// locate and a loop wrap leave a sounding note in, and it gets the same
    /// answer, a note-off at the head of whatever renders next.
    ///
    /// A release the full buffer refuses leaves the note both sounding and a
    /// candidate, so it is owed again rather than lost.
    ///
    /// Nothing is decided while the device [`Self::receives_no_block`]: the
    /// release a settlement queues would sit in `pending_midi` unread and the
    /// sounding bit recording the debt would already be spent. The candidates
    /// stay put — both sets, bit and candidate — and the caller keeps the slot
    /// flagged, so the answer is taken against the store of the first drain
    /// whose block reaches the device. A note-on owed nothing is dropped at
    /// that point instead: a candidate a later rewrite covered is answered by
    /// the note-off that covers it, which is the same answer a fresh clear
    /// against that store would take.
    ///
    /// Returns whether anything was queued, so the caller marks the slot as
    /// holding block-local MIDI exactly as every other enqueue does.
    #[inline]
    pub(in crate::scheduler) fn settle_stripped_note_offs(
        &mut self,
        playhead_frames: u64,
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
            stripped,
            ..
        } = self;
        let Some(store) = midi_notes.as_ref() else {
            return false;
        };

        let rewritten = scheduled_note_offs_from(store, playhead_frames);
        let mut released = false;
        stripped.drain(|channel, note| {
            if rewritten.is_held(channel, note) || !sounding.is_held(channel, note) {
                return true;
            }
            if !queue_sparing_pedal_presses(
                pending_midi,
                release_note(channel, note, 0),
                *spared_midi_prefix,
                diagnostics,
            ) {
                return false;
            }
            sounding.release(channel, note);
            released = true;
            true
        });
        released
    }
}
