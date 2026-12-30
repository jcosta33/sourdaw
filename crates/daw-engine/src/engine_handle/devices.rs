use super::CommandError;
use crate::midi::note_store::{MidiNoteStore, TimedMidiNote};
use crate::pdc::CompensationDelay;
use crate::plugin_slot::{self, NativePlugin};
use crate::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use crate::timeline::DeviceParam;
use crate::EngineHandle;

impl EngineHandle {
    /// Add a built-in effect to the native rendering graph.
    ///
    /// The type name resolves to a fixed-size address here, on the control
    /// side: the command that crosses the ring may not carry a heap allocation
    /// onto the audio thread (ADR 0020), so an unknown name is refused where
    /// it can be reported rather than counted on the callback after the fact.
    ///
    /// The instance itself is also built here, on the same contract as the
    /// `Box<dyn NativePlugin>` that [`Self::add_plugin`] carries: the audio
    /// thread that applies the command installs or retires it and never
    /// constructs one (`KneadEngine::new` performs its heap allocations on
    /// this thread instead). It is built against `self.sample_rate` — the
    /// rate the stream that this handle commands actually opened at — and
    /// that rate cannot be stale or missing: an `EngineHandle` exists only
    /// after the stream build reported it, so there is no handle to call this
    /// on before the negotiation, exactly as there is no handle to push an
    /// `AddPlugin` onto before one exists.
    ///
    /// A built-in that sounds notes is refused here too: the master insert
    /// chain this method registers onto is effects-only, so an instrument
    /// body belongs on a track chain's generator pass instead of here.
    pub fn add_effect(&mut self, id: usize, plugin_type: &str) -> Result<(), CommandError> {
        let plugin_type = BuiltinEffectType::from_name(plugin_type)
            .ok_or_else(|| CommandError::UnknownEffectType(plugin_type.to_string()))?;
        if plugin_type.sounds_notes() {
            return Err(CommandError::NoteSinkOnMasterChain(plugin_type.name()));
        }
        // A built-in that sounds notes was already refused above, so a
        // built-in reaching this push never sounds notes and carries no
        // store.
        self.push(GraphCommand::AddEffect(
            id,
            PluginCore::builtin(plugin_type, self.sample_rate)?,
            None,
        ))
    }

    /// Update an effect parameter natively. The name resolves to a fixed-size
    /// address on the control side, for the reason given on
    /// [`Self::add_effect`].
    pub fn set_effect_param(
        &mut self,
        id: usize,
        param: &str,
        value: f32,
    ) -> Result<(), CommandError> {
        let param = DeviceParam::from_name(param)
            .ok_or_else(|| CommandError::UnknownParameter(param.to_string()))?;
        self.push(GraphCommand::SetParam(id, param, value))
    }

    /// Bypass or un-bypass an effect or plugin on the native graph.
    ///
    /// A bypassed entry keeps its instance and its state — the professional
    /// convention, so re-enabling it does not reload the plugin — but stops
    /// processing: the signal passes through the device's own latency, and
    /// MIDI queued while bypassed is discarded rather than banked into a burst
    /// of stale note-ons at the moment it is re-enabled.
    pub fn set_bypass(&mut self, id: usize, bypassed: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBypass(id, bypassed))
    }

    /// Add a native plugin (CLAP/VST3) to the audio thread's processing chain.
    /// Returns the assigned plugin ID for future reference.
    pub fn add_plugin(&mut self, plugin: Box<dyn NativePlugin>) -> Result<usize, CommandError> {
        let id = self.reserve_plugin_id();
        self.add_plugin_with_id(id, plugin)?;
        Ok(id)
    }

    /// Reserve a native plugin ID before all runtime-side state is registered.
    pub fn reserve_plugin_id(&mut self) -> usize {
        let id = self.next_plugin_id;
        self.next_plugin_id += 1;
        id
    }

    /// Add a native plugin with an already reserved plugin ID.
    ///
    /// No note store: this route registers a device that transforms a signal
    /// rather than one that plays notes. An instrument arrives through
    /// [`Self::add_hosted_plugin`], or over a batch that ships its own store.
    pub fn add_plugin_with_id(
        &mut self,
        id: usize,
        plugin: Box<dyn NativePlugin>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AddPlugin(id, plugin, None))
    }

    /// Register a hosted plugin instance, homed detached.
    ///
    /// A hosted instance belongs to the load that created it, not to the
    /// master insert chain: homed there it would render the whole mix through
    /// the instance the moment a user took it off a strip. Homing it detached
    /// means releasing it from a chain returns it to a placement that runs
    /// nowhere.
    ///
    /// The note store travels with the registration, built here because the
    /// audio thread may not allocate one: a hosted instrument that arrived
    /// without one could never be scheduled against.
    pub fn add_hosted_plugin(
        &mut self,
        id: usize,
        plugin: Box<dyn NativePlugin>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AddHostedPlugin(
            id,
            plugin,
            MidiNoteStore::new(),
        ))
    }

    /// Remove a native plugin from the audio thread.
    pub fn remove_plugin(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemovePlugin(id))
    }

    /// State how many frames a registered device delays its own output by, so
    /// the graph compensates every route that device sits on.
    ///
    /// The dry line the device runs while bypassed is built here, against the
    /// declared figure, because the audio thread may not allocate one.
    pub fn set_effect_latency(
        &mut self,
        effect_id: usize,
        latency_frames: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetEffectLatency {
            effect_id,
            latency_frames,
            dry_delay: CompensationDelay::for_latency(latency_frames),
        })
    }

    /// Send a MIDI note event to a specific plugin (lock-free).
    ///
    /// The live path: the note reaches the plugin at the head of the next
    /// block it is handed. A note that has a timeline position of its own goes
    /// through [`Self::schedule_midi_notes`], which delivers it on the sample
    /// that renders that position.
    pub fn send_midi_note(
        &mut self,
        plugin_id: usize,
        event: plugin_slot::MidiNoteEvent,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SendMidiNote(plugin_id, event))
    }

    /// Write timeline-addressed notes into an instrument's note store.
    ///
    /// The batch is boxed here, on the control thread, because the audio
    /// thread that copies it into the store may neither allocate nor free
    /// (ADR 0020). It lands whole or not at all: a plugin registered without a
    /// store, or a batch past that store's free capacity, is refused on the
    /// callback and counted in
    /// [`crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot::midi_note_batches_refused`], because
    /// only the callback knows what the store is already holding.
    ///
    /// The batch is put in frame order here, and stably, so two notes a
    /// producer wrote for the same sample keep the order it wrote them in. A
    /// plugin must be handed a block's events in non-decreasing time, and the
    /// sort allocates its scratch half — so it belongs on this side of the
    /// ring, and the store refuses a batch that arrives unordered.
    ///
    /// A rewrite is a [`Self::clear_midi_notes`] and this call together. One
    /// [`Self::send_graph_batch`] makes the pair visible to the callback
    /// together, which is what keeps the clear from settling against a store
    /// the replacement has not reached yet: pushed one at a time the two can
    /// land in different drains, and the clear then settles too early —
    /// releasing a note the rewrite only meant to move.
    ///
    /// Visible together is not the same as succeeding together. The clear
    /// cannot fail, but this call still can — refused by the store on the
    /// same terms as any other batch: over capacity, unordered, or naming a
    /// note the store cannot address — and counted in
    /// [`crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot::midi_note_batches_refused`]. A
    /// refusal leaves the clear applied and the window empty regardless: the
    /// sounding note it stripped a note-off from is released at the head of
    /// whatever renders next, exactly as an unreplaced clear would release
    /// it.
    pub fn schedule_midi_notes(
        &mut self,
        plugin_id: usize,
        mut notes: Box<[TimedMidiNote]>,
    ) -> Result<(), CommandError> {
        notes.sort_by_key(|note| note.at_frame);
        self.push(GraphCommand::ScheduleMidiNotes { plugin_id, notes })
    }

    /// Drop an instrument's scheduled notes in the half-open frame window
    /// `from_frame..to_frame`; `0..u64::MAX` clears the store.
    ///
    /// A sounding note whose note-off this window takes away is not released
    /// here. The callback records it and settles it once the whole drain has
    /// applied, against the store that drain left — so a rewrite that moves
    /// the note-off keeps the note sounding, and one that deletes it releases
    /// the note at the head of whatever renders next. That settlement reads
    /// the store the drain ends with, so a clear and its replacement batch
    /// arrive together only when they travel in one
    /// [`Self::send_graph_batch`] — see [`Self::schedule_midi_notes`] for what
    /// a refused replacement leaves behind.
    pub fn clear_midi_notes(
        &mut self,
        plugin_id: usize,
        from_frame: u64,
        to_frame: u64,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::ClearMidiNotes {
            plugin_id,
            from_frame,
            to_frame,
        })
    }
}
