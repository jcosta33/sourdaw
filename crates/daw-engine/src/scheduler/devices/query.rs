//! Queries and mode decisions over a registered processing core.

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::MidiControlEvent;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::instruments::fermenter::FermenterTelemetry;
use crate::scheduler::devices::instruments::grand_boule::constants::GrandBoulePreviewEvent;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::devices::scoring::ScoringTelemetry;
use crate::timeline::BuiltinParamName;
use daw_dsp::grinder::nam::native_admission::NativePreparedNam;
use std::sync::Arc;

impl PluginCore {
    /// The detection channel of the Tuner this core is, or `None` for every
    /// other core.
    ///
    /// The seam the mapper keeps its own handle through: a core is moved into
    /// [`GraphCommand::AddDetachedEffect`] and crosses the ring, so the only
    /// moment control-side code can take the handle is before that move. A
    /// caller that took none can never reach the body again — the audio thread
    /// owns it from then on — which is why this is asked at registration and
    /// not from a later lookup.
    pub fn scoring_telemetry(&self) -> Option<Arc<ScoringTelemetry>> {
        match self {
            Self::Scoring(body) => Some(body.telemetry()),
            Self::Knead(_)
            | Self::TransientShaper(_)
            | Self::StockEq(_)
            | Self::StockFilter(_)
            | Self::StockGain(_)
            | Self::StockDelay(_)
            | Self::StockBitcrusher(_)
            | Self::StockModulation(_)
            | Self::Fermenter(_)
            | Self::GrandBoule(_)
            | Self::Gluten(_)
            | Self::Crust(_)
            | Self::Grinder(_)
            | Self::Bacteria(_)
            | Self::Proof(_)
            | Self::DutchOven(_)
            | Self::Toaster(_)
            | Self::Levain(_)
            | Self::Native(_) => None,
        }
    }

    /// The meter and voice-count channel of the Fermenter this core is, or
    /// `None` for every other core.
    ///
    /// The same seam [`PluginCore::scoring_telemetry`] is: a core is moved into
    /// [`GraphCommand::AddDetachedEffect`] and crosses the ring, so the only
    /// moment control-side code can take the handle is before that move. A
    /// caller that took none can never reach the body again — the audio thread
    /// owns it from then on — which is why this is asked at registration and
    /// not from a later lookup.
    pub fn fermenter_telemetry(&self) -> Option<Arc<FermenterTelemetry>> {
        match self {
            Self::Fermenter(body) => Some(body.telemetry()),
            Self::Scoring(_)
            | Self::Knead(_)
            | Self::TransientShaper(_)
            | Self::StockEq(_)
            | Self::StockFilter(_)
            | Self::StockGain(_)
            | Self::StockDelay(_)
            | Self::StockBitcrusher(_)
            | Self::StockModulation(_)
            | Self::GrandBoule(_)
            | Self::Gluten(_)
            | Self::Crust(_)
            | Self::Grinder(_)
            | Self::Bacteria(_)
            | Self::Proof(_)
            | Self::DutchOven(_)
            | Self::Toaster(_)
            | Self::Levain(_)
            | Self::Native(_) => None,
        }
    }

    /// The registry entry this instance was built from — the inverse of
    /// [`Self::builtin`] — or `None` for a native plugin, which has no
    /// registry entry.
    pub const fn builtin_type(&self) -> Option<BuiltinEffectType> {
        match self {
            Self::Knead(_) => Some(BuiltinEffectType::Knead),
            Self::Fermenter(_) => Some(BuiltinEffectType::Fermenter),
            Self::GrandBoule(_) => Some(BuiltinEffectType::GrandBoule),
            Self::Gluten(_) => Some(BuiltinEffectType::Gluten),
            Self::Crust(_) => Some(BuiltinEffectType::Crust),
            Self::Grinder(_) => Some(BuiltinEffectType::Grinder),
            Self::Bacteria(_) => Some(BuiltinEffectType::Bacteria),
            Self::Proof(_) => Some(BuiltinEffectType::Proof),
            Self::DutchOven(_) => Some(BuiltinEffectType::DutchOven),
            Self::Toaster(_) => Some(BuiltinEffectType::Toaster),
            Self::Levain(_) => Some(BuiltinEffectType::Levain),
            Self::Scoring(_) => Some(BuiltinEffectType::Scoring),
            Self::TransientShaper(_) => Some(BuiltinEffectType::TransientShaper),
            Self::StockEq(_) => Some(BuiltinEffectType::StockEq),
            Self::StockFilter(_) => Some(BuiltinEffectType::StockFilter),
            Self::StockGain(_) => Some(BuiltinEffectType::StockGain),
            Self::StockDelay(_) => Some(BuiltinEffectType::StockDelay),
            Self::StockBitcrusher(_) => Some(BuiltinEffectType::StockBitcrusher),
            Self::StockModulation(body) => Some(BuiltinEffectType::StockModulation(body.kind)),
            Self::Native(_) => None,
        }
    }

    /// The instance-side reading of [`BuiltinEffectType::sounds_notes`]: true
    /// for a built-in body that turns notes into audio, read through
    /// [`Self::builtin_type`] so the two cannot disagree.
    ///
    /// A native plugin answers `false` here regardless of what it actually
    /// plays, because its note handling is the plugin's own — `AddPlugin`
    /// carries the store decision for it, made where the plugin is loaded,
    /// not by this instance-side match.
    pub fn sounds_notes(&self) -> bool {
        self.builtin_type()
            .is_some_and(BuiltinEffectType::sounds_notes)
    }

    /// Apply one live controller message to this instance.
    ///
    /// No wildcard: a body that grows a controller surface and is not given an
    /// arm here would take the message silently, and a pedal that does nothing
    /// reads to a player as a broken instrument rather than as missing code.
    pub(in crate::scheduler) fn control_change(&mut self, event: MidiControlEvent) {
        match self {
            Self::GrandBoule(body) => body.control_change(event),
            Self::Levain(body) => body.control_change(event),
            // No controller surface: an effect body takes its parameters by
            // name ([`GraphCommand::SetParam`]), and the instruments here take
            // notes alone.
            Self::Knead(_)
            | Self::TransientShaper(_)
            | Self::StockEq(_)
            | Self::StockFilter(_)
            | Self::StockGain(_)
            | Self::StockDelay(_)
            | Self::StockBitcrusher(_)
            | Self::StockModulation(_)
            | Self::Fermenter(_)
            | Self::Gluten(_)
            | Self::Crust(_)
            | Self::Grinder(_)
            | Self::Bacteria(_)
            | Self::Proof(_)
            | Self::DutchOven(_)
            | Self::Toaster(_)
            | Self::Scoring(_)
            // A hosted plugin's controllers are the plugin's own and travel on
            // its own control path, never through this instance-side match.
            | Self::Native(_) => {}
        }
    }

    /// Silence whatever a held controller is keeping alive on this instance,
    /// leaving the controller itself where it stands.
    ///
    /// The stop and locate answer. A note-off cannot reach a voice a pedal is
    /// holding, so a body with one down is silenced outright
    /// ([`GrandBouleBody::silence_pedal_held_voices`]); a body with nothing
    /// held is left to the soft release the note-offs give it.
    ///
    /// Exhaustive for the reason [`Self::control_change`] is: a body that grows
    /// a held controller and is not given an arm here is one a stop leaves
    /// sounding.
    ///
    /// Answers whether this instance was silenced outright, which is what
    /// decides whether the slot pays the note-offs it owes
    /// ([`AudioScheduler::pay_owed_releases`]).
    pub(in crate::scheduler) fn silence_pedal_held_voices(&mut self) -> bool {
        match self {
            Self::GrandBoule(body) => body.silence_pedal_held_voices(),
            Self::Levain(body) => body.silence_pedal_held_voices(),
            // The bodies that take no controller in [`Self::control_change`]
            // hold nothing a note-off cannot release.
            Self::Knead(_)
            | Self::TransientShaper(_)
            | Self::StockEq(_)
            | Self::StockFilter(_)
            | Self::StockGain(_)
            | Self::StockDelay(_)
            | Self::StockBitcrusher(_)
            | Self::StockModulation(_)
            | Self::Fermenter(_)
            | Self::Gluten(_)
            | Self::Crust(_)
            | Self::Grinder(_)
            | Self::Bacteria(_)
            | Self::Proof(_)
            | Self::DutchOven(_)
            | Self::Toaster(_)
            | Self::Scoring(_)
            | Self::Native(_) => false,
        }
    }

    /// Whether this body must be handed a block every callback even while no
    /// chain runs it ([`NativePlugin::runs_while_detached`]).
    ///
    /// Only a native body can answer `true`. A built-in's writes arrive on the
    /// command drain and land on the instance itself, so one nothing renders is
    /// still current; a native body whose only command drain is its process call
    /// is not.
    #[inline]
    pub(in crate::scheduler) fn runs_while_detached(&self) -> bool {
        match self {
            Self::Native(plugin) => plugin.runs_while_detached(),
            Self::Knead(_)
            | Self::TransientShaper(_)
            | Self::StockEq(_)
            | Self::StockFilter(_)
            | Self::StockGain(_)
            | Self::StockDelay(_)
            | Self::StockBitcrusher(_)
            | Self::StockModulation(_)
            | Self::Fermenter(_)
            | Self::GrandBoule(_)
            | Self::Gluten(_)
            | Self::Crust(_)
            | Self::Grinder(_)
            | Self::Bacteria(_)
            | Self::Proof(_)
            | Self::DutchOven(_)
            | Self::Toaster(_)
            | Self::Levain(_)
            | Self::Scoring(_) => false,
        }
    }

    /// The latency this body reports for the patch it was built with, or `None`
    /// for a core that declares none.
    ///
    /// The figure the mapper publishes at registration, on the
    /// [`GraphCommand::SetEffectLatency`] that follows the body across the ring
    /// (`map_device`, `crates/sourdaw-native/src/commands/graph.rs`). Read here
    /// rather than at the mapper so the reading is the body's own: only the
    /// instance knows what its record left the engine reporting.
    ///
    /// `None` and `Some(0)` are different answers, which is why this is not a
    /// bare `usize`. A core that declares nothing gets no
    /// [`GraphCommand::SetEffectLatency`] at all; a Bacteria whose record
    /// happens to engage no latent stage still gets the declaration, at zero
    /// and with no dry line, so that the graph already holds a figure the next
    /// write to it can move ([`ActiveEffect::refresh_declared_latency`]).
    ///
    /// This is also the one arm [`ActiveEffect::refresh_declared_latency`]
    /// reads, so a body that declares a figure here is a body the audio thread
    /// keeps current without a second per-body match to keep in step with this
    /// one.
    ///
    /// A hosted plugin answers `None` too. Its figure is the host's to read and
    /// republish (`host/latency_watcher.rs`), on the same command, and asking
    /// the instance here would put a second producer on one declaration.
    pub fn declared_latency_frames(&self) -> Option<usize> {
        match self {
            Self::Bacteria(body) => Some(body.latency_samples() as usize),
            Self::Proof(body) => Some(body.latency_samples() as usize),
            // Every engine a wire value selects reports 0
            // (`ProofChamberInstance::get_latency`), so this arm publishes a
            // zero figure rather than nothing. The two answers differ: `None`
            // leaves the graph with no figure for this effect at all, while
            // `Some(0)` is a declaration the next write to the body can move
            // ([`ActiveEffect::refresh_declared_latency`]) — which is what the
            // convolution-backed engines would need if a transport for their
            // impulse responses ever made them reachable.
            Self::DutchOven(body) => Some(body.latency_samples() as usize),
            Self::Knead(_)
            | Self::TransientShaper(_)
            | Self::StockEq(_)
            | Self::StockFilter(_)
            | Self::StockGain(_)
            | Self::StockDelay(_)
            | Self::StockBitcrusher(_)
            | Self::StockModulation(_)
            | Self::Fermenter(_)
            | Self::GrandBoule(_)
            | Self::Toaster(_)
            | Self::Levain(_)
            | Self::Gluten(_)
            | Self::Crust(_)
            | Self::Grinder(_)
            | Self::Scoring(_)
            | Self::Native(_) => None,
        }
    }
    /// Apply the per-device behavior a bypass edge requires: the transient
    /// shaper restarts its detector, and a Fermenter that has just been
    /// bypassed stops publishing the telemetry window it will no longer feed.
    pub(in crate::scheduler) fn on_bypass_transition(&mut self, bypassed: bool) {
        match self {
            Self::TransientShaper(body) => body.reset(),
            Self::Fermenter(body) if bypassed => body.silence_telemetry(),
            _ => {}
        }
    }

    /// Give one preview strike or release to a Grand Boule this core is.
    pub(in crate::scheduler) fn enqueue_grand_boule_preview(
        &mut self,
        event: GrandBoulePreviewEvent,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        if let Self::GrandBoule(body) = self {
            body.enqueue_preview(event, diagnostics);
        }
    }

    /// Release every preview strike a Grand Boule this core is still holds.
    pub(in crate::scheduler) fn release_held_previews(
        &mut self,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        if let Self::GrandBoule(body) = self {
            body.release_held_previews(diagnostics);
        }
    }

    /// Whether this core is a Grinder currently holding a native model.
    pub(in crate::scheduler) fn holds_grinder_model(&self) -> bool {
        matches!(self, Self::Grinder(body) if body.has_native_model())
    }

    /// Restore the Grinder defaults a prepared model update names, answering
    /// whether this core is a Grinder at all.
    pub(in crate::scheduler) fn restore_grinder_parameter_defaults(
        &mut self,
        names: &[BuiltinParamName],
    ) -> bool {
        let Self::Grinder(body) = self else {
            return false;
        };
        for name in names.iter().filter_map(BuiltinParamName::as_str) {
            body.restore_parameter_default(name);
        }
        true
    }

    /// Swap the Grinder's native model and activate it, answering the model
    /// it displaced.
    pub(in crate::scheduler) fn replace_grinder_native_model(
        &mut self,
        model: Option<NativePreparedNam>,
    ) -> Option<NativePreparedNam> {
        let Self::Grinder(body) = self else {
            return model;
        };
        let replaced = body.swap_native_model(model);
        body.activate_native_model();
        replaced
    }

    /// Retire a stale Grinder model at registration, or activate the current
    /// one.
    pub(in crate::scheduler) fn activate_or_retire_stale_grinder_model(
        &mut self,
    ) -> Option<NativePreparedNam> {
        match self {
            Self::Grinder(body) => body.activate_or_retire_stale_model(),
            _ => None,
        }
    }
}
