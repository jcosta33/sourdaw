//! Audio-thread drain ordering and unserved-block lateness marking.

use super::{
    effective_sample_offset, slot_origin, PendingParameterQueue, PendingParameterUpdate,
    PENDING_PARAMETER_CAPACITY, PENDING_PARAMETER_EMPTY, PENDING_PARAMETER_READY,
    PENDING_PARAMETER_WRITING,
};
use daw_plugin_host::HostParameterOrigin;
use std::sync::atomic::Ordering;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct PendingParameterDrainEntry {
    update: PendingParameterUpdate,
    origin: HostParameterOrigin,
    sequence: u64,
}

impl PendingParameterQueue {
    /// Hand every published write to the block being served, then mark late
    /// whatever this drain did not take. A slot another thread holds mid-claim
    /// is skipped, and its write was issued before this block ended, so the
    /// offset it names belongs to a block that no longer exists: left as it is,
    /// the next block would sort it behind that block's newer points and the
    /// plugin would end on the older value. Writes issued after the snapshot
    /// keep their offsets.
    pub(in crate::host::native_bridge) fn drain(
        &self,
        out: &mut [PendingParameterUpdate],
    ) -> usize {
        let mut origins = [HostParameterOrigin::Live; PENDING_PARAMETER_CAPACITY];
        self.drain_with_origins(out, &mut origins)
    }

    pub(in crate::host::native_bridge) fn drain_with_origins(
        &self,
        out: &mut [PendingParameterUpdate],
        origins: &mut [HostParameterOrigin],
    ) -> usize {
        let mut count = 0;
        let mut entries = [PendingParameterDrainEntry::default(); PENDING_PARAMETER_CAPACITY];
        let issued_before_drain = self.next_sequence.load(Ordering::Acquire).saturating_sub(1);
        let late_through = self.late_through.load(Ordering::Acquire);

        for slot in &self.slots {
            if count >= out.len().min(origins.len()) {
                break;
            }

            if slot
                .state
                .compare_exchange(
                    PENDING_PARAMETER_READY,
                    PENDING_PARAMETER_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }

            let sequence = slot.sequence.load(Ordering::Relaxed);
            let update = PendingParameterUpdate {
                param_id: slot.param_id.load(Ordering::Relaxed),
                value: f64::from_bits(slot.value_bits.load(Ordering::Relaxed)),
                sample_offset: effective_sample_offset(
                    slot.sample_offset.load(Ordering::Relaxed),
                    sequence,
                    late_through,
                ),
            };
            let origin = slot_origin(slot);
            if let Some(existing) = entries[..count].iter_mut().find(|entry| {
                entry.update.param_id == update.param_id
                    && entry.update.sample_offset == update.sample_offset
            }) {
                if sequence > existing.sequence {
                    *existing = PendingParameterDrainEntry {
                        update,
                        sequence,
                        origin,
                    };
                }
            } else {
                entries[count] = PendingParameterDrainEntry {
                    update,
                    sequence,
                    origin,
                };
                count += 1;
            }
            slot.state.store(PENDING_PARAMETER_EMPTY, Ordering::Release);
        }
        self.late_through
            .fetch_max(issued_before_drain, Ordering::Release);

        sort_pending_parameter_entries(&mut entries[..count]);
        for (index, entry) in entries[..count].iter().enumerate() {
            out[index] = entry.update;
            origins[index] = entry.origin;
        }

        count
    }

    /// Move every pending write to the head of whichever block delivers it.
    /// Audio thread only, after a block the plugin was not handed.
    ///
    /// The offsets a write carries name samples of the block it was queued
    /// for; once that block has passed without reaching the plugin they name
    /// samples of a block that no longer exists, and left as they are they
    /// would sort behind the next block's own early points. A late write is
    /// delivered at the head, exactly as [`HostedPluginSlot`] re-stamps a
    /// retained note.
    ///
    /// Lateness is marked by sequence: every write issued so far is at or
    /// below the new `late_through`, and drain and coalesce read a late write
    /// as sample 0 whatever offset its slot holds. Rewriting offsets in place
    /// would miss a slot another thread holds mid-claim, and the audio thread
    /// may not wait for it; the watermark covers that slot all the same. A
    /// write issued after the mark carries a higher sequence and keeps its own
    /// offset, since it is for the block about to run.
    ///
    /// Every late write of one parameter names the same sample, so they are
    /// one write. The fold is best-effort under claims: it runs only forward,
    /// from each slot to the later slots of its parameter, and it skips any
    /// slot another thread holds. A late slot the fold leaves that way is
    /// folded by the drain once it is published. Kept apart, the points of a
    /// ramp from consecutive unserved blocks would fill the queue and refuse
    /// the newest writes of that ramp.
    pub(in crate::host::native_bridge) fn mark_pending_late(&self) {
        let issued = self.next_sequence.load(Ordering::Acquire).saturating_sub(1);
        self.late_through.fetch_max(issued, Ordering::Release);
        let late_through = self.late_through.load(Ordering::Acquire);

        for (index, slot) in self.slots.iter().enumerate() {
            if !Self::claim_ready(slot) {
                continue;
            }
            let param_id = slot.param_id.load(Ordering::Relaxed);
            if slot.sequence.load(Ordering::Relaxed) > late_through {
                slot.state.store(PENDING_PARAMETER_READY, Ordering::Release);
                continue;
            }
            for other in &self.slots[index + 1..] {
                if other.state.load(Ordering::Acquire) != PENDING_PARAMETER_READY
                    || other.param_id.load(Ordering::Relaxed) != param_id
                    || !Self::claim_ready(other)
                {
                    continue;
                }
                // Re-read under the claim: the slot may have been freed and
                // republished for another parameter, or for the coming block,
                // since the unclaimed check.
                if other.param_id.load(Ordering::Relaxed) != param_id
                    || other.sequence.load(Ordering::Relaxed) > late_through
                {
                    other
                        .state
                        .store(PENDING_PARAMETER_READY, Ordering::Release);
                    continue;
                }
                if other.sequence.load(Ordering::Relaxed) > slot.sequence.load(Ordering::Relaxed) {
                    slot.value_bits
                        .store(other.value_bits.load(Ordering::Relaxed), Ordering::Relaxed);
                    slot.sequence
                        .store(other.sequence.load(Ordering::Relaxed), Ordering::Relaxed);
                    slot.origin
                        .store(other.origin.load(Ordering::Relaxed), Ordering::Relaxed);
                }
                other
                    .state
                    .store(PENDING_PARAMETER_EMPTY, Ordering::Release);
            }
            slot.state.store(PENDING_PARAMETER_READY, Ordering::Release);
        }
    }
}

/// Order a drain the way a plugin is owed it: by the sample each write applies
/// at, and by issue order among writes at one sample. Writes to one parameter
/// at the same sample have already folded to the later one issued, and the
/// plugin ends on the write with the highest sample. An insertion sort because
/// the audio thread runs it and it allocates nothing.
fn sort_pending_parameter_entries(entries: &mut [PendingParameterDrainEntry]) {
    let key = |entry: &PendingParameterDrainEntry| (entry.update.sample_offset, entry.sequence);
    for index in 1..entries.len() {
        let entry = entries[index];
        let mut cursor = index;
        while cursor > 0 && key(&entries[cursor - 1]) > key(&entry) {
            entries[cursor] = entries[cursor - 1];
            cursor -= 1;
        }
        entries[cursor] = entry;
    }
}
