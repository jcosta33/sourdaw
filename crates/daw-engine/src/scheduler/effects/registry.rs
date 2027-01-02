//! Effect registration, lookup, placement and removal over the scheduler table.

use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::effects::table::EFFECT_TABLE_CAPACITY;
use crate::scheduler::engine::AudioScheduler;

impl AudioScheduler {
    /// Whether an id already names a live effect, resolved through the id
    /// index: batch admission asks this once per registering command, and a
    /// table scan per command made a project-sized batch quadratic.
    pub(in crate::scheduler) fn effect_id_exists(&self, id: usize) -> bool {
        self.effect_index.lookup(id).is_some()
    }

    /// Resolve an effect id to a mutable borrow through the id index — the
    /// one per-id resolution every addressed command arm uses, O(1) where
    /// each used to scan the table.
    pub(in crate::scheduler) fn effect_mut(&mut self, id: usize) -> Option<&mut ActiveEffect> {
        let slot = self.effect_index.lookup(id)?;
        self.effects.get_mut(slot)
    }

    /// Whether a fresh `id` fits both the effect table and its id index.
    ///
    /// The index is reserved for every id the table's ceiling admits and
    /// deletion returns pruned nodes, so the index half refuses only when that
    /// invariant broke. It still refuses, through the same counted capacity
    /// refusal as a full table: an effect pushed without a mapping would be
    /// unreachable by every per-id command, and growing the index would
    /// allocate on the callback. Debug builds flag the broken invariant; this
    /// crate's unit tests build an exhausted index on purpose to pin the
    /// release refusal, so the assertion stays out of them.
    pub(in crate::scheduler) fn effect_table_admits(&self, id: usize) -> bool {
        if self.effects.len() == EFFECT_TABLE_CAPACITY {
            return false;
        }
        let index_admits = self.effect_index.has_room_for(id);
        #[cfg(not(test))]
        debug_assert!(
            index_admits,
            "the id index reservation ran out below the effect table's ceiling"
        );
        index_admits
    }

    /// Append an effect and map its id at the slot it took. Callers have
    /// already refused a colliding id, a full table and an index without room
    /// for the id, so the mapping always
    /// lands. The insert runs unconditionally and only its *result* is
    /// asserted: burying it inside `debug_assert!` would skip the mapping in
    /// release builds, empty the index there, and silently no-op every
    /// per-id path.
    pub(in crate::scheduler) fn push_effect(&mut self, effect: ActiveEffect) {
        let slot = self.effects.len();
        let id = effect.id;
        let placement = effect.placement;
        self.effects.push(effect);
        let inserted = self.effect_index.insert(id, slot);
        debug_assert!(
            inserted,
            "push_effect is only reached after the collision check refused the id"
        );
        if placement == EffectPlacement::MasterChain {
            self.master_work.append(slot);
        }
        if self.effects[slot].runs_discarded() {
            self.discard_run_work.insert(slot);
        }
    }

    /// Register a built-in effect — whose instance the command carried
    /// already built, constructed control-side — at the given placement,
    /// counting a refusal instead when the id already names a live effect or
    /// the effect table is full.
    ///
    /// Nothing on this path constructs or frees: on success the
    /// carried instance moves into the effect table, and on either refusal it
    /// moves into the retirement channel exactly as `AddPlugin`'s carried
    /// plugin does — dropping it here would free its engine's buffers on the
    /// callback, the same heap traffic building it there used to cost. The
    /// refusal checks still decide first, so the retirement the caller
    /// observes is an instance the table never held.
    pub(in crate::scheduler) fn add_builtin_effect(
        &mut self,
        id: usize,
        instance: PluginCore,
        notes: Option<Box<MidiNoteStore>>,
        placement: EffectPlacement,
    ) -> Option<RetiredGraphObjects> {
        // Built holding the store on every path, refusals included, so a
        // refused registration retires the whole effect rather than freeing
        // the box the command carried.
        //
        // A note-sink built-in is homed detached rather than on the master
        // chain: the master chain runs effects only, so an instrument body
        // must never be what a release hands back. `AddEffect` already
        // refuses a sink before it reaches here, so a sink's `placement` is
        // always `Detached` already — the assert below is the invariant, not
        // a live branch.
        let sounds_notes = instance.sounds_notes();
        debug_assert!(
            !(sounds_notes && placement == EffectPlacement::MasterChain),
            "a note-sink built-in must never be registered onto the master chain"
        );
        let mut effect = if sounds_notes {
            ActiveEffect::detached(id, instance)
        } else {
            ActiveEffect::with_placement(id, instance, placement)
        }
        .holding_midi_notes(notes);
        if self.effect_id_exists(id) {
            self.midi_rt_diagnostics.record_effect_id_collision(1);
            return Some(RetiredGraphObjects::effect(effect));
        }
        if !self.effect_table_admits(id) {
            self.timeline.record_capacity_refusal();
            return Some(RetiredGraphObjects::effect(effect));
        }
        let stale_model = effect.instance.activate_or_retire_stale_grinder_model();
        self.push_effect(effect);
        stale_model.map(|model| {
            let mut retired = RetiredGraphObjects::removed(None, None);
            retired.grinder_model = Some(model);
            retired
        })
    }

    /// Refuse an `AddEffect` naming a note-sink built-in: the master insert
    /// chain runs effects only, because its dry-line pass
    /// (`feed_dry_delay`/`run_dry_delay`) is the effect contract, and an
    /// instrument body under it shifts the chain signal by its declared
    /// latency on every bypass toggle instead of being summed in place. A
    /// track chain's generator pass is where a body belongs.
    ///
    /// Counted rather than silently dropped: nothing may be dropped on the
    /// callback, so the whole effect — the carried instance and
    /// the note store the command shipped — retires over the same channel
    /// `add_builtin_effect`'s own refusals use.
    pub(in crate::scheduler) fn refuse_master_chain_sink(
        &mut self,
        id: usize,
        instance: PluginCore,
        notes: Option<Box<MidiNoteStore>>,
    ) -> RetiredGraphObjects {
        self.midi_rt_diagnostics
            .record_unsupported_effect_addition(1);
        RetiredGraphObjects::effect(
            ActiveEffect::with_placement(id, instance, EffectPlacement::MasterChain)
                .holding_midi_notes(notes),
        )
    }

    /// Record where an effect now runs, after a chain has accepted it — or
    /// that no chain holds it any more.
    ///
    /// A detached effect is in no strip chain and not on the master walk, so
    /// nothing feeds its dry line and nothing reads it for as long as it waits.
    /// That is the one break in the rule that every line is written on every
    /// block it renders, and so the one place a line still owes silence: left
    /// standing, it would hand the audio of the strip it left back over the
    /// first `latency` frames after some chain takes the device again. It stays
    /// silent until that placement starts feeding it.
    ///
    /// Every route into `Detached` restarts it, because every route leaves the
    /// device in the same state: a strip torn down under it, and a hosted
    /// plugin released by the strip that borrowed it, both come to rest here.
    ///
    /// The input hold a generator runs owes nothing here, because it never
    /// survives a detachment to owe anything: every splice ships a fresh silent
    /// line and [`ActiveEffect::take_input_hold`] installs it unconditionally,
    /// so the line a re-placed generator runs is the one that arrived with it.
    ///
    /// Every route *out* of `Detached` records what the device banked while it
    /// ran nowhere, because leaving is where it starts reading its queued MIDI
    /// again — see [`Self::owe_releases_on_resume`].
    pub(in crate::scheduler) fn place_effect(
        &mut self,
        effect_id: usize,
        placement: EffectPlacement,
    ) {
        let Some(slot) = self.effect_index.lookup(effect_id) else {
            return;
        };
        let prior = self.effects[slot].placement;
        if prior == placement {
            return;
        }
        self.hosted_touches.retire_effect(effect_id);
        if prior == EffectPlacement::MasterChain {
            self.master_work.remove(slot);
        }
        self.effects[slot].placement = placement;
        self.effects[slot].rest_gate.wake();
        if placement == EffectPlacement::MasterChain {
            self.master_work.append(slot);
        }
        // The discard pass follows the placement, both ways: a body that must
        // render although nothing will run it joins the set here and leaves it
        // the moment a chain takes the device over un-bypassed.
        self.refresh_discard_membership(slot);
        if placement == EffectPlacement::Detached {
            if let Some(delay) = self.effects[slot].dry_delay.as_mut() {
                delay.restart_from_silence();
            }
        }
        // Except for a body the detachment never stopped: it read every
        // trigger that arrived while it ran nowhere, so its keys are the keys
        // it is actually holding and owing releases here would cut the note a
        // player is still holding as the splice lands.
        if prior == EffectPlacement::Detached && !self.effects[slot].instance.runs_while_detached()
        {
            self.owe_releases_on_resume(slot);
        }
    }

    /// Re-decide whether the discard pass owes this slot a block.
    ///
    /// Called from every write that can move the answer — the registration,
    /// the placement and the bypass — because the set is what the callback
    /// walks and a stale membership is either a body run twice on one block or
    /// one whose ring stops draining.
    pub(in crate::scheduler) fn refresh_discard_membership(&mut self, slot: usize) {
        if self.effects[slot].runs_discarded() {
            self.discard_run_work.insert(slot);
        } else {
            self.discard_run_work.remove(slot);
        }
    }

    /// Return an effect to its home ([`ActiveEffect::home`]), but only when it
    /// is the named chain that still holds it: an effect's placement is
    /// single-valued, so releasing one some other chain is running would move a
    /// live device.
    pub(in crate::scheduler) fn release_effect(
        &mut self,
        effect_id: usize,
        held_by: EffectPlacement,
    ) {
        let Some(slot) = self.effect_index.lookup(effect_id) else {
            return;
        };
        let effect = &self.effects[slot];
        if effect.placement == held_by {
            let home = effect.home;
            self.place_effect(effect_id, home);
        }
    }

    /// Remove an effect in O(1): the id index names its slot, the entry swaps
    /// with the table's tail instead of compacting the ~5.9 KiB entries
    /// behind it, and the moved entry's mapping is repointed at the slot it
    /// now occupies. A strip teardown batches up to
    /// `MAX_*_DEVICES` of these behind one fence, applied in one callback —
    /// at the derived capacity a compaction removal there was memmoving tens
    /// of megabytes inside the deadline; this moves one entry.
    ///
    /// Table order is not load-bearing: chains name effects by id in their
    /// own order, every addressed command resolves through the id index, and
    /// the one iteration that reads slot order — the master insert loop —
    /// states its order contract on itself.
    ///
    /// This is where the input bus is pruned, because it is the one place an
    /// effect is finally dropped — a plugin, a retired track device and a
    /// retired bus device all leave through here. The bus holds ids, not
    /// instances, so a consumer left on it after its effect went would resolve
    /// to whatever id reuse puts in that slot next — or to nothing, counting a
    /// dropped block every callback for the rest of the session. The prune
    /// runs ahead of the lookup, so a removal for an id the table no longer
    /// holds still clears the bus rather than stranding a registration that
    /// arrived for an effect the graph never took.
    pub(in crate::scheduler) fn remove_effect(&mut self, id: usize) -> Option<ActiveEffect> {
        self.unregister_capture_consumer(id);
        let slot = self.effect_index.delete(id)?;
        let old_tail = self.effects.len() - 1;
        self.parameter_work.remove(slot);
        self.pending_midi_work.remove(slot);
        self.stripped_note_work.remove(slot);
        self.master_work.remove(slot);
        self.discard_run_work.remove(slot);
        let removed = self.effects.swap_remove(slot);
        // The swap moved the table's tail into `slot` unless the removed
        // entry was itself the tail; that entry's mapping still points at the
        // tail position, so repoint it before anyone resolves the id.
        if let Some(moved) = self.effects.get(slot) {
            self.effect_index.set_slot(moved.id, slot);
            self.parameter_work.move_slot(old_tail, slot);
            self.pending_midi_work.move_slot(old_tail, slot);
            self.stripped_note_work.move_slot(old_tail, slot);
            self.master_work.move_slot(old_tail, slot);
            self.discard_run_work.move_slot(old_tail, slot);
        }
        Some(removed)
    }
}
