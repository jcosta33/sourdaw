//! Producer writes: enqueue, coalescing, full-queue folding and live acquisition.

use super::{
    effective_sample_offset, slot_origin, PendingParameterQueue, PendingParameterSlot,
    PENDING_PARAMETER_CAPACITY, PENDING_PARAMETER_EMPTY, PENDING_PARAMETER_INITIALIZING,
    PENDING_PARAMETER_READY, PENDING_PARAMETER_WRITING,
};
use daw_plugin_host::HostParameterOrigin;
use std::sync::atomic::Ordering;

impl PendingParameterQueue {
    pub(in crate::host::native_bridge) fn enqueue(
        &self,
        param_id: u32,
        value: f64,
        sample_offset: u32,
    ) -> Result<(), ()> {
        self.enqueue_with_origin(param_id, value, sample_offset, HostParameterOrigin::Live)
    }

    pub(in crate::host::native_bridge) fn enqueue_with_origin(
        &self,
        param_id: u32,
        value: f64,
        sample_offset: u32,
        origin: HostParameterOrigin,
    ) -> Result<(), ()> {
        let value_bits = value.to_bits();
        let sequence = self.next_sequence.fetch_add(1, Ordering::Relaxed);

        if self.coalesce(param_id, sample_offset, value_bits, sequence, origin) {
            return Ok(());
        }

        for slot in &self.slots {
            if slot
                .state
                .compare_exchange(
                    PENDING_PARAMETER_EMPTY,
                    PENDING_PARAMETER_INITIALIZING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_ok()
            {
                slot.param_id.store(param_id, Ordering::Release);
                slot.value_bits.store(value_bits, Ordering::Relaxed);
                slot.sample_offset.store(sample_offset, Ordering::Relaxed);
                slot.sequence.store(sequence, Ordering::Relaxed);
                slot.origin.store(origin as u8, Ordering::Relaxed);
                slot.state.store(PENDING_PARAMETER_READY, Ordering::Release);
                return Ok(());
            }
        }

        if self.coalesce(param_id, sample_offset, value_bits, sequence, origin) {
            return Ok(());
        }

        if self.fold_into_newest_point(param_id, sample_offset, value_bits, sequence, origin) {
            return Ok(());
        }

        Err(())
    }

    /// With no slot free, fold a write into the parameter's newest published
    /// point — highest effective sample, then highest sequence — so a ramp
    /// that fills the queue still ends on its newest value instead of losing
    /// it. The point keeps the later of the two samples, so the parameter's
    /// points stay in non-decreasing order, the same law a full plugin-side
    /// value queue follows. A slot another thread holds, or one that no longer
    /// holds the parameter once claimed, is not waited for. The write is
    /// refused (`false`) when the queue holds no point of the parameter, when
    /// the parameter's newest slot is held by another thread, or when that
    /// slot was republished for another parameter by the time it is claimed.
    /// The audio-thread caller counts every refusal as an unmapped write.
    fn fold_into_newest_point(
        &self,
        param_id: u32,
        sample_offset: u32,
        value_bits: u64,
        sequence: u64,
        origin: HostParameterOrigin,
    ) -> bool {
        let late_through = self.late_through.load(Ordering::Acquire);
        let newest = self
            .slots
            .iter()
            .filter(|slot| {
                slot.state.load(Ordering::Acquire) == PENDING_PARAMETER_READY
                    && slot.param_id.load(Ordering::Relaxed) == param_id
            })
            .max_by_key(|slot| {
                (
                    effective_sample_offset(
                        slot.sample_offset.load(Ordering::Relaxed),
                        slot.sequence.load(Ordering::Relaxed),
                        late_through,
                    ),
                    slot.sequence.load(Ordering::Relaxed),
                )
            });
        let Some(slot) = newest else {
            return false;
        };
        if !Self::claim_ready(slot) {
            return false;
        }
        if slot.param_id.load(Ordering::Relaxed) != param_id {
            slot.state.store(PENDING_PARAMETER_READY, Ordering::Release);
            return false;
        }

        let held_sequence = slot.sequence.load(Ordering::Relaxed);
        if held_sequence < sequence {
            let held_offset = effective_sample_offset(
                slot.sample_offset.load(Ordering::Relaxed),
                held_sequence,
                late_through,
            );
            let new_offset = effective_sample_offset(sample_offset, sequence, late_through);
            slot.value_bits.store(value_bits, Ordering::Relaxed);
            slot.sample_offset
                .store(held_offset.max(new_offset), Ordering::Relaxed);
            slot.sequence.store(sequence, Ordering::Relaxed);
            slot.origin.store(origin as u8, Ordering::Relaxed);
        }
        slot.state.store(PENDING_PARAMETER_READY, Ordering::Release);
        true
    }

    /// Fold a write into the pending value this queue already holds for the
    /// same parameter at the same sample, if it holds one.
    ///
    /// The fold keeps the later sequence, never simply the later writer: two
    /// producers — the control path and the audio thread — take their sequence
    /// numbers before they reach a slot, so the one that arrives second is not
    /// always the one that was issued second. Overwriting unconditionally would
    /// leave the earlier write's value pending and hand the plugin a parameter
    /// value the automation had already moved past. A write the slot subsumes
    /// still counts as queued: the parameter's pending value is at least as new
    /// as the one being folded in.
    fn coalesce(
        &self,
        param_id: u32,
        sample_offset: u32,
        value_bits: u64,
        sequence: u64,
        origin: HostParameterOrigin,
    ) -> bool {
        let late_through = self.late_through.load(Ordering::Acquire);
        for slot in &self.slots {
            if slot.state.load(Ordering::Acquire) != PENDING_PARAMETER_READY {
                continue;
            }

            if slot.param_id.load(Ordering::Relaxed) != param_id {
                continue;
            }

            if Self::fold_into_ready_slot_with_origin(
                slot,
                param_id,
                sample_offset,
                value_bits,
                sequence,
                late_through,
                origin,
            ) {
                return true;
            }
        }

        false
    }

    /// Claim a published slot and fold the write into it when, read under the
    /// claim, it still holds the same parameter at the same effective sample.
    /// The unclaimed checks that chose this slot may be stale: it can have been
    /// drained and republished for another parameter or sample since, so the
    /// claim re-reads both and gives the slot back untouched on a mismatch.
    /// A slot another thread holds is skipped, never waited for.
    ///
    /// Both sides compare effective samples: a write issued before the last
    /// unserved block is late and names sample 0, whatever offset it carries.
    #[cfg(test)]
    pub(in crate::host::native_bridge) fn fold_into_ready_slot(
        slot: &PendingParameterSlot,
        param_id: u32,
        sample_offset: u32,
        value_bits: u64,
        sequence: u64,
        late_through: u64,
    ) -> bool {
        Self::fold_into_ready_slot_with_origin(
            slot,
            param_id,
            sample_offset,
            value_bits,
            sequence,
            late_through,
            HostParameterOrigin::Live,
        )
    }

    fn fold_into_ready_slot_with_origin(
        slot: &PendingParameterSlot,
        param_id: u32,
        sample_offset: u32,
        value_bits: u64,
        sequence: u64,
        late_through: u64,
        origin: HostParameterOrigin,
    ) -> bool {
        if !Self::claim_ready(slot) {
            return false;
        }

        let held_sequence = slot.sequence.load(Ordering::Relaxed);
        let same_point = slot.param_id.load(Ordering::Relaxed) == param_id
            && effective_sample_offset(
                slot.sample_offset.load(Ordering::Relaxed),
                held_sequence,
                late_through,
            ) == effective_sample_offset(sample_offset, sequence, late_through);
        if !same_point {
            slot.state.store(PENDING_PARAMETER_READY, Ordering::Release);
            return false;
        }

        if held_sequence < sequence {
            slot.value_bits.store(value_bits, Ordering::Relaxed);
            slot.sample_offset.store(sample_offset, Ordering::Relaxed);
            slot.sequence.store(sequence, Ordering::Relaxed);
            slot.origin.store(origin as u8, Ordering::Relaxed);
        }
        slot.state.store(PENDING_PARAMETER_READY, Ordering::Release);
        true
    }

    pub(in crate::host::native_bridge) fn acquire_live(
        &self,
        param_id: u32,
        value: f64,
        acquire_runtime: impl FnOnce() -> bool,
    ) -> bool {
        if !value.is_finite() {
            return false;
        }
        let mut previous = [PENDING_PARAMETER_EMPTY; PENDING_PARAMETER_CAPACITY];
        for (index, slot) in self.slots.iter().enumerate() {
            let state = slot.state.load(Ordering::Acquire);
            let claim = match state {
                PENDING_PARAMETER_EMPTY => PENDING_PARAMETER_INITIALIZING,
                PENDING_PARAMETER_READY => PENDING_PARAMETER_WRITING,
                _ => {
                    self.restore_claims(&previous, index);
                    return false;
                }
            };
            if slot
                .state
                .compare_exchange(state, claim, Ordering::Acquire, Ordering::Relaxed)
                .is_err()
            {
                self.restore_claims(&previous, index);
                return false;
            }
            previous[index] = state;
        }
        let claimed = previous;
        let reusable = |index: usize| {
            claimed[index] == PENDING_PARAMETER_EMPTY
                || (self.slots[index].param_id.load(Ordering::Relaxed) == param_id
                    && slot_origin(&self.slots[index]) == HostParameterOrigin::Scheduled)
        };
        let Some(destination) = (0..self.slots.len()).find(|&index| reusable(index)) else {
            self.restore_claims(&previous, self.slots.len());
            return false;
        };
        if !acquire_runtime() {
            self.restore_claims(&previous, self.slots.len());
            return false;
        }
        for (index, slot) in self.slots.iter().enumerate() {
            if reusable(index) {
                previous[index] = PENDING_PARAMETER_EMPTY;
            }
            if index == destination {
                slot.param_id.store(param_id, Ordering::Release);
                slot.value_bits.store(value.to_bits(), Ordering::Relaxed);
                slot.sample_offset.store(0, Ordering::Relaxed);
                slot.sequence.store(
                    self.next_sequence.fetch_add(1, Ordering::Relaxed),
                    Ordering::Relaxed,
                );
                slot.origin
                    .store(HostParameterOrigin::Live as u8, Ordering::Relaxed);
                previous[index] = PENDING_PARAMETER_READY;
            }
        }
        self.restore_claims(&previous, self.slots.len());
        true
    }

    fn restore_claims(&self, previous: &[u8; PENDING_PARAMETER_CAPACITY], count: usize) {
        for (slot, state) in self.slots.iter().zip(previous).take(count) {
            slot.state.store(*state, Ordering::Release);
        }
    }
}
