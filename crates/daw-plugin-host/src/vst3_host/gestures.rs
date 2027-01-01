use crate::traits::{signal_pending_process_refusal, HostParameterOrigin, HostParameterUpdate};
use crate::vst3_host::{SLOT_EMPTY, SLOT_READY, SLOT_WRITING};
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicU8, Ordering};
use vst3::Steinberg::Vst::{ParamID, ParamValue};

/// The most parameter gestures the host will carry from one editor pass into
/// one audio block.
///
/// A bound rather than a queue that grows, because the enqueue side is reachable
/// from a plugin's own threads and the drain side is the audio thread: neither
/// may allocate. A knob drag produces one gesture per parameter per pass — the
/// slots coalesce by parameter id — so this is a ceiling on *distinct*
/// parameters moved between two blocks, not on mouse events.
pub(crate) const MAX_PARAMETER_GESTURES: usize = 64;

/// A processor's reported value as the host accepts it: VST3 parameters are
/// normalised, so a finite value is clamped to `0..=1`. A non-finite one is
/// refused, as `performEdit` refuses one: the renderer rejects a whole batch
/// that carries one, gesture ends with it.
pub(crate) fn accepted_processor_report(value: ParamValue) -> Option<ParamValue> {
    value.is_finite().then(|| value.clamp(0.0, 1.0))
}

// ── Parameter gestures ──────────────────────────────────────────────────

pub(super) struct GestureSlot {
    param_id: AtomicU32,
    value_bits: AtomicU64,
    origin: AtomicU8,
    /// When the value was stored, from the queue's
    /// [`next_sequence`](ParameterGestureQueue::next_sequence).
    sequence: AtomicU64,
    pub(super) state: AtomicU8,
}

impl GestureSlot {
    fn new() -> Self {
        Self {
            param_id: AtomicU32::new(0),
            value_bits: AtomicU64::new(0),
            origin: AtomicU8::new(0),
            sequence: AtomicU64::new(0),
            state: AtomicU8::new(SLOT_EMPTY),
        }
    }
}

/// One slot's contents as a drain or a peek read them, before the values for
/// one parameter are coalesced.
#[derive(Clone, Copy, Default)]
struct WaitingValue {
    param_id: ParamID,
    sequence: u64,
    value: ParamValue,
    origin: HostParameterOrigin,
}

/// The editor gestures a plugin has performed that the processor has not seen.
///
/// VST3 forbids the processor and the controller from talking to each other, so
/// a value the user moved in the editor reaches the DSP only if the host carries
/// it — as a point on an `IParamValueQueue` inside the next block's
/// `inputParameterChanges`. This is where it waits in between.
///
/// One parameter can hold two slots. Producers are concurrent — plugin
/// threads, the control path and the audio thread all record — and a record
/// matches only a ready slot, so one that runs while another producer or the
/// drain holds the parameter's slot opens a second one. Preventing that would
/// take a lock or a wait. Instead every stored value carries a queue-wide
/// sequence number, and a drain or peek hands the processor only the newest
/// value per parameter.
pub(super) struct ParameterGestureQueue {
    pub(super) slots: [GestureSlot; MAX_PARAMETER_GESTURES],
    next_sequence: AtomicU64,
    /// Values meant for this queue that nothing kept.
    pub(super) dropped: AtomicU32,
}

impl ParameterGestureQueue {
    pub(super) fn new() -> Self {
        Self {
            slots: std::array::from_fn(|_| GestureSlot::new()),
            next_sequence: AtomicU64::new(0),
            dropped: AtomicU32::new(0),
        }
    }

    /// Count `lost` values and, on the first ones, ask the control path to
    /// report them. Lock-free and allocation-free.
    pub(super) fn count_dropped(&self, lost: u32) {
        if lost == 0 {
            return;
        }
        if self.dropped.fetch_add(lost, Ordering::AcqRel) == 0 {
            signal_pending_process_refusal();
        }
    }

    /// Store a value into a slot this caller holds in `SLOT_WRITING`, stamped
    /// newer than every value stored before it. The caller's `Release` store
    /// of `SLOT_READY` publishes both.
    fn store_value(&self, slot: &GestureSlot, value_bits: u64, origin: HostParameterOrigin) {
        slot.value_bits.store(value_bits, Ordering::Relaxed);
        slot.origin.store(origin as u8, Ordering::Relaxed);
        let sequence = self.next_sequence.fetch_add(1, Ordering::Relaxed);
        slot.sequence.store(sequence, Ordering::Relaxed);
    }

    /// Record one `performEdit`. A parameter already waiting is overwritten
    /// rather than queued behind itself: the processor is owed the value the
    /// user landed on, and a drag that outran the block rate would otherwise
    /// fill the queue with values nobody will ever hear.
    pub(super) fn record(&self, param_id: ParamID, value: ParamValue) {
        self.record_with_origin(param_id, value, HostParameterOrigin::Live);
    }

    pub(super) fn record_with_origin(
        &self,
        param_id: ParamID,
        value: ParamValue,
        origin: HostParameterOrigin,
    ) {
        let value_bits = value.to_bits();
        if self.overwrite_with_origin(param_id, value_bits, origin) {
            return;
        }

        for slot in &self.slots {
            if slot
                .state
                .compare_exchange(
                    SLOT_EMPTY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            slot.param_id.store(param_id, Ordering::Relaxed);
            self.store_value(slot, value_bits, origin);
            slot.state.store(SLOT_READY, Ordering::Release);
            return;
        }

        // Every slot is taken by a different parameter and the drain has not
        // run. Retry the overwrite once — a slot may have been claimed by this
        // same parameter in between — and otherwise drop the gesture, which is
        // the only option that does not allocate here.
        if !self.overwrite_with_origin(param_id, value_bits, origin) {
            self.count_dropped(1);
        }
    }

    /// Replace the value waiting for `param_id`, if one is. Only ever that
    /// parameter's: between the unclaimed match and the claim, a drain or a
    /// discard can empty the slot and a `record` reclaim it for another id.
    ///
    /// So the id is read again once the slot is held. The `Acquire` claim
    /// reads the `Release` that published `SLOT_READY` after `record` stored
    /// the id, so that second read sees the id the slot holds now, and no one
    /// relabels a slot while it is `SLOT_WRITING`. A foreign slot is published
    /// back to `SLOT_READY` untouched and the search goes on, so `record` falls
    /// through to a free slot. A slot reclaimed for this same id needs no
    /// generation counter: the overwrite then lands after that racing edit, and
    /// the processor is owed whichever of the two arrived last.
    fn overwrite_with_origin(
        &self,
        param_id: ParamID,
        value_bits: u64,
        origin: HostParameterOrigin,
    ) -> bool {
        for slot in &self.slots {
            if slot.state.load(Ordering::Acquire) != SLOT_READY
                || slot.param_id.load(Ordering::Relaxed) != param_id
            {
                continue;
            }
            #[cfg(test)]
            overwrite_seam::before_claim(self);
            if slot
                .state
                .compare_exchange(
                    SLOT_READY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            if slot.param_id.load(Ordering::Relaxed) != param_id {
                slot.state.store(SLOT_READY, Ordering::Release);
                continue;
            }
            self.store_value(slot, value_bits, origin);
            slot.state.store(SLOT_READY, Ordering::Release);
            return true;
        }
        false
    }

    /// Move every waiting gesture into `out`, one per parameter carrying the
    /// value stored last, in ascending parameter id.
    ///
    /// Ordered because `IParameterChanges` is read by index and a plugin is
    /// entitled to assume one queue per parameter: emitting the same id twice in
    /// one block, or in an order that varies between blocks, makes the automation
    /// a plugin sees depend on which slot happened to be free.
    pub(super) fn drain(&self, out: &mut [HostParameterUpdate]) -> usize {
        let mut origins = [HostParameterOrigin::Live; MAX_PARAMETER_GESTURES];
        self.drain_with_origins(out, &mut origins)
    }

    pub(super) fn drain_with_origins(
        &self,
        out: &mut [HostParameterUpdate],
        origins: &mut [HostParameterOrigin],
    ) -> usize {
        let mut taken = [WaitingValue::default(); MAX_PARAMETER_GESTURES];
        let limit = out.len().min(MAX_PARAMETER_GESTURES);
        let mut count = 0;
        for slot in &self.slots {
            if count >= limit {
                break;
            }
            if slot
                .state
                .compare_exchange(
                    SLOT_READY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            taken[count] = WaitingValue {
                param_id: slot.param_id.load(Ordering::Relaxed),
                sequence: slot.sequence.load(Ordering::Relaxed),
                value: f64::from_bits(slot.value_bits.load(Ordering::Relaxed)),
                origin: gesture_slot_origin(slot),
            };
            count += 1;
            slot.state.store(SLOT_EMPTY, Ordering::Release);
        }
        coalesce_newest(&mut taken[..count], out, origins)
    }

    /// Copy every waiting value into `out`, in ascending parameter id, and
    /// leave each one waiting. Pair with [`settle`](Self::settle) once the
    /// processor has taken them. **Control path only, under the exclusive
    /// access seam.**
    ///
    /// Read without claiming the slot: a claimed slot is invisible to a
    /// concurrent [`record`](Self::record) for the same parameter, which would
    /// then open a second slot for it. With the audio thread excluded nothing
    /// drains or re-labels a ready slot, so its id is stable while it is read,
    /// and its value is whichever one the last overwrite left.
    pub(super) fn peek(&self, out: &mut [HostParameterUpdate]) -> usize {
        let mut seen = [WaitingValue::default(); MAX_PARAMETER_GESTURES];
        let limit = out.len().min(MAX_PARAMETER_GESTURES);
        let mut count = 0;
        for slot in &self.slots {
            if count >= limit {
                break;
            }
            if slot.state.load(Ordering::Acquire) != SLOT_READY {
                continue;
            }
            seen[count] = WaitingValue {
                param_id: slot.param_id.load(Ordering::Relaxed),
                sequence: slot.sequence.load(Ordering::Acquire),
                value: f64::from_bits(slot.value_bits.load(Ordering::Acquire)),
                origin: gesture_slot_origin(slot),
            };
            count += 1;
        }
        let mut origins = [HostParameterOrigin::Live; MAX_PARAMETER_GESTURES];
        coalesce_newest(&mut seen[..count], out, &mut origins)
    }

    /// Clear what the processor was just handed for `param_id`: the slot
    /// still holding `value`, and every slot for the parameter stored before
    /// it, which that delivery superseded — left waiting, an older duplicate
    /// would reach the next block and revert the parameter. A value stored
    /// since the peek is newer and stays waiting, so it is never lost to an
    /// older delivery.
    pub(super) fn settle(&self, param_id: ParamID, value: ParamValue) {
        let Some(delivered) = self.delivered_sequence(param_id, value.to_bits()) else {
            return;
        };
        for slot in &self.slots {
            let Some(sequence) = self.claim_slot_for(slot, param_id) else {
                continue;
            };
            let next = if sequence <= delivered {
                SLOT_EMPTY
            } else {
                SLOT_READY
            };
            slot.state.store(next, Ordering::Release);
        }
    }

    /// The newest sequence among `param_id`'s waiting slots that still hold
    /// `value_bits`, or `None` when a newer value has replaced every one.
    fn delivered_sequence(&self, param_id: ParamID, value_bits: u64) -> Option<u64> {
        let mut delivered = None;
        for slot in &self.slots {
            let Some(sequence) = self.claim_slot_for(slot, param_id) else {
                continue;
            };
            if slot.value_bits.load(Ordering::Relaxed) == value_bits {
                delivered = delivered.max(Some(sequence));
            }
            slot.state.store(SLOT_READY, Ordering::Release);
        }
        delivered
    }

    /// Claim `slot` if it is waiting with a value for `param_id`, and return
    /// that value's sequence. The caller publishes the slot again. The id is
    /// read again once the slot is held, as in [`overwrite`](Self::overwrite).
    fn claim_slot_for(&self, slot: &GestureSlot, param_id: ParamID) -> Option<u64> {
        if slot.state.load(Ordering::Acquire) != SLOT_READY
            || slot.param_id.load(Ordering::Relaxed) != param_id
        {
            return None;
        }
        slot.state
            .compare_exchange(
                SLOT_READY,
                SLOT_WRITING,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .ok()?;
        if slot.param_id.load(Ordering::Relaxed) != param_id {
            slot.state.store(SLOT_READY, Ordering::Release);
            return None;
        }
        Some(slot.sequence.load(Ordering::Relaxed))
    }

    pub(super) fn discard_scheduled(&self, param_id: ParamID) -> bool {
        let mut previous = [SLOT_EMPTY; MAX_PARAMETER_GESTURES];
        for (index, slot) in self.slots.iter().enumerate() {
            let state = slot.state.load(Ordering::Acquire);
            if !matches!(state, SLOT_EMPTY | SLOT_READY)
                || slot
                    .state
                    .compare_exchange(state, SLOT_WRITING, Ordering::Acquire, Ordering::Relaxed)
                    .is_err()
            {
                for (held, old) in self.slots.iter().zip(previous).take(index) {
                    held.state.store(old, Ordering::Release);
                }
                return false;
            }
            previous[index] = state;
        }
        for (slot, old) in self.slots.iter().zip(previous) {
            let discard = old == SLOT_READY
                && slot.param_id.load(Ordering::Relaxed) == param_id
                && gesture_slot_origin(slot) == HostParameterOrigin::Scheduled;
            slot.state
                .store(if discard { SLOT_EMPTY } else { old }, Ordering::Release);
        }
        true
    }

    /// Drop every value waiting, without delivering it. Lock-free and
    /// allocation-free.
    ///
    /// A slot a concurrent [`record`](Self::record) is still writing is left
    /// alone: that edit lands after the discard, so it is newer than whatever
    /// the discard was answering and is owed to the processor.
    pub(super) fn discard_waiting(&self) {
        for slot in &self.slots {
            let _ = slot.state.compare_exchange(
                SLOT_READY,
                SLOT_EMPTY,
                Ordering::AcqRel,
                Ordering::Relaxed,
            );
        }
    }
}

/// Write the newest of `waiting`'s values for each parameter into `out`, in
/// ascending parameter id, and return how many were written.
///
/// Unstable because it is the only sort with no allocating path, and a drain
/// runs on the audio thread. Nothing is lost by it: the key includes the
/// sequence, which no two stored values share, so there are no equal keys.
fn gesture_slot_origin(slot: &GestureSlot) -> HostParameterOrigin {
    if slot.origin.load(Ordering::Relaxed) == HostParameterOrigin::Scheduled as u8 {
        HostParameterOrigin::Scheduled
    } else {
        HostParameterOrigin::Live
    }
}

fn coalesce_newest(
    waiting: &mut [WaitingValue],
    out: &mut [HostParameterUpdate],
    origins: &mut [HostParameterOrigin],
) -> usize {
    waiting.sort_unstable_by_key(|entry| (entry.param_id, entry.sequence));
    let mut count = 0;
    for (index, entry) in waiting.iter().enumerate() {
        let superseded = waiting
            .get(index + 1)
            .is_some_and(|next| next.param_id == entry.param_id);
        if superseded {
            continue;
        }
        origins[count] = entry.origin;
        out[count] = HostParameterUpdate {
            param_id: entry.param_id,
            value: entry.value,
            sample_offset: 0,
        };
        count += 1;
    }
    count
}

/// A test-only pause between [`ParameterGestureQueue::overwrite`]'s match and
/// its claim, where another thread can empty a slot and reclaim it. Armed per
/// thread and fired once, so a hook that records into the queue does not
/// re-enter itself.
#[cfg(test)]
pub(super) mod overwrite_seam {
    use super::ParameterGestureQueue;
    use std::cell::Cell;

    thread_local! {
        static BEFORE_CLAIM: Cell<Option<fn(&ParameterGestureQueue)>> = const { Cell::new(None) };
    }

    pub(in crate::vst3_host) fn arm(hook: fn(&ParameterGestureQueue)) {
        BEFORE_CLAIM.with(|armed| armed.set(Some(hook)));
    }

    pub(super) fn before_claim(queue: &ParameterGestureQueue) {
        if let Some(hook) = BEFORE_CLAIM.with(Cell::take) {
            hook(queue);
        }
    }
}
