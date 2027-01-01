//! Effect-table classification for the graph command protocol.

use crate::scheduler::commands::protocol::GraphCommand;

impl GraphCommand {
    /// How this command changes the population of the scheduler's one effect
    /// table, `AudioScheduler::effects`.
    ///
    /// That table is shared. Graph devices, engine-owned CLAP instances and
    /// the crumbs capture slot all take their slots from it — the id space is
    /// partitioned precisely because they do — so no single producer's own
    /// bookkeeping is a count of it, and a ceiling built on one of them bounds
    /// a strict subset of what the callback holds. This is the one
    /// classification the control side's ledger reads
    /// ([`crate::EngineHandle::registered_effect_count`]).
    ///
    /// The match carries no wildcard arm on purpose. A command that registers
    /// or retires an effect does not compile until its effect on the table is
    /// stated here, which is what keeps the ledger complete rather than a
    /// count of whichever producers someone remembered.
    ///
    /// Every retirement is classified `-1`, and every retirement is
    /// conditional on the callback finding its target: `RemovePlugin` frees
    /// nothing for an id the table does not
    /// hold, and the two `*Retired` variants free nothing when the strip they
    /// name does not hold the effect they name. The classification is exact
    /// under two control-side preconditions, one per direction of drift.
    ///
    /// A retirement is only ever sent for a target the sender has already
    /// resolved against the project it holds. A violated precondition drifts
    /// in the dangerous direction: the ledger drops to N-1 while the table
    /// stays at N, so it *grants* headroom that does not exist and the next
    /// registration is admitted control-side and then refused silently on the
    /// callback, which is the failure this ledger exists to remove.
    ///
    /// A registration, in the other direction, can be refused by the callback
    /// itself: an id colliding with a slot the table already holds never takes
    /// one, while the ledger counted it as it crossed the ring — N+1 against
    /// the table's N. That drift is the safe one, over-refusing rather than
    /// granting headroom, and practically unreachable while ids are allocated
    /// monotonically without reuse; it is also reconciled rather than
    /// permanent. [`crate::EngineHandle::midi_rt_diagnostics_snapshot`]
    /// returns the refused slots by diffing the callback's cumulative
    /// collision count, so the over-count exists only between the refusal and
    /// the next observation.
    ///
    /// Exhaustiveness forces an author to write an arm, not to write the right
    /// one, so it is not what keeps this classification honest. That is
    /// `crate::engine_handle::tests::effects_table::the_ledger_matches_the_scheduler_effect_table_it_counts`,
    /// which drives a mixed stream through a real scheduler and asserts the
    /// table's length against the ledger.
    pub(crate) fn effect_table_delta(&self) -> isize {
        match self {
            Self::AddEffect(..)
            | Self::AddDetachedEffect(..)
            | Self::AddPlugin(..)
            | Self::AddHostedPlugin(..) => 1,
            Self::RemovePlugin(..)
            | Self::RemoveTrackDeviceRetired { .. }
            | Self::RemoveBusDeviceRetired { .. } => -1,
            // `RemoveTrack`, `RemoveBus`, `RemoveTrackDevice` and
            // `RemoveBusDevice` leave the effect registered — detached, or
            // back on the master chain — so none of them frees a slot.
            Self::SetParam(..)
            | Self::SetGrinderModel { .. }
            | Self::SetBypass(..)
            | Self::ClearModAssignments(..)
            | Self::AddModAssignment { .. }
            | Self::SetEffectLatency { .. }
            | Self::SendMidiNote(..)
            | Self::ChaseMidi(..)
            | Self::ReleaseLiveHolds { .. }
            | Self::SendGrandBoulePreview(..)
            | Self::SendMidiControl(..)
            | Self::ScheduleMidiNotes { .. }
            | Self::ClearMidiNotes { .. }
            | Self::AddMidiFx(..)
            | Self::RemoveMidiFx(..)
            | Self::SetMidiFxParam(..)
            | Self::SetTransport(..)
            | Self::SetTransportPlayback { .. }
            | Self::SetTransportMaps(..)
            | Self::InstallTransportMaps { .. }
            | Self::SetLoopRegion(..)
            | Self::SetMonitorShadow(..)
            | Self::BeginBatch { .. }
            | Self::SwapCommandChannel { .. }
            | Self::AddTrack(..)
            | Self::RemoveTrack(..)
            | Self::SetTrackOutput(..)
            | Self::SetDetectorRoute(..)
            | Self::SetClapAuxReturns(..)
            | Self::SetTrackInputMonitoring(..)
            | Self::ReleaseTrackInputCarrier(..)
            | Self::SetTrackMute(..)
            | Self::SetTrackPanLawBypass(..)
            | Self::SetTrackSoloGate(..)
            | Self::SetTrackDirectOutputMute(..)
            | Self::SetTrackSolo(..)
            | Self::SetTrackSoloSafe(..)
            | Self::SetTrackVca(..)
            | Self::InsertTrackDevice { .. }
            | Self::RemoveTrackDevice { .. }
            | Self::InsertBusDevice { .. }
            | Self::RemoveBusDevice { .. }
            | Self::AddSend { .. }
            | Self::SetSendSoloGate { .. }
            | Self::RemoveSend { .. }
            | Self::AddBusSend { .. }
            | Self::SetBusSendSoloGate { .. }
            | Self::RemoveBusSend { .. }
            | Self::AddBus(..)
            | Self::RemoveBus(..)
            | Self::SetBusOutput(..)
            | Self::SetBusMute(..)
            | Self::SetBusSoloGate(..)
            | Self::SetBusDirectOutputMute(..)
            | Self::SetBusSolo(..)
            | Self::SetBusSoloSafe(..)
            | Self::SetBusVca(..)
            | Self::AddVca(..)
            | Self::RemoveVca(..)
            | Self::SetVcaGain(..)
            | Self::SetVcaMute(..)
            | Self::SetVcaSolo(..)
            | Self::AddClip(..)
            | Self::RemoveClip(..)
            | Self::SetClipPlacement(..)
            | Self::SetClipPlayback(..)
            | Self::SeekFrames(..)
            | Self::AutomateParam { .. }
            | Self::SetMasterGain { .. }
            | Self::SetPanLaw { .. }
            | Self::AutomateDeviceParam { .. }
            | Self::HoldDeviceParam { .. }
            | Self::HostedParameterTouch { .. }
            // The input bus addresses effects the table already holds; it
            // takes no slot of its own.
            | Self::RegisterCaptureConsumer(..)
            | Self::UnregisterCaptureConsumer(..) => 0,
        }
    }

    /// Whether applying this command changes what the graph's plugin delay
    /// compensation is computed from: a declared latency, a chain's contents,
    /// a strip's existence, or a route.
    ///
    /// The match carries no wildcard for the same reason
    /// [`Self::effect_table_delta`] carries none: a command that moves the
    /// graph's alignment and does not say so leaves every summing point aimed
    /// at the previous topology, and the mix is early or late until some
    /// unrelated command happens to dirty it.
    ///
    /// Bypass is deliberately absent. A hosted plugin and a line-carrying
    /// built-in keep their latency through bypass and run the dry line in the
    /// device's place, so the alignment is unchanged — and re-aiming every
    /// delay on an A/B would put a discontinuity in the mix exactly where an
    /// engineer is listening for one. A body the engine reads its own figure
    /// off declares 0 instead ([`ActiveEffect::refresh_declared_latency`]), and
    /// it is that moved declaration that dirties the pass; the bypass itself
    /// still does not.
    pub(crate) const fn dirties_compensation(&self) -> bool {
        match self {
            // The declared figure itself, and the chain memberships and routes
            // the arrivals are summed along.
            Self::SetEffectLatency { .. }
            | Self::AddTrack(..)
            | Self::RemoveTrack(..)
            | Self::SetTrackOutput(..)
            | Self::InsertTrackDevice { .. }
            | Self::RemoveTrackDevice { .. }
            | Self::RemoveTrackDeviceRetired { .. }
            | Self::InsertBusDevice { .. }
            | Self::RemoveBusDevice { .. }
            | Self::RemoveBusDeviceRetired { .. }
            | Self::AddSend { .. }
            | Self::RemoveSend { .. }
            | Self::AddBusSend { .. }
            | Self::RemoveBusSend { .. }
            | Self::AddBus(..)
            | Self::RemoveBus(..)
            | Self::SetBusOutput(..)
            | Self::SetClapAuxReturns(..)
            | Self::SetTrackInputMonitoring(..)
            | Self::ReleaseTrackInputCarrier(..) => true,
            // An effect leaving the table stops contributing its latency to
            // whatever chain still lists it, so its departure moves arrivals
            // exactly as taking it out of the chain would.
            Self::RemovePlugin(..) => true,
            // A registration always arrives at zero declared latency — the
            // latency is stated afterwards, by `SetEffectLatency` — so no
            // arrival can move on the block that installs one.
            Self::AddEffect(..)
            | Self::AddDetachedEffect(..)
            | Self::AddPlugin(..)
            | Self::AddHostedPlugin(..)
            | Self::SetParam(..)
            | Self::SetGrinderModel { .. }
            | Self::SetBypass(..)
            | Self::ClearModAssignments(..)
            | Self::AddModAssignment { .. }
            | Self::SendMidiNote(..)
            | Self::ChaseMidi(..)
            | Self::ReleaseLiveHolds { .. }
            | Self::SendGrandBoulePreview(..)
            | Self::SendMidiControl(..)
            | Self::ScheduleMidiNotes { .. }
            | Self::ClearMidiNotes { .. }
            | Self::AddMidiFx(..)
            | Self::RemoveMidiFx(..)
            | Self::SetMidiFxParam(..)
            | Self::SetTransport(..)
            | Self::SetTransportPlayback { .. }
            | Self::SetTransportMaps(..)
            | Self::InstallTransportMaps { .. }
            | Self::SetLoopRegion(..)
            | Self::SetMonitorShadow(..)
            | Self::BeginBatch { .. }
            | Self::SwapCommandChannel { .. }
            | Self::SetDetectorRoute(..)
            | Self::SetTrackMute(..)
            | Self::SetTrackPanLawBypass(..)
            | Self::SetTrackSoloGate(..)
            | Self::SetTrackDirectOutputMute(..)
            | Self::SetTrackSolo(..)
            | Self::SetTrackSoloSafe(..)
            | Self::SetTrackVca(..)
            | Self::SetSendSoloGate { .. }
            | Self::SetBusSendSoloGate { .. }
            | Self::SetBusMute(..)
            | Self::SetBusSoloGate(..)
            | Self::SetBusDirectOutputMute(..)
            | Self::SetBusSolo(..)
            | Self::SetBusSoloSafe(..)
            | Self::SetBusVca(..)
            | Self::AddVca(..)
            | Self::RemoveVca(..)
            | Self::SetVcaGain(..)
            | Self::SetVcaMute(..)
            | Self::SetVcaSolo(..)
            | Self::AddClip(..)
            | Self::RemoveClip(..)
            | Self::SetClipPlacement(..)
            | Self::SetClipPlayback(..)
            | Self::SeekFrames(..)
            | Self::AutomateParam { .. }
            | Self::SetMasterGain { .. }
            | Self::SetPanLaw { .. }
            | Self::AutomateDeviceParam { .. }
            | Self::HoldDeviceParam { .. }
            | Self::HostedParameterTouch { .. }
            | Self::RegisterCaptureConsumer(..)
            | Self::UnregisterCaptureConsumer(..) => false,
        }
    }
}
