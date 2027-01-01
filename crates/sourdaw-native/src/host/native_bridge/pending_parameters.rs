//! Pending host parameter writes: the lock-free queue, coalescing and drain order.

use daw_plugin_host::{HostParameterOrigin, HostParameterUpdate};
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicU8, Ordering};

/// Bounded pending parameter capacity, matched to ClapWrapper's process-event scratch.
///
/// The engine's per-effect stamp window,
/// [`daw_engine::timeline::DEVICE_PARAM_QUEUE_CAPACITY`], is sized at what one
/// process call of a hosted body can take, which is this number. The engine
/// states that rationale without naming this constant — it sits downstream of
/// the engine and must stay unknown to it — so the equality is recorded here,
/// where the dependency runs the right way: raising this leaves the engine's
/// window merely conservative, while lowering it lets a batch the engine admits
/// whole overrun this ring, which drops the excess with nothing left to resend.
pub(super) const PENDING_PARAMETER_CAPACITY: usize = 64;
pub(super) const PENDING_PARAMETER_EMPTY: u8 = 0;
pub(super) const PENDING_PARAMETER_WRITING: u8 = 1;
pub(super) const PENDING_PARAMETER_READY: u8 = 2;
pub(super) const PENDING_PARAMETER_INITIALIZING: u8 = 3;

pub(super) type PendingParameterUpdate = HostParameterUpdate;

/// One pending write: a parameter, its value, and the sample of the next
/// process call it applies at.
///
/// A slot is keyed by `(param_id, sample_offset)`, not by the parameter alone:
/// automation hands one parameter several points inside one block, and each is
/// a point of the ramp the plugin is owed rather than a newer value replacing
/// an older one. Two writes for the same parameter at the same sample do still
/// collapse to the later — that is the coalescing a control write and an audio
/// write at the head of one block rely on.
pub(super) struct PendingParameterSlot {
    pub(super) param_id: AtomicU32,
    pub(super) value_bits: AtomicU64,
    pub(super) sample_offset: AtomicU32,
    pub(super) sequence: AtomicU64,
    origin: AtomicU8,
    pub(super) state: AtomicU8,
}

impl PendingParameterSlot {
    fn new() -> Self {
        Self {
            param_id: AtomicU32::new(0),
            value_bits: AtomicU64::new(0.0f64.to_bits()),
            sample_offset: AtomicU32::new(0),
            sequence: AtomicU64::new(0),
            origin: AtomicU8::new(0),
            state: AtomicU8::new(PENDING_PARAMETER_EMPTY),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct PendingParameterDrainEntry {
    update: PendingParameterUpdate,
    origin: HostParameterOrigin,
    sequence: u64,
}

pub(super) struct PendingParameterQueue {
    pub(super) slots: [PendingParameterSlot; PENDING_PARAMETER_CAPACITY],
    pub(super) next_sequence: AtomicU64,
    /// Every write whose sequence is at or below this was issued before the
    /// last block the plugin was not handed ended, or before the last served
    /// drain, so the sample it names is one of a block that no longer exists:
    /// it is delivered at sample 0. An unserved block raises it
    /// (`mark_pending_late`); every served drain raises it past the writes it
    /// did not take (the `fetch_max` after the drain).
    /// Lateness is carried by the sequence rather than by rewriting a slot's
    /// offset, because a slot another thread holds mid-claim cannot be
    /// rewritten and must not be waited for. Only grows.
    pub(super) late_through: AtomicU64,
}

/// The sample a write is delivered at: its own, unless it was issued before
/// the last unserved block ended, in which case the head of the next block.
fn effective_sample_offset(sample_offset: u32, sequence: u64, late_through: u64) -> u32 {
    if sequence <= late_through {
        0
    } else {
        sample_offset
    }
}

impl PendingParameterQueue {
    pub(super) fn new() -> Self {
        Self {
            slots: std::array::from_fn(|_| PendingParameterSlot::new()),
            next_sequence: AtomicU64::new(1),
            late_through: AtomicU64::new(0),
        }
    }

    pub(super) fn enqueue(&self, param_id: u32, value: f64, sample_offset: u32) -> Result<(), ()> {
        self.enqueue_with_origin(param_id, value, sample_offset, HostParameterOrigin::Live)
    }

    pub(super) fn enqueue_with_origin(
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
    pub(super) fn fold_into_ready_slot(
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

    /// Hand every published write to the block being served, then mark late
    /// whatever this drain did not take. A slot another thread holds mid-claim
    /// is skipped, and its write was issued before this block ended, so the
    /// offset it names belongs to a block that no longer exists: left as it is,
    /// the next block would sort it behind that block's newer points and the
    /// plugin would end on the older value. Writes issued after the snapshot
    /// keep their offsets.
    pub(super) fn drain(&self, out: &mut [PendingParameterUpdate]) -> usize {
        let mut origins = [HostParameterOrigin::Live; PENDING_PARAMETER_CAPACITY];
        self.drain_with_origins(out, &mut origins)
    }

    pub(super) fn drain_with_origins(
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

    pub(super) fn acquire_live(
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

    pub(super) fn has_pending(&self) -> bool {
        self.slots
            .iter()
            .any(|slot| slot.state.load(Ordering::Acquire) != PENDING_PARAMETER_EMPTY)
    }

    /// Control-side snapshot while the caller excludes drains, clear and
    /// control enqueues. Audio enqueues may still claim published slots, whose
    /// IDs stay valid through `WRITING`. Late folds move writes only to earlier
    /// slots, so a reverse traversal that misses the source still sees its
    /// destination. The caller must complete traversal under those exclusions.
    pub(super) fn published_parameter_ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.slots.iter().rev().filter_map(|slot| {
            if !matches!(
                slot.state.load(Ordering::Acquire),
                PENDING_PARAMETER_READY | PENDING_PARAMETER_WRITING
            ) {
                return None;
            }

            // Seeing a reused slot's new ID acquires its INITIALIZING claim
            // too, so the following state read cannot accept its old READY.
            let param_id = slot.param_id.load(Ordering::Acquire);
            if matches!(
                slot.state.load(Ordering::Acquire),
                PENDING_PARAMETER_READY | PENDING_PARAMETER_WRITING
            ) {
                return Some(param_id);
            }
            None
        })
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
    pub(super) fn mark_pending_late(&self) {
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

    /// Take a published slot for this thread alone, or report that it is empty
    /// or mid-publish and so someone else's.
    fn claim_ready(slot: &PendingParameterSlot) -> bool {
        slot.state
            .compare_exchange(
                PENDING_PARAMETER_READY,
                PENDING_PARAMETER_WRITING,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .is_ok()
    }

    /// Drop every write this queue holds, leaving any slot mid-publish to the
    /// producer that owns it.
    ///
    /// A slot in `INITIALIZING` or `WRITING` belongs to whoever won the CAS into
    /// it, and storing `EMPTY` over one hands its address to the next producer
    /// while its owner is still writing the value: the owner's later store lands
    /// on the id the new producer just put there, and the plugin is handed one
    /// parameter carrying another's value. Two producers reach this queue, one
    /// of them the audio thread, so the overlap is real rather than
    /// theoretical.
    ///
    /// So a write caught mid-publish survives the load and is delivered after
    /// the preset. What the compare-exchange guarantees is only that: a slot's
    /// owner republishes whatever coalescing left in it, which may be its own
    /// value or an editor write it folded a stale value into — the queue does
    /// not record which path a pending value came from, and this is not a rule
    /// about automation outranking the preset.
    pub(super) fn clear(&self) {
        for slot in &self.slots {
            let _ = slot.state.compare_exchange(
                PENDING_PARAMETER_READY,
                PENDING_PARAMETER_EMPTY,
                Ordering::AcqRel,
                Ordering::Relaxed,
            );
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

fn slot_origin(slot: &PendingParameterSlot) -> HostParameterOrigin {
    if slot.origin.load(Ordering::Relaxed) == HostParameterOrigin::Scheduled as u8 {
        HostParameterOrigin::Scheduled
    } else {
        HostParameterOrigin::Live
    }
}
