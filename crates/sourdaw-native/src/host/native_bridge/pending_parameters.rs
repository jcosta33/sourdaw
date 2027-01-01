//! Pending host parameter writes: the lock-free queue, coalescing and drain order.

use daw_plugin_host::{HostParameterOrigin, HostParameterUpdate};
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicU8, Ordering};

mod drain;
mod enqueue;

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

fn slot_origin(slot: &PendingParameterSlot) -> HostParameterOrigin {
    if slot.origin.load(Ordering::Relaxed) == HostParameterOrigin::Scheduled as u8 {
        HostParameterOrigin::Scheduled
    } else {
        HostParameterOrigin::Live
    }
}
