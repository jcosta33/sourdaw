use super::wire::{MAX_IMMEDIATE_DEVICE_PARAMETERS, MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH};
use crate::commands::graph_refusals::{GraphRefusal, QueueCapacityRefusal};
use daw_engine::scheduler::GraphProgressSnapshot;
use daw_engine::timeline::{
    AutomationTarget, AutomationWrite, DeviceParamTarget, RampShape, AUTOMATION_QUEUE_CAPACITY,
    DEVICE_PARAM_QUEUE_CAPACITY,
};
use std::collections::HashMap;

/// How many seams must close after a stamp is known queued before a *whole*
/// pass is proven to have run with it there.
///
/// One is not enough: the seam that closes first ends the pass the stamp was
/// admitted into, and the playhead may already have been past the stamp when
/// the batch drained, so that pass proves nothing about it. The pass between
/// the first and second seam is the earliest one that ran from the region's
/// start with the stamp already queued.
pub(in crate::commands::graph) const SEAMS_PROVING_A_WHOLE_PASS: u64 = 2;

/// Whether the engine's progress echo proves one queued write has left its
/// fixed engine queue.
///
/// Nothing is released on a count, always on a per-stamp proof, because a stamp
/// the ledger's own mirrored cancellations already removed must not release a
/// second slot. Two proofs exist, and both first require the write's admitting
/// fenced batch to be at or behind the echoed batch horizon — until then the
/// engine has not even been handed it.
///
/// **The playhead.** A stamp strictly before the echoed playhead is popped
/// ([`GraphProgressSnapshot`]'s happens-before). Strictly — a stamp at the
/// playhead itself is due in the block that has not run. Both queue kinds pop
/// by that law every rendered block, playing or stopped: `RampedParam` frees a
/// slot when the walk reaches a write's start frame, `DeviceParamQueue` pops
/// everything due within the block.
///
/// **The seam.** A loop pins the playhead below the region's end forever, so
/// the first proof alone would leave every stamp in the region charged for the
/// life of the session and a looping musician's parameter edits would exhaust
/// the admission budget. The seam proof replaces the playhead's monotonicity
/// with the wrap counter's: `last_wrap_frame` is the frame the pass ending at
/// seam `loop_wraps` walked to, so every write queued *before that pass began*
/// and stamped below it was consumed by it. `landed_wraps` anchors "before":
/// it is the wrap count on the first echo that proved the batch drained, which
/// is an echo at which the write was certainly on the queue, and
/// [`SEAMS_PROVING_A_WHOLE_PASS`] seams after it is the earliest point a whole
/// pass has run since.
///
/// Neither proof can release a stamp the audio thread might still consume, and
/// neither depends on how often the echo is sampled: sampling less often only
/// delays a release.
pub(in crate::commands::graph) fn proven_popped(
    progress: GraphProgressSnapshot,
    admitted_batch: u64,
    at_frame: u64,
    landed_wraps: &mut Option<u64>,
) -> bool {
    if admitted_batch > progress.batches_applied {
        return false;
    }
    if at_frame < progress.playhead_frame {
        return true;
    }
    let anchor = *landed_wraps.get_or_insert(progress.loop_wraps);
    progress.loop_wraps.saturating_sub(anchor) >= SEAMS_PROVING_A_WHOLE_PASS
        && at_frame < progress.last_wrap_frame
}

// ── Validation and mapping ─────────────────────────────────────────────────

/// One write the ledger believes a queue still holds: the stamp it starts at
/// (what a locate's `cancel_from` filters on and what the progress echo's
/// landed proof compares against), the frame it lands at (what a replace's
/// `cancel_stale` filters on), and the fenced batch that admitted it (what
/// the echo's batch horizon compares against). A step lands at its own stamp.
#[derive(Clone, Copy, Debug)]
pub(in crate::commands::graph) struct PendingStamp {
    pub(in crate::commands::graph) at_frame: u64,
    pub(in crate::commands::graph) lands_at: u64,
    pub(in crate::commands::graph) admitted_batch: u64,
    /// The wrap count on the first echo that proved this stamp's batch drained
    /// — the anchor the loop half of the release proof counts passes from. See
    /// [`proven_popped`].
    pub(in crate::commands::graph) landed_wraps: Option<u64>,
}

/// One device-parameter change the ledger believes a device's pending window
/// still holds. A parameter Hold cancels its own old tail; locate still leaves
/// device queues alone. Other stamps leave only on proven progress.
#[derive(Clone, Copy, Debug)]
pub(in crate::commands::graph) struct DeviceParamStamp {
    pub(in crate::commands::graph) param: DeviceParamTarget,
    pub(in crate::commands::graph) at_frame: u64,
    pub(in crate::commands::graph) admitted_batch: u64,
    /// As [`PendingStamp::landed_wraps`].
    pub(in crate::commands::graph) landed_wraps: Option<u64>,
}

/// Control-side ledger of what accepted batches queue on the engine's fixed
/// per-parameter queues.
///
/// `RampedParam` holds [`AUTOMATION_QUEUE_CAPACITY`] pending writes and a
/// [`DeviceParamQueue`] holds [`DEVICE_PARAM_QUEUE_CAPACITY`]; a write past
/// either is dropped render-side with only a diagnostics counter, because the
/// audio thread cannot grow a queue. This module's law is refuse-don't-drop,
/// so the batch that would overflow a queue refuses here, whole, before
/// anything is pushed. The ledger follows the queue's own semantics: an
/// `Append` occupies a slot; a `Replace` or `Hold` first drops what the
/// queue's stamp law calls stale — every queued change whose event time (a
/// ramp's landing frame, a step's own frame) sits at or after the new
/// change's start (`RampedParam::cancel_stale`) — and then occupies one; a
/// locate drops every queued change stamped at or past the target
/// (`RampedParam::cancel_from`, mirrored by [`Self::apply_seek`]).
///
/// The ledger is seeded from the registry's carried state and written back
/// on success, so it models the queues *across* batches, not one batch
/// against an empty engine. Landed writes leave it through
/// [`GraphRegistry::release_landed`](super::registry::GraphRegistry::release_landed) —
/// the engine's progress echo, applied at admission before the seed — so between
/// echoes it is deliberately conservative: over-refusal is possible, silent
/// render-side drops are not.
///
/// [`DeviceParamQueue`]: daw_engine::timeline::DeviceParamQueue
#[derive(Default)]
pub(in crate::commands::graph) struct QueueBudgets {
    /// Per target, the stamps of every write the ledger believes is queued.
    pub(in crate::commands::graph) automation: HashMap<AutomationTarget, Vec<PendingStamp>>,
    pub(in crate::commands::graph) has_admitted_ramp: bool,
    /// Per native effect id, the stamps of every pending device change.
    pub(in crate::commands::graph) device_params: HashMap<usize, Vec<DeviceParamStamp>>,
    /// The fence number the batch being charged will carry when the engine
    /// drains it — what [`GraphRegistry::release_landed`](super::registry::GraphRegistry::release_landed)
    /// later holds each stamp's proof against.
    pub(in crate::commands::graph) charging_batch: u64,
    /// Immediate device-parameter keys charged so far by every
    /// `SetDeviceParameters` record this batch has mapped. Unlike the two
    /// queue ledgers above, this counts only within one batch — it starts at
    /// zero on every [`Self::seeded_from_ledgers`] rather than carrying state
    /// across batches, because the cost it bounds (ring size for the batch
    /// being built) resets with the batch, not with the engine's queues.
    pub(in crate::commands::graph) immediate_device_parameters: usize,
}

impl QueueBudgets {
    pub(in crate::commands::graph) fn seeded_from_ledgers(
        automation: &HashMap<AutomationTarget, Vec<PendingStamp>>,
        has_admitted_ramp: bool,
        device_params: &HashMap<usize, Vec<DeviceParamStamp>>,
        batches_sent: u64,
    ) -> Self {
        Self {
            automation: automation.clone(),
            has_admitted_ramp,
            device_params: device_params.clone(),
            charging_batch: batches_sent + 1,
            immediate_device_parameters: 0,
        }
    }

    /// Charges one immediate parameter record's key count against both the
    /// per-record ceiling and the running total for the whole batch, before
    /// any of the record's keys are resolved. A refusal here leaves this
    /// record's ops unpushed — the caller (`map_command`) returns before
    /// building any — and `map_batch` refuses the whole batch on any
    /// record's refusal, so nothing built for an earlier record in the same
    /// batch is ever applied either.
    pub(in crate::commands::graph) fn charge_immediate_device_parameters(
        &mut self,
        record_len: usize,
    ) -> Result<(), GraphRefusal> {
        if record_len > MAX_IMMEDIATE_DEVICE_PARAMETERS {
            return Err(GraphRefusal::RecordParameterCeiling {
                parameters: record_len,
            });
        }
        self.charge_immediate_device_parameter_batch(record_len)
    }

    pub(in crate::commands::graph) fn charge_immediate_device_parameter_batch(
        &mut self,
        record_len: usize,
    ) -> Result<(), GraphRefusal> {
        let running_total = self.immediate_device_parameters + record_len;
        if running_total > MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH {
            return Err(GraphRefusal::BatchParameterCeiling {
                parameters: running_total,
            });
        }
        self.immediate_device_parameters = running_total;
        Ok(())
    }

    pub(in crate::commands::graph) fn charge_automation(
        &mut self,
        target: AutomationTarget,
        write: &AutomationWrite,
    ) -> Result<(), QueueCapacityRefusal> {
        let queued = self.automation.entry(target).or_default();
        let (start, lands_at) = write_frames(write);
        if !matches!(write, AutomationWrite::Append(_)) {
            queued.retain(|pending| pending.lands_at < start);
        }
        if queued.len() == AUTOMATION_QUEUE_CAPACITY {
            return Err(QueueCapacityRefusal::Automation);
        }
        if lands_at > start
            && matches!(
                write,
                AutomationWrite::Append(event) | AutomationWrite::Replace(event)
                    if !matches!(event.shape, RampShape::Step)
            )
        {
            self.has_admitted_ramp = true;
        }
        queued.push(PendingStamp {
            at_frame: start,
            lands_at,
            admitted_batch: self.charging_batch,
            landed_wraps: None,
        });
        Ok(())
    }

    pub(in crate::commands::graph) fn hold_device_param(
        &mut self,
        effect_id: usize,
        param: DeviceParamTarget,
        at_frame: u64,
    ) {
        if let Some(queued) = self.device_params.get_mut(&effect_id) {
            queued.retain(|stamp| stamp.param != param || stamp.at_frame < at_frame);
        }
    }

    pub(in crate::commands::graph) fn charge_device_param(
        &mut self,
        effect_id: usize,
        param: DeviceParamTarget,
        at_frame: u64,
    ) -> Result<(), QueueCapacityRefusal> {
        let queued = self.device_params.entry(effect_id).or_default();
        if queued.len() == DEVICE_PARAM_QUEUE_CAPACITY {
            return Err(QueueCapacityRefusal::DeviceParam);
        }
        queued.push(DeviceParamStamp {
            param,
            at_frame,
            admitted_batch: self.charging_batch,
            landed_wraps: None,
        });
        Ok(())
    }

    /// Mirror of the engine's locate law: a seek drops every queued write
    /// stamped at or past the target frame, so the ledger releases the same
    /// slots. A device-param Hold is separate from locate, so those depths
    /// deliberately stay until explicit Hold or proven playback progress.
    pub(in crate::commands::graph) fn apply_seek(&mut self, frame: u64) {
        for queued in self.automation.values_mut() {
            queued.retain(|pending| pending.at_frame < frame);
        }
    }
}

/// The frame a write starts at and the frame it lands on — a ramp's start and
/// its landing, a step's or a hold's own stamp for both, because both land
/// instantly.
pub(in crate::commands::graph) fn write_frames(write: &AutomationWrite) -> (u64, u64) {
    match write {
        AutomationWrite::Append(event) | AutomationWrite::Replace(event) => (
            event.at_frame,
            event
                .at_frame
                .saturating_add(u64::from(event.duration_frames)),
        ),
        AutomationWrite::Hold { at_frame } => (*at_frame, *at_frame),
    }
}
