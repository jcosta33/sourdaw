//! Built-in and hosted device command handlers over the scheduler effect table.

use crate::midi::note_store::MidiNoteStore;
use crate::pdc::CompensationDelay;
use crate::plugin_slot::NativePlugin;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::devices::effects::grinder::GrinderModelUpdate;
use crate::scheduler::devices::parameters::apply_add_mod_assignment;
use crate::scheduler::devices::parameters::apply_builtin_param;
use crate::scheduler::devices::parameters::apply_clear_mod_assignments;
use crate::scheduler::devices::parameters::take_cleared_grinder_model;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::DeviceParam;
use crate::timeline::RetiredTimelineObject;
use daw_dsp::grinder::nam::native_admission::NativePreparedNam;
use std::sync::atomic::Ordering;

impl AudioScheduler {
    fn apply_grinder_model_update(
        &mut self,
        effect_id: usize,
        update: &mut GrinderModelUpdate,
    ) -> Option<NativePreparedNam> {
        let admission = &mut update.admission;
        if admission.authority.load(Ordering::Acquire) != admission.request
            || admission
                .model
                .as_ref()
                .is_some_and(|model| !model.lease.is_current())
        {
            return None;
        }

        let slot = self.effect_index.lookup(effect_id)?;
        let effect = &mut self.effects[slot];
        if !effect
            .instance
            .restore_grinder_parameter_defaults(&update.reset_parameter_ids)
        {
            return None;
        }

        let mut cleared_model = None;
        for &(param, value) in update.parameters.iter() {
            if let Some(model) = take_cleared_grinder_model(&mut effect.instance, param, value) {
                cleared_model = Some(model);
            }
            if !apply_builtin_param(&mut effect.instance, param, value) {
                self.midi_rt_diagnostics.record_unmapped_set_param_call(1);
            }
        }

        admission.model = effect
            .instance
            .replace_grinder_native_model(admission.model.take());
        effect.rest_gate.wake();
        self.pdc_dirty |= effect.refresh_declared_latency();
        admission.applied.store(true, Ordering::Release);
        cleared_model
    }
    /// Register a built-in effect, already built control-side
    /// ([`PluginCore::builtin`]), on the master insert chain — the crate's
    /// original chain.
    ///
    /// The command owns the instance from the push to the apply, on the same
    /// contract as [`GraphCommand::AddPlugin`]: the audio thread installs it
    /// or retires it, and never constructs or frees one.
    ///
    /// The note store travels with it, `Some` exactly for a built-in that
    /// sounds notes ([`BuiltinEffectType::sounds_notes`]). A built-in
    /// instrument is scheduled against like any hosted one, and a store built
    /// anywhere but the control thread would be an allocation on the callback.
    ///
    /// A built-in that sounds notes is refused here rather than installed,
    /// counted on [`crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot::unsupported_effect_additions`]:
    /// the master chain is effects-only, so an instrument body belongs on a
    /// track chain's generator pass instead. [`GraphCommand::AddDetachedEffect`]
    /// followed by a track splice is its registration.
    pub(in crate::scheduler) fn handle_add_effect(
        &mut self,
        id: usize,
        instance: PluginCore,
        notes: Option<Box<MidiNoteStore>>,
    ) -> Option<RetiredGraphObjects> {
        if instance.sounds_notes() {
            Some(self.refuse_master_chain_sink(id, instance, notes))
        } else {
            self.add_builtin_effect(id, instance, notes, EffectPlacement::MasterChain)
        }
    }

    /// Register a built-in effect, already built control-side, detached from
    /// every chain.
    ///
    /// The graph transport's form: its effect exists only once the
    /// `InsertTrackDevice`/`InsertBusDevice` that follows it lands, and the
    /// commands cross the ring one at a time, so a callback can drain between
    /// the two. An effect registered onto the master chain in that window
    /// would render one block of the *entire mix* through a device the user
    /// put on one strip; a detached one renders nowhere until it is placed.
    ///
    /// Its note store travels with it on the same terms as
    /// [`GraphCommand::AddEffect`]'s.
    pub(in crate::scheduler) fn handle_add_detached_effect(
        &mut self,
        id: usize,
        instance: PluginCore,
        notes: Option<Box<MidiNoteStore>>,
    ) -> Option<RetiredGraphObjects> {
        self.add_builtin_effect(id, instance, notes, EffectPlacement::Detached)
    }

    /// Retire a registered plugin, handing the instance off the callback
    /// thread.
    pub(in crate::scheduler) fn handle_remove_plugin(
        &mut self,
        id: usize,
    ) -> Option<RetiredGraphObjects> {
        self.hosted_touches.retire_effect(id);
        self.timeline.clear_detector_for_effect(id);
        self.timeline.clear_clap_aux_return_for_effect(id);
        self.remove_effect(id).map(RetiredGraphObjects::effect)
    }

    /// Apply the prepared model and parameters together if the request still
    /// owns this Grinder. The update leaves through off-callback reclamation
    /// whether or not it applies.
    pub(in crate::scheduler) fn handle_set_grinder_model(
        &mut self,
        effect_id: usize,
        mut update: Box<GrinderModelUpdate>,
    ) -> Option<RetiredGraphObjects> {
        let mut retired = RetiredGraphObjects::removed(None, None);
        retired.grinder_model = self.apply_grinder_model_update(effect_id, &mut update);
        if let Some(model) = &update.admission.model {
            model.lease.retire();
        }
        retired.grinder_update = Some(update);
        Some(retired)
    }

    pub(in crate::scheduler) fn handle_set_param(
        &mut self,
        id: usize,
        param: DeviceParam,
        value: f32,
    ) -> Option<RetiredGraphObjects> {
        let mut retired_model = None;
        let mut moved_latency = false;
        if let Some(slot) = self.effect_index.lookup(id) {
            if let Some(effect) = self.effects.get_mut(slot) {
                // `SetParam` addresses a built-in body only. A
                // native plugin's parameters are its own and
                // travel on its control path, and a built-in
                // address aimed at the other built-in is a
                // producer that lost track of what this id holds.
                retired_model = take_cleared_grinder_model(&mut effect.instance, param, value);
                if apply_builtin_param(&mut effect.instance, param, value) {
                    effect.rest_gate.wake();
                    // A body that reports its own latency may have
                    // moved it on this very write, and the write is
                    // the only notice the graph gets.
                    moved_latency = effect.refresh_declared_latency();
                } else {
                    self.midi_rt_diagnostics.record_unmapped_set_param_call(1);
                }
            }
        }
        self.pdc_dirty |= moved_latency;
        retired_model.map(|model| {
            let mut retired = RetiredGraphObjects::removed(None, None);
            retired.grinder_model = Some(model);
            retired
        })
    }

    /// Drop a Bacteria body's whole modulation-assignment table.
    ///
    /// Addresses the same effect id [`GraphCommand::SetParam`] does. The
    /// table has no per-entry removal on either host, so a live replacement —
    /// an edit, an undo, a patch reload — always opens with this before
    /// [`GraphCommand::AddModAssignment`] re-adds whatever rows survive,
    /// exactly as `BacteriaNode`'s worklet protocol does on the Web Audio
    /// carrier. An id naming no body at all is skipped silently. An id naming
    /// a Bacteria body clears its table. An id naming a body of a non-Bacteria
    /// type is counted as an unmapped [`GraphCommand::SetParam`]
    /// (`record_unmapped_set_param_call`): no allocation and no lock either way,
    /// because [`BacteriaBody::clear_mod_assignments`] forwards to an engine
    /// method that only clears a preallocated table.
    pub(in crate::scheduler) fn handle_clear_mod_assignments(
        &mut self,
        id: usize,
    ) -> Option<RetiredGraphObjects> {
        if let Some(slot) = self.effect_index.lookup(id) {
            if let Some(effect) = self.effects.get_mut(slot) {
                if !apply_clear_mod_assignments(&mut effect.instance) {
                    self.midi_rt_diagnostics.record_unmapped_set_param_call(1);
                }
            }
        }
        None
    }

    /// Add one row to a Bacteria body's modulation-assignment table.
    ///
    /// Carries no `Vec`, `Box`, or `String`: `source_id` and `target_param`
    /// are the engine's own small integer grammar and `amount` is the scaled
    /// offset, so the whole row is stack-sized and applying or dropping it
    /// allocates nothing. Treated the same way [`GraphCommand::ClearModAssignments`]
    /// treats an unknown id: an id naming no body at all is skipped silently,
    /// one naming a Bacteria body adds the row, and one naming a non-Bacteria
    /// type is counted as an unmapped call, for the same reason
    /// `ClearModAssignments` is. `BacteriaEngine::add_mod_assignment` also
    /// silently ignores a row past its own 64-row ceiling or naming a source
    /// or target outside its tables, so a batch that oversends still lands
    /// exactly 64 rows rather than aborting the callback.
    pub(in crate::scheduler) fn handle_add_mod_assignment(
        &mut self,
        effect_id: usize,
        source_id: u8,
        target_param: u16,
        amount: f32,
    ) -> Option<RetiredGraphObjects> {
        if let Some(slot) = self.effect_index.lookup(effect_id) {
            if let Some(effect) = self.effects.get_mut(slot) {
                if !apply_add_mod_assignment(&mut effect.instance, source_id, target_param, amount)
                {
                    self.midi_rt_diagnostics.record_unmapped_set_param_call(1);
                }
            }
        }
        None
    }

    pub(in crate::scheduler) fn handle_set_bypass(
        &mut self,
        id: usize,
        bypassed: bool,
    ) -> Option<RetiredGraphObjects> {
        if let Some(slot) = self.effect_index.lookup(id) {
            let was_bypassed = self.effects[slot].bypassed;
            self.effects[slot].bypassed = bypassed;
            if was_bypassed != bypassed {
                self.effects[slot].rest_gate.wake();
                self.effects[slot].instance.on_bypass_transition(bypassed);
            }
            // A body whose declared figure follows its own bypass
            // re-aims the pass here, because this is where that
            // figure moves: a bypassed Bacteria delays nothing on
            // either carrier, so the routes held back to meet it
            // are re-aimed with it.
            let moved_latency = self.effects[slot].refresh_declared_latency();
            self.pdc_dirty |= moved_latency;
            // Un-bypassing is where the device starts reading its
            // queued MIDI again, so it is where the releases it
            // banked while nothing handed it a block are recorded
            // for payment. The record is paid at the end of this
            // drain — unless a later command in it bypasses the
            // device again, which leaves both record and bits
            // standing for the next un-bypass.
            // Bypass is the other half of what the discard pass
            // answers: a body it must run is skipped by its chain
            // under bypass exactly as a detached one is skipped by
            // every chain, and taking the bypass off hands it back
            // to the chain. Both edges re-decide the membership, so
            // the two passes never run one body twice on a block
            // and never leave its ring undrained.
            self.refresh_discard_membership(slot);
            // A body the callback always runs is owed no release on
            // any resume: neither its bypass nor its detachment
            // ever stopped it reading, so the keys it holds are the
            // keys it is really holding and a payment here would
            // cut the note under the player's finger.
            if was_bypassed && !bypassed && !self.effects[slot].instance.runs_while_detached() {
                self.owe_releases_on_resume(slot);
            }
        }
        None
    }

    /// State how many frames a device delays its own output by, so the graph
    /// can hold everything that arrives at a summing point beside it back to
    /// the same depth.
    ///
    /// `latency_frames` is the device's own claim, uncorrected: it is what the
    /// arrivals are computed from and what the diagnostics report, and the
    /// compensation ceiling is applied where a delay is aimed rather than here.
    /// `dry_delay` is the line that runs in the device's place while it is
    /// bypassed, built on the control thread because the audio thread may
    /// neither build one nor free one. A device whose latency
    /// stands through its own bypass is shipped one exactly when the figure is
    /// non-zero ([`crate::pdc::CompensationDelay::for_latency`]); a body whose
    /// figure follows its own bypass is shipped none at all, because it
    /// declares 0 on the one pass a dry line is read on and the bypassed pass
    /// is then already the identity. The line this command replaces leaves
    /// over the retirement channel.
    pub(in crate::scheduler) fn handle_set_effect_latency(
        &mut self,
        effect_id: usize,
        latency_frames: usize,
        dry_delay: Option<Box<CompensationDelay>>,
    ) -> Option<RetiredGraphObjects> {
        match self.effect_mut(effect_id) {
            Some(effect) => effect.aim_dry_line(latency_frames, dry_delay).map(|delay| {
                RetiredGraphObjects::timeline(RetiredTimelineObject::Delay { _delay: delay })
            }),
            None => {
                // Refused like every other command naming an effect the
                // table does not hold; the line it carried leaves over
                // the retirement channel rather than being freed here.
                self.timeline.record_unknown_target();
                dry_delay.map(|delay| {
                    RetiredGraphObjects::timeline(RetiredTimelineObject::Delay { _delay: delay })
                })
            }
        }
    }

    /// Register a plugin instance on the master insert chain, with the note
    /// store it plays from.
    ///
    /// The store is `Some` for an instrument and `None` for everything else.
    /// A device with no store refuses [`GraphCommand::ScheduleMidiNotes`] and
    /// counts the refusal, which is the honest answer for a body that has
    /// nothing to sound a note with; building one on the audio thread instead
    /// is the allocation the audio thread may not perform.
    pub(in crate::scheduler) fn handle_add_plugin(
        &mut self,
        id: usize,
        plugin: Box<dyn NativePlugin>,
        store: Option<Box<MidiNoteStore>>,
    ) -> Option<RetiredGraphObjects> {
        let effect = ActiveEffect::new(id, PluginCore::Native(plugin)).holding_midi_notes(store);
        if self.effect_id_exists(id) {
            self.midi_rt_diagnostics.record_effect_id_collision(1);
            Some(RetiredGraphObjects::effect(effect))
        } else if !self.effect_table_admits(id) {
            self.timeline.record_capacity_refusal();
            Some(RetiredGraphObjects::effect(effect))
        } else {
            self.push_effect(effect);
            None
        }
    }

    /// Register a hosted plugin instance, homed detached rather than on the
    /// master insert chain.
    ///
    /// A hosted instance belongs to the load that created it. Homed on the
    /// master chain it would render the whole mix through that instance the
    /// moment a user took it off a strip; homed detached, releasing it from a
    /// chain returns it to a placement that runs nowhere.
    ///
    /// Its note store travels with it, unconditionally: a hosted instance is
    /// the route every external instrument arrives on, and one registered
    /// without a store could never be scheduled against.
    pub(in crate::scheduler) fn handle_add_hosted_plugin(
        &mut self,
        id: usize,
        plugin: Box<dyn NativePlugin>,
        store: Box<MidiNoteStore>,
    ) -> Option<RetiredGraphObjects> {
        let effect =
            ActiveEffect::detached(id, PluginCore::Native(plugin)).holding_midi_notes(Some(store));
        if self.effect_id_exists(id) {
            self.midi_rt_diagnostics.record_effect_id_collision(1);
            Some(RetiredGraphObjects::effect(effect))
        } else if !self.effect_table_admits(id) {
            self.timeline.record_capacity_refusal();
            Some(RetiredGraphObjects::effect(effect))
        } else {
            self.push_effect(effect);
            None
        }
    }

    /// Put a registered plugin on the engine's native input bus, so the
    /// render callback hands it every chunk the capture ring serves
    /// ([`AudioScheduler::deliver_capture`]).
    ///
    /// The id need not name a live effect yet: a batch may carry this and the
    /// registration that creates the plugin in either order, and delivery
    /// resolves the id every callback. A full bus or an id already on it is
    /// refused and counted, on the same last-line contract as every other
    /// callback-side capacity refusal.
    pub(in crate::scheduler) fn handle_register_capture_consumer(
        &mut self,
        id: usize,
    ) -> Option<RetiredGraphObjects> {
        self.register_capture_consumer(id);
        None
    }

    /// Take a plugin off the input bus. An id the bus does not hold is a
    /// no-op, so an unregister that races the plugin's own removal is not an
    /// error.
    pub(in crate::scheduler) fn handle_unregister_capture_consumer(
        &mut self,
        id: usize,
    ) -> Option<RetiredGraphObjects> {
        self.unregister_capture_consumer(id);
        None
    }
}
