//! Scheduler-level MIDI orchestration over the existing note, pedal and controller owners.

use crate::midi::channel_message_shedding::queue_sparing_pedal_presses;
use crate::midi::note_store::TimedMidiNote;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::effects::effect::ReleaseScope;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::LoopPass;

impl AudioScheduler {
    pub(in crate::scheduler) fn remove_empty_pending_midi_work(&mut self) {
        let mut index = 0;
        while index < self.pending_midi_work.slots.len() {
            let slot = self.pending_midi_work.slots[index];
            #[cfg(test)]
            {
                self.rt_work.pending_midi_work_visits += 1;
            }
            if self.effects[slot].pending_midi.is_empty() {
                self.pending_midi_work.remove(slot);
            } else {
                index += 1;
            }
        }
    }

    /// Copy a scheduled batch into the store of the device it names.
    ///
    /// Whole or nothing: a device with no store, and a batch past the store's
    /// free capacity, are both refused and counted. A note behind the playhead
    /// is stored and counted late rather than fired — firing it here would put
    /// a note-on at a position nobody wrote it at, and the frame it names is
    /// still ahead of a later locate or loop pass.
    pub(in crate::scheduler) fn schedule_midi_notes(
        &mut self,
        plugin_id: usize,
        notes: &[TimedMidiNote],
    ) {
        let stored = self
            .effect_index
            .lookup(plugin_id)
            .and_then(|slot| self.effects.get_mut(slot))
            .and_then(|effect| effect.midi_notes.as_mut())
            .is_some_and(|store| store.try_extend(notes));

        if !stored {
            self.midi_rt_diagnostics.record_midi_note_batch_refusal(1);
            return;
        }

        let playhead = self.playhead_frames;
        let late = notes.iter().filter(|note| note.at_frame < playhead).count();
        self.midi_rt_diagnostics.record_late_midi_notes(late as u64);
    }

    /// Take a window out of one device's store, recording every note it is
    /// sounding whose scheduled note-off stood inside that window.
    ///
    /// The release those notes may be owed is decided after the drain, by
    /// [`Self::settle_stripped_note_offs`], because the same drain may carry
    /// the batch that writes their note-offs back somewhere else. A device
    /// with no store has nothing to clear, which is every device but an
    /// instrument.
    pub(in crate::scheduler) fn clear_midi_notes(
        &mut self,
        plugin_id: usize,
        from_frame: u64,
        to_frame: u64,
    ) {
        let Some(slot) = self.effect_index.lookup(plugin_id) else {
            return;
        };
        if slot >= self.effects.len() {
            return;
        }
        if self.effects[slot].clear_midi_notes(from_frame, to_frame) {
            self.stripped_note_work.insert(slot);
        }
    }

    /// Answer every note-off candidate this drain's clears recorded.
    ///
    /// Runs once per flagged device, after the whole drain and before anything
    /// renders. A clear on its own cannot tell a deleted release from a moved
    /// one — a producer rewriting a bar clears it and schedules the
    /// replacement in a single drain — so the store as the drain left it is
    /// what decides, and the work set keeps the cost to the devices a clear
    /// actually touched.
    ///
    /// A device nothing hands a block to keeps its flag and its candidates
    /// both: a settlement queued for it would be discarded unread with the
    /// sounding bit already spent, so the answer waits for the first drain
    /// whose block reaches the device.
    pub(in crate::scheduler) fn settle_stripped_note_offs(&mut self) {
        let mut index = 0;
        while index < self.stripped_note_work.slots.len() {
            let slot = self.stripped_note_work.slots[index];
            if self.effects[slot].receives_no_block() {
                // Stays flagged; the settlement is taken at the first drain
                // whose block reaches the device.
                index += 1;
                continue;
            }
            self.stripped_note_work.remove(slot);
            if self.effects[slot]
                .settle_stripped_note_offs(self.playhead_frames, &mut self.midi_rt_diagnostics)
            {
                self.pending_midi_work.insert(slot);
            }
            // No index step: `remove` swapped an unvisited slot into this
            // position.
        }
    }

    /// Deliver every scheduled note the span reaches, stamped at its sample.
    ///
    /// Sited beside [`Self::apply_due_device_params`] and for the same reason:
    /// both are addressed in timeline frames, so both have to run against the
    /// span that actually renders those frames rather than against the
    /// callback's first one. A device with no store is skipped, which is every
    /// device but an instrument.
    ///
    /// Nothing is delivered while the transport is stopped. The playhead
    /// stands still then, so every callback renders the same span and a note
    /// under it would retrigger at the block rate — the same reason clips are
    /// held back on a stopped transport, and a scheduled note is arrangement
    /// material exactly as a clip is. The live path
    /// ([`GraphCommand::SendMidiNote`]) still sounds a stopped transport,
    /// because a note played on a keyboard is not addressed to the timeline at
    /// all.
    pub(in crate::scheduler) fn apply_due_midi_notes(
        &mut self,
        block_start: u64,
        frames: usize,
        span_offset: usize,
    ) {
        if frames == 0 || !self.transport.is_playing {
            return;
        }

        for slot in 0..self.effects.len() {
            if self.effects[slot].enqueue_due_midi_notes(
                block_start,
                frames,
                span_offset,
                &mut self.midi_rt_diagnostics,
            ) {
                self.pending_midi_work.insert(slot);
            }
        }
    }

    /// Release the notes `scope` names across the graph, on the seam of the
    /// loop wrap now closing.
    ///
    /// This is the loop wrap's payment, and the only one made at its trigger:
    /// the wrap runs mid-callback, on the audio thread, inside a block the
    /// device is being handed, so the note-offs it queues are delivered by
    /// that same block and nothing can interpose a bypass between the
    /// payment and the delivery. A device nothing hands a block to keeps what
    /// it holds and stays owed the release — the wrap's guard refuses it, and
    /// the next trigger to name the device records the debt on its
    /// `owed_releases` set for [`Self::pay_owed_releases`].
    ///
    /// The seam takes [`ReleaseScope::Stored`]: it strands a scheduled
    /// note-off and strands nothing a player is holding, and interrupting
    /// live input where a region starts again is what no DAW does. The
    /// transport triggers — a stop and a locate — owe releases too, but at
    /// the head of a block still in the drain's future, so they record
    /// instead of paying here; see [`Self::owe_all_releases`].
    ///
    /// `seam_offset` is where the seam sits inside the callback's buffers,
    /// which is what a master insert's stamps are measured from; a chain
    /// device is handed the span itself, so its release sits at the span's
    /// own head.
    ///
    /// No trigger lifts the player's pedal. A stop takes the player's hands off the keys;
    /// it does not take their foot off the pedal, and no DAW moves a pedal a
    /// musician is standing on. Nothing in the engine may re-press one either:
    /// an upward damper crossing fires the Grand Boule's pedal-down thump, so a
    /// stop that lifted the damper would have the next press sound a noise the
    /// player never made. The foot is the renderer's to remember and to replay
    /// onto a body the engine builds again (`liveMidiControlLatch.ts`).
    ///
    /// The seam therefore neither lifts a pedal nor kills the voices one is
    /// holding: a pedalled voice rings on exactly as the foot asks. Silencing
    /// one is [`ReleaseScope::All`]'s answer and belongs to the triggers that
    /// own it — see [`Self::owe_all_releases`], whose kill lands with the
    /// payment it replaces ([`Self::pay_owed_releases`]).
    pub(in crate::scheduler) fn release_sounding_notes(
        &mut self,
        seam_offset: usize,
        scope: ReleaseScope,
    ) {
        for slot in 0..self.effects.len() {
            let frame_offset = match self.effects[slot].placement {
                EffectPlacement::MasterChain => seam_offset as u32,
                _ => 0,
            };
            if self.effects[slot].release_sounding_notes(
                frame_offset,
                scope,
                &mut self.midi_rt_diagnostics,
            ) {
                self.pending_midi_work.insert(slot);
            }
        }
    }

    /// A transport that starts rolling begins an entry pass: no seam has
    /// closed in a play that has not rendered yet. A play restated while
    /// already rolling is not a start and keeps its pass.
    pub(in crate::scheduler) fn begin_entry_pass_on_start(&mut self, is_playing: bool) {
        if is_playing && !self.transport.is_playing {
            self.loop_pass = LoopPass::Entry;
            self.timeline.advance_window_playback_epoch();
        }
    }

    pub(in crate::scheduler) fn stop_playback(&mut self) {
        if self.transport.is_playing {
            self.timeline.advance_window_playback_epoch();
            // A stopped playhead never reaches a ramp's target or a
            // scheduled release. Hold the automation and settle the ordinary
            // notes after the drain, when placement and bypass are final.
            self.timeline.hold_automation(self.playhead_frames);
            self.owe_all_releases();
        }
        // Whatever plays next starts a pass of its own: no wrap precedes it.
        self.loop_pass = LoopPass::Entry;

        // A graph transport park can retire its frontend handle without
        // retiring the DSP, even if playback was already stopped. Settle
        // the admitted preview strikes in command order at this boundary.
        for effect in &mut self.effects {
            effect
                .instance
                .release_held_previews(&mut self.midi_rt_diagnostics);
        }
    }

    /// Record, on every device, the releases its sounding bits owe at the
    /// head of the first block it is handed after a stop or a locate.
    ///
    /// A stop and a locate leave the frame a stored note's note-off was
    /// written for behind: nothing is going to render it, so the instrument
    /// would hold that key. They leave the player's own frames behind too,
    /// so a live key goes with it. Every trigger runs on the audio thread and
    /// ahead of the next delivery, so the release reaches the instrument
    /// before anything the new position schedules — but the payment itself
    /// does not happen here. A command later in the same drain can still
    /// bypass or detach a device, and the arms that skip such a device
    /// discard `pending_midi` unread; releases paid into it now, with the
    /// sounding bits already spent, would be lost with nothing left to re-owe
    /// them. [`Self::pay_owed_releases`] pays the record at the end of the
    /// drain, for exactly the devices the drain has left receiving a block.
    ///
    /// The silencing a pedalled body needs is not decided here either, and
    /// the pedal is the reason. A voice a pedal is holding takes no note-off
    /// at all — the instrument routes one to `release_key` while the damper is
    /// down — so a pedalled body has to be silenced outright rather than
    /// released ([`PluginCore::silence_pedal_held_voices`]). But a controller
    /// is a state write that lands on a body receiving no block, so the foot
    /// can move between this trigger and the payment: bypass a sounding body,
    /// stop, press the damper, un-bypass, and a kill this trigger declined
    /// would pay note-offs straight into a damper at full travel. **The pedal
    /// is therefore read where the release is paid**, not here — this marks
    /// the edge on the slot (`owed_by_transport_edge`) and owes the release,
    /// and [`Self::pay_owed_releases`] asks the instance about its pedals at
    /// the moment it would spend the record.
    ///
    /// A kill leaves nothing to release, so the two answers stay exclusive
    /// wherever the choice is made ([`ActiveEffect::forget_sounding`]):
    /// note-offs paid into a killed Grand Boule would find no voice to release
    /// and fire the instrument's damper-lift noise instead — one felt thud per
    /// key, into the silence the stop just made. Only a body the kill passes
    /// over takes the soft release its note-offs give it.
    ///
    /// No trigger lifts the player's pedal, here or anywhere: a stop takes the
    /// player's hands off the keys, not their foot off the pedal, and an
    /// upward damper crossing would fire the Grand Boule's pedal-down thump on
    /// the next press. The foot is the renderer's to remember and to replay
    /// onto a body the engine builds again (`liveMidiControlLatch.ts`).
    ///
    /// That foot is the player's. A pedal the note store pressed is
    /// arrangement material, and the edge owes it a lift exactly as it owes a
    /// stored note its note-off ([`StoredPedals`]); it is paid after the
    /// note-offs by [`Self::pay_owed_pedal_lifts`].
    pub(in crate::scheduler) fn owe_all_releases(&mut self) {
        self.drop_banked_chases();
        for slot in 0..self.effects.len() {
            self.effects[slot].owed_by_transport_edge = true;
            self.effects[slot].owe_releases();
        }
        self.owe_stored_pedal_lifts();
    }

    /// Forget every chase banked so far in this drain. An edge moves the
    /// playhead off the position those chases were folded for, so one banked
    /// before it would restore state the new position does not hold; the chase
    /// for the new position is banked after the edge, and only it survives.
    pub(in crate::scheduler) fn drop_banked_chases(&mut self) {
        for effect in &mut self.effects {
            effect.deferred_chases.clear();
        }
    }

    /// Queue the chases each device banked this drain, in the order they were
    /// banked, behind everything the drain's edges owe: after every note-off,
    /// pedal lift and live release paid by [`Self::pay_owed_releases`],
    /// [`Self::pay_owed_pedal_lifts`] and [`Self::pay_owed_live_releases`],
    /// and after [`Self::spare_queued_pedal_presses`] has marked the live
    /// presses among them, so a chase push sheds none of them.
    pub(in crate::scheduler) fn flush_chase_banks(&mut self) {
        for slot in 0..self.effects.len() {
            let effect = &mut self.effects[slot];
            if effect.deferred_chases.is_empty() {
                continue;
            }
            let mut queued = false;
            for index in 0..effect.deferred_chases.len() {
                let event = effect.deferred_chases.as_slice()[index];
                queued |= effect.enqueue_chase(event, &mut self.midi_rt_diagnostics);
            }
            effect.deferred_chases.clear();
            if queued {
                self.pending_midi_work.insert(slot);
            }
        }
    }

    /// Owe every device a lift of each pedal the store holds down: a stop, a
    /// locate and a loop wrap all leave behind the frame that pedal's written
    /// lift was for. The player's own pedals are never owed one.
    pub(in crate::scheduler) fn owe_stored_pedal_lifts(&mut self) {
        for effect in &mut self.effects {
            effect.stored_pedals.owe_lifts();
        }
    }

    /// Pay the stored-pedal lifts a stop or a locate owed, at the head of
    /// this block, for every device the drain left receiving one — the same
    /// reachability law [`Self::pay_owed_releases`] pays note-offs under, and
    /// after them, so the notes the edge released are let go before the pedal
    /// that would sustain them lifts.
    pub(in crate::scheduler) fn pay_owed_pedal_lifts(&mut self) {
        self.pay_owed_pedal_lifts_at(0);
    }

    /// Drop what the last drain's end spared: this drain's pushes follow the
    /// ordinary shedding rule, so a press it sheds is no longer spared.
    pub(in crate::scheduler) fn forget_spared_pedal_presses(&mut self) {
        for effect in &mut self.effects {
            effect.spared_midi_prefix = 0;
            effect.stored_pedals.forget_spared_presses();
        }
    }

    /// Mark everything each device has queued at the end of the drain as the
    /// prefix the render's stored pushes spare pedal presses in
    /// ([`ActiveEffect::spared_midi_prefix`]).
    pub(in crate::scheduler) fn spare_queued_pedal_presses(&mut self) {
        for effect in &mut self.effects {
            effect.spared_midi_prefix = effect.pending_midi.len();
            effect
                .stored_pedals
                .spare_queued_presses(effect.pending_midi.as_slice());
        }
    }

    /// Pay the lifts and bends refused live messages left owed, for every
    /// device the drain left receiving a block (an un-bypass, a placement back
    /// on a chain), ahead of the releases and stored lifts this block owes.
    pub(in crate::scheduler) fn pay_owed_live_releases(&mut self) {
        for slot in 0..self.effects.len() {
            if self.effects[slot].pay_owed_live_releases(&mut self.midi_rt_diagnostics) {
                self.pending_midi_work.insert(slot);
            }
        }
    }

    /// Pay owed stored-pedal lifts where `seam_offset` sits in the callback:
    /// a master insert's stamps are measured from the callback, a chain
    /// device's from the span it is handed, exactly as the note-offs before
    /// them ([`Self::release_sounding_notes`]). A lift the event buffer
    /// refuses, or one owed to a device nothing hands a block, stays owed for
    /// the next payment.
    pub(in crate::scheduler) fn pay_owed_pedal_lifts_at(&mut self, seam_offset: usize) {
        for slot in 0..self.effects.len() {
            let effect = &mut self.effects[slot];
            if !effect.stored_pedals.owes_lifts() || effect.receives_no_block() {
                continue;
            }
            let frame_offset = match effect.placement {
                EffectPlacement::MasterChain => seam_offset as u32,
                _ => 0,
            };
            let ActiveEffect {
                stored_pedals,
                pending_midi,
                spared_midi_prefix,
                ..
            } = effect;
            let spared_prefix = *spared_midi_prefix;
            let diagnostics = &mut self.midi_rt_diagnostics;
            let queued = stored_pedals.pay_owed(pending_midi, |pending, mut lift| {
                lift.frame_offset = frame_offset;
                queue_sparing_pedal_presses(pending, lift, spared_prefix, diagnostics)
            });
            if queued {
                self.pending_midi_work.insert(slot);
            }
        }
    }

    /// Record the releases one device banked while nothing handed it a block,
    /// for payment at the head of the first block it is handed again.
    ///
    /// A bypassed or detached device has its queued MIDI discarded unread, so
    /// every trigger that ran while it stood there left its keys down rather
    /// than spending their releases on a buffer nobody reads. Un-bypassing it,
    /// or placing it back on a chain, is where it starts reading again — and
    /// the transition records what it holds so the payment follows on the
    /// first block that reaches it. Without this a resumed instrument goes on
    /// holding a key the player let go of, with no written note-off anywhere
    /// that could ever lift it.
    ///
    /// Both sets, because both were kept. A note-off for a key the instance
    /// never heard pressed is a message it ignores; a key left down is one
    /// nothing can lift.
    ///
    /// It never marks a transport edge. A resume is not one: nothing took the
    /// player's hands off the keys, so the payment pays, and a damper the
    /// player is standing on sustains those releases exactly as a piano's
    /// would. A resume that follows a stop still carries the stop's own mark,
    /// which is how that kill reaches a body the edge could not hand a block
    /// to — see [`Self::pay_owed_releases`].
    pub(in crate::scheduler) fn owe_releases_on_resume(&mut self, slot: usize) {
        self.effects[slot].owe_releases();
    }

    /// Pay every device's owed releases that this callback's block will
    /// reach, at the head of it.
    ///
    /// Runs after the command drain and the clear settlement, before anything
    /// renders. That is the one point in the callback where the answer to
    /// "will a block reach this device" is final for the block about to run:
    /// every bypass and placement command the drain carried has applied, so a
    /// device paid here reads its note-offs this very block, and a device
    /// skipped here keeps its record and its sounding bits until the first
    /// drain that leaves it reachable — which is the payment issue the
    /// trigger-time payment could not answer. A device's first block after
    /// the trigger is the one this pays into, so the release still lands at
    /// the head of whatever renders next.
    ///
    /// It is also where a stop's or a locate's kill is decided, for a body
    /// that stands on a pedal. **The pedal is read here because a pedal write
    /// may land between the edge and this payment**: it is a state write on
    /// the instance, so it reaches a body nothing is handing a block to, and
    /// the position the release has to be answered against is the one standing
    /// now rather than the one the edge found. A body a pedal is holding takes
    /// no note-off ([`PluginCore::silence_pedal_held_voices`]), so it is
    /// silenced outright and forgets its keys instead of being paid; anything
    /// else pays, which is what keeps a plain un-bypass under a held damper
    /// ringing on as the player's foot asks.
    ///
    /// The mark is what makes the re-ask conditional, and it has to be: an
    /// unconditional one would kill on every un-bypass of a pedalled body,
    /// where nothing took the player's hands off the keys.
    pub(in crate::scheduler) fn pay_owed_releases(&mut self) {
        for slot in 0..self.effects.len() {
            if self.effects[slot].owed_releases.is_none() || self.effects[slot].receives_no_block()
            {
                continue;
            }
            if self.effects[slot].owed_by_transport_edge
                && self.effects[slot].instance.silence_pedal_held_voices()
            {
                self.effects[slot].forget_sounding();
                continue;
            }
            if self.effects[slot].pay_owed_releases(&mut self.midi_rt_diagnostics) {
                self.pending_midi_work.insert(slot);
            }
        }
    }
}
