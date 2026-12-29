//! Effect construction, placement, latency and dry-line lifecycle.

use crate::midi::live_controllers::LiveControllers;
use crate::midi::note_store::MidiNoteStore;
use crate::midi::note_store::NoteAddressSet;
use crate::midi::stored_pedals::StoredPedals;
use crate::midi_fx::MidiEventBuffer;
use crate::midi_fx::MidiFxChain;
use crate::midi_fx::ProbabilityEvaluator;
use crate::pdc::CompensationDelay;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::retirement::drop_safely;
use crate::timeline::DeviceParamQueue;

impl ActiveEffect {
    pub(in crate::scheduler) fn reclaim(self) {
        let Self { instance, .. } = self;
        drop_safely(instance);
    }

    pub(in crate::scheduler) fn new(id: usize, instance: PluginCore) -> Self {
        Self::with_placement(id, instance, EffectPlacement::MasterChain)
    }

    /// An effect placed somewhere other than the master chain, but still homed
    /// there: a built-in the graph registers detached is the engine's own, and
    /// the master chain is where it belongs once no strip holds it. That is a
    /// registration rule, not one this constructor enforces: `add_builtin_effect`
    /// homes an instrument body detached instead (see [`Self::detached`]),
    /// because the master chain runs effects only, and a refusal builds its
    /// retirement carrier through here with whatever body it carried.
    pub(in crate::scheduler) fn with_placement(
        id: usize,
        instance: PluginCore,
        placement: EffectPlacement,
    ) -> Self {
        Self::homed(id, instance, placement, EffectPlacement::MasterChain)
    }

    /// An effect that runs nowhere until a chain claims it, and runs nowhere
    /// again once one releases it — the registration a hosted plugin gets, for
    /// the reason on [`Self::home`].
    pub(in crate::scheduler) fn detached(id: usize, instance: PluginCore) -> Self {
        Self::homed(
            id,
            instance,
            EffectPlacement::Detached,
            EffectPlacement::Detached,
        )
    }

    pub(in crate::scheduler) fn homed(
        id: usize,
        instance: PluginCore,
        placement: EffectPlacement,
        home: EffectPlacement,
    ) -> Self {
        let channel_agnostic_pedals = instance
            .builtin_type()
            .is_some_and(BuiltinEffectType::takes_stored_controllers);
        Self {
            id,
            instance,
            bypassed: false,
            latency_frames: 0,
            dry_delay: None,
            input_hold: None,
            probability_evaluator: ProbabilityEvaluator,
            midi_fx: MidiFxChain::new(),
            pending_midi: MidiEventBuffer::new(),
            spared_midi_prefix: 0,
            midi_notes: None,
            sounding: NoteAddressSet::default(),
            live_sounding: NoteAddressSet::default(),
            stripped: NoteAddressSet::default(),
            owed_releases: None,
            owed_by_transport_edge: false,
            stored_pedals: StoredPedals::default()
                .with_channel_agnostic_pedals(channel_agnostic_pedals),
            deferred_chases: MidiEventBuffer::new(),
            live_controllers: LiveControllers::default(),
            placement,
            home,
            pending_params: DeviceParamQueue::new(),
        }
    }

    /// Install the note store the registering command shipped.
    ///
    /// Taken as a step of its own so every refusal path can build the effect
    /// holding the store and hand the whole of it to the retirement channel:
    /// a store dropped where the registration was refused would be a free on
    /// the callback.
    pub(in crate::scheduler) fn holding_midi_notes(
        mut self,
        store: Option<Box<MidiNoteStore>>,
    ) -> Self {
        self.midi_notes = store;
        self
    }

    /// Take a newly declared latency and the line the control thread built
    /// for it, and hand back the line left over for retirement.
    ///
    /// The line a device already runs is re-aimed rather than replaced. Every
    /// dry line is built at the ceiling, so the ring the device is running
    /// holds any figure this command can name, and it holds the audio the
    /// chain has been feeding it: re-aiming is a read-offset jump like the one
    /// every route line takes at a recompensation. Installing the fresh ring
    /// instead would hand the next bypassed pass a hold's worth of silence,
    /// every time a plugin moved its reported latency.
    ///
    /// A hold reaching back past the line's history is the exception, and the
    /// line itself owns it: a detachment restarts the ring, so the slots
    /// further back than that restart still hold the audio of the strip the
    /// device left, and deepening the hold onto them would replay exactly that
    /// difference on the first bypassed pass after some chain takes the device
    /// again. What decides it is the history fed since the last restart, not
    /// where the device sits when the figure arrives: a device re-placed and
    /// then deepened before its new chain has fed it that far owes the same
    /// silence a still-detached one does.
    ///
    /// The control thread cannot see which of the two cases it is in, so for a
    /// device whose latency stands through its own bypass it ships a line
    /// whenever the figure is non-zero, and the spare leaves over the
    /// retirement route. A body whose figure follows its own bypass is shipped
    /// none at any figure, having no pass on which one could be read
    /// ([`Self::dry_delay`]). Nothing here allocates or frees (ADR 0020), and a
    /// restart costs the newly declared latency rather than the ring.
    pub(in crate::scheduler) fn aim_dry_line(
        &mut self,
        latency_frames: usize,
        shipped: Option<Box<CompensationDelay>>,
    ) -> Option<Box<CompensationDelay>> {
        self.latency_frames = latency_frames;
        match self.dry_delay.as_mut() {
            Some(line) if latency_frames > 0 => {
                line.set_delay(latency_frames);
                shipped
            }
            // A device that declares nothing runs no line at all, and one that
            // has none takes the line it was shipped. Either way what the slot
            // held leaves rather than being dropped here.
            _ => std::mem::replace(&mut self.dry_delay, shipped),
        }
    }

    /// Re-read a body that reports its own latency, and answer whether the
    /// figure moved.
    ///
    /// The audio-thread half of the declaration [`Self::aim_dry_line`] opened
    /// control-side. A Bacteria's figure follows the parameters it is written
    /// with — the oversampling factor, the distortion mode, the codec's
    /// threshold, the spectral flag, the routing law — and a Proof's follows its
    /// limiter's look-ahead, so a write that lands on the callback is the only
    /// place the change can be seen, and the graph stays aimed at the previous
    /// figure until something says so. Called after every successful write to a
    /// built-in body, at both write sites, and after a bypass lands; the caller
    /// ORs the answer into `pdc_dirty`, so `update_graph` re-aims every route
    /// meeting this strip on the next block rather than at the next Stop/Play.
    ///
    /// Which bodies those are is read off
    /// [`PluginCore::declared_latency_frames`] rather than matched again here.
    /// That is the arm the mapper publishes the opening figure from, so one body
    /// cannot be declared at registration and left unrefreshed afterwards —
    /// which is exactly a strip aimed for the rest of the session at the figure
    /// its record opened with.
    ///
    /// There is no dry line to re-aim. Such a body is registered holding none
    /// ([`Self::dry_delay`]), because the one pass a dry line is read on is the
    /// bypassed pass and that is the pass this body declares 0 on. So this
    /// writes the declared figure and nothing else, and nothing here allocates
    /// or frees (ADR 0020), which is what makes it callable from the callback
    /// at all.
    ///
    /// A bypassed body declares nothing. The declared figure is what the
    /// strip's signal is really delayed by, and a bypassed body delays nothing
    /// on either carrier: this one runs the bypassed pass, where the chain
    /// hands the block on rather than through the engine, and its web twin
    /// (`BacteriaEngine::process_block`, `crates/daw-dsp/src/bacteria/engine.rs`;
    /// `ProofChain::process`, `crates/daw-dsp/src/proof/chain.rs`) passes a
    /// bypassed block through untouched too. So bypass is read here as well as
    /// the parameters, and [`Self::bypassed`] must already hold the state being
    /// declared for whenever this is called.
    ///
    /// Every other core answers `false` without touching anything. A hosted
    /// plugin's figure is republished by its host over
    /// [`GraphCommand::SetEffectLatency`], and a built-in that declares nothing
    /// has nothing to re-read.
    pub(in crate::scheduler) fn refresh_declared_latency(&mut self) -> bool {
        let Some(reported) = self.instance.declared_latency_frames() else {
            return false;
        };
        let declared = if self.bypassed { 0 } else { reported };
        if declared == self.latency_frames {
            return false;
        }
        self.latency_frames = declared;
        true
    }

    /// Take the input hold the splice that placed this device shipped, and
    /// hand back the line left over for retirement.
    ///
    /// The shipped line is installed rather than re-aimed, which is the
    /// opposite of what [`Self::aim_dry_line`] does with a dry line, because
    /// the two lines are current at different moments. A dry line is fed on
    /// every block the chain visits its device, so the ring the device runs
    /// holds audio worth keeping. An input hold is written only while a chain
    /// holds the device: a splice is a device arriving on a strip, with
    /// nothing behind it but whatever some earlier strip put there, so the
    /// fresh silent ring is the one that owes no replay. An effect ships no
    /// line, so splicing a device back in as one retires the hold it ran as a
    /// generator instead of leaving a line nothing feeds.
    pub(in crate::scheduler) fn take_input_hold(
        &mut self,
        shipped: Option<Box<CompensationDelay>>,
    ) -> Option<Box<CompensationDelay>> {
        std::mem::replace(&mut self.input_hold, shipped)
    }

    /// Whether no path in this callback runs this effect at all.
    ///
    /// A detached effect is skipped by the master chain and reached by no
    /// strip chain, so no path hands it a block.
    #[inline]
    pub(in crate::scheduler) fn runs_nowhere(&self) -> bool {
        self.placement == EffectPlacement::Detached
    }

    /// Whether the callback hands this effect a block that nothing will hear —
    /// a body that must render every callback to drain its own command surface
    /// ([`NativePlugin::runs_while_detached`]), into scratch
    /// [`AudioScheduler::process_block`] discards.
    ///
    /// Two states put such a body there, and the drain is owed in both: no
    /// chain runs it at all, or a chain holds it with its bypass on, which
    /// makes every chain skip its pass exactly as a detachment does. The
    /// answer is therefore the negation of "some chain will run this device
    /// this callback", which is what keeps the two passes exclusive: a body
    /// this returns true for is run here and nowhere else, and one it returns
    /// false for is run by its chain and not here.
    #[inline]
    pub(in crate::scheduler) fn runs_discarded(&self) -> bool {
        (self.runs_nowhere() || self.bypassed) && self.instance.runs_while_detached()
    }

    /// Whether nothing will hand this effect a block on this callback.
    ///
    /// Either it runs nowhere, or it is bypassed — every chain skips a
    /// bypassed device rather than processing it. Work queued for a body no
    /// block reaches has no drain, so it is discarded rather than banked.
    ///
    /// A body that [`Self::runs_discarded`] is the one exception, and it is one
    /// because the premise above is false for it: the discard pass hands it
    /// this callback's block, so its queued MIDI is read rather than stranded
    /// and every law stated on this gate — the paired queue-and-track of
    /// [`Self::enqueue_midi`], the releases [`Self::release_sounding_notes`]
    /// spends, the stamps [`AudioScheduler::apply_due_device_params`] lands —
    /// holds for it on the same terms as for a device on a chain. Discarding
    /// its work instead would strand the note-offs against the keys its own
    /// ring has already sounded.
    #[inline]
    pub(in crate::scheduler) fn receives_no_block(&self) -> bool {
        if self.runs_discarded() {
            return false;
        }
        self.bypassed || self.runs_nowhere()
    }

    /// Discard the queued MIDI unread. The instrument never received the live
    /// pedal moves and bends the queue carried, so the lifts and the latest
    /// bend it swallowed are owed as refused ones are
    /// ([`StoredPedals::forget_queued_live`]).
    #[inline]
    pub(in crate::scheduler) fn discard_pending_midi(&mut self) {
        self.pending_midi.clear();
        self.spared_midi_prefix = 0;
        self.stored_pedals.forget_queued_live();
        self.live_controllers.forget_queued_live();
    }
}
