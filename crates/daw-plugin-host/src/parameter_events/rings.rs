//! The fixed-capacity lock-free lanes that carry plugin parameter events across
//! threads.

use super::event::PluginParameterEvent;
use super::signals::signal_pending_parameter_events;

use std::cell::{Cell, UnsafeCell};
use std::marker::PhantomData;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;

pub(super) struct DrainGuard<'a>(&'a AtomicBool);

impl<'a> DrainGuard<'a> {
    pub(super) fn try_acquire(flag: &'a AtomicBool) -> Option<Self> {
        if flag
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_ok()
        {
            Some(Self(flag))
        } else {
            None
        }
    }
}

impl<'a> Drop for DrainGuard<'a> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct MpscSlot {
    sequence: AtomicUsize,
    event: UnsafeCell<PluginParameterEvent>,
}

pub(super) struct MpscEventRing {
    slots: Box<[MpscSlot]>,
    mask: usize,
    write: AtomicUsize,
    read: AtomicUsize,
    dropped: AtomicU32,
    draining: AtomicBool,
}

// SAFETY: every field is immutable after construction or an atomic, and the
// slots hold `Copy` event data accessed only under the bounded MPSC ring
// protocol, so moving the ring between threads transfers no thread-affine
// state.
unsafe impl Send for MpscEventRing {}
// SAFETY: shared access goes through atomics, or through a slot's `UnsafeCell`
// only while that slot's sequence number grants exclusive access to the winning
// producer (`2 * pos` claimed via CAS before storing `2 * pos + 1`) or the
// single `DrainGuard` holder (after observing `2 * pos + 1` before resetting the
// sequence).
unsafe impl Sync for MpscEventRing {}

impl MpscEventRing {
    pub(super) fn with_capacity(capacity: usize) -> Self {
        assert!(
            capacity.is_power_of_two() && capacity <= (isize::MAX as usize) / 2,
            "parameter event queue capacity must be a power of two and within valid size"
        );
        let slots = (0..capacity)
            .map(|i| MpscSlot {
                sequence: AtomicUsize::new(i * 2),
                event: UnsafeCell::new(PluginParameterEvent::value(0, 0.0)),
            })
            .collect::<Vec<_>>()
            .into_boxed_slice();
        Self {
            mask: capacity - 1,
            slots,
            write: AtomicUsize::new(0),
            read: AtomicUsize::new(0),
            dropped: AtomicU32::new(0),
            draining: AtomicBool::new(false),
        }
    }

    pub(super) fn push(&self, event: PluginParameterEvent) -> bool {
        loop {
            let pos = self.write.load(Ordering::Relaxed);
            let slot = &self.slots[pos & self.mask];
            let seq = slot.sequence.load(Ordering::Acquire);
            let expected = pos.wrapping_mul(2);
            let dif = seq.wrapping_sub(expected) as isize;

            if dif == 0 {
                if self
                    .write
                    .compare_exchange(
                        pos,
                        pos.wrapping_add(1),
                        Ordering::AcqRel,
                        Ordering::Relaxed,
                    )
                    .is_ok()
                {
                    // SAFETY: the CAS on `self.write` claimed `pos` while
                    // `seq == pos * 2`, so no other producer or drainer can
                    // touch this slot until `expected + 1` is published below.
                    unsafe { *slot.event.get() = event };
                    slot.sequence
                        .store(expected.wrapping_add(1), Ordering::Release);
                    signal_pending_parameter_events();
                    return true;
                }
            } else if dif < 0 {
                self.dropped.fetch_add(1, Ordering::Relaxed);
                return false;
            } else {
                std::hint::spin_loop();
            }
        }
    }

    pub(super) fn drain(&self, out: &mut Vec<PluginParameterEvent>) {
        let _guard = match DrainGuard::try_acquire(&self.draining) {
            Some(g) => g,
            None => return,
        };

        let len = self.slots.len();
        let mut pos = self.read.load(Ordering::Relaxed);
        for _ in 0..len {
            let slot = &self.slots[pos & self.mask];
            let seq = slot.sequence.load(Ordering::Acquire);
            let expected = pos.wrapping_mul(2).wrapping_add(1);
            if seq != expected {
                break;
            }
            // SAFETY: `DrainGuard` guarantees a single active drainer, and
            // observing `seq == pos * 2 + 1` with `Acquire` establishes
            // happens-before with the winning producer's write while excluding
            // producers until the sequence is reset with `Release` below.
            out.push(unsafe { *slot.event.get() });
            slot.sequence
                .store(pos.wrapping_add(len).wrapping_mul(2), Ordering::Release);
            pos = pos.wrapping_add(1);
        }
        self.read.store(pos, Ordering::Release);
    }

    pub(super) fn take_dropped(&self) -> u32 {
        self.dropped.swap(0, Ordering::AcqRel)
    }

    pub(super) fn has_pending(&self) -> bool {
        self.write.load(Ordering::Acquire) != self.read.load(Ordering::Acquire)
    }
}

/// One single-producer, single-consumer lane of a [`crate::parameter_events::PluginParameterEventQueue`].
pub(super) struct EventRing {
    /// Preallocated slots. `UnsafeCell` because the producer writes a slot the
    /// consumer is not looking at, which the index discipline below guarantees
    /// and the borrow checker cannot see.
    slots: Box<[UnsafeCell<PluginParameterEvent>]>,
    /// Index mask. `slots.len()` is a power of two, so `index & mask` is the
    /// slot — no division on the audio thread.
    mask: usize,
    /// Monotonic write cursor. Written by the producer only.
    write: AtomicUsize,
    /// Monotonic read cursor. Written by the consumer only.
    read: AtomicUsize,
    /// Events the lane had no room for since the last drain.
    dropped: AtomicU32,
    draining: AtomicBool,
}

// SAFETY: every field is either immutable after construction or an atomic, and
// the slots are only ever touched under the single-producer / single-consumer
// index discipline documented on the queue, so moving a lane between threads
// hands over owned `Copy` event data with no thread affinity.
unsafe impl Send for EventRing {}
// SAFETY: shared access goes through atomics, or through the slot cells under
// the same single-producer / single-consumer index discipline: a slot is
// written only while ahead of the read cursor and read only after the write
// cursor is published, so no slot is accessed concurrently.
unsafe impl Sync for EventRing {}

pub(super) struct EventRingProducer {
    ring: Arc<EventRing>,
    _not_sync: PhantomData<Cell<()>>,
}

impl EventRing {
    fn with_capacity(capacity: usize) -> Self {
        assert!(
            capacity.is_power_of_two(),
            "parameter event queue capacity must be a power of two"
        );
        let slots = (0..capacity)
            .map(|_| UnsafeCell::new(PluginParameterEvent::value(0, 0.0)))
            .collect::<Vec<_>>()
            .into_boxed_slice();
        Self {
            mask: capacity - 1,
            slots,
            write: AtomicUsize::new(0),
            read: AtomicUsize::new(0),
            dropped: AtomicU32::new(0),
            draining: AtomicBool::new(false),
        }
    }

    pub(super) fn channel(capacity: usize) -> (EventRingProducer, Arc<EventRing>) {
        let ring = Arc::new(Self::with_capacity(capacity));
        let producer = EventRingProducer {
            ring: Arc::clone(&ring),
            _not_sync: PhantomData,
        };
        (producer, ring)
    }

    /// Record one event onto the SPSC lane. **Wait-free; safe on the audio
    /// thread.**
    ///
    /// # Safety
    /// No other call to `push_exclusive` may run concurrently on `self`.
    unsafe fn push_exclusive(&self, event: PluginParameterEvent) -> bool {
        let write = self.write.load(Ordering::Relaxed);
        let read = self.read.load(Ordering::Acquire);

        if write.wrapping_sub(read) >= self.slots.len() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            return false;
        }

        // SAFETY: the slot is at least one ahead of the consumer's cursor, which
        // the capacity check above establishes, so nothing is reading it.
        unsafe {
            *self.slots[write & self.mask].get() = event;
        }
        // Published after the slot is written, so a consumer that sees this
        // cursor sees the event behind it.
        self.write.store(write.wrapping_add(1), Ordering::Release);
        signal_pending_parameter_events();
        true
    }

    pub(super) fn drain(&self, out: &mut Vec<PluginParameterEvent>) {
        let _guard = match DrainGuard::try_acquire(&self.draining) {
            Some(g) => g,
            None => return,
        };

        let read = self.read.load(Ordering::Relaxed);
        let write = self.write.load(Ordering::Acquire);

        let mut cursor = read;
        while cursor != write {
            // SAFETY: every index below `write` has been published by the
            // producer and is not written again until the read cursor passes it.
            out.push(unsafe { *self.slots[cursor & self.mask].get() });
            cursor = cursor.wrapping_add(1);
        }

        self.read.store(cursor, Ordering::Release);
    }

    pub(super) fn take_dropped(&self) -> u32 {
        self.dropped.swap(0, Ordering::AcqRel)
    }

    pub(super) fn has_pending(&self) -> bool {
        self.write.load(Ordering::Acquire) != self.read.load(Ordering::Acquire)
    }
}

impl EventRingProducer {
    pub(super) fn push(&mut self, event: PluginParameterEvent) -> bool {
        // SAFETY: `EventRing::channel` returns a single `EventRingProducer`,
        // and `&mut self` forbids concurrent calls on it, so this is the sole
        // active producer on `self.ring`.
        unsafe { self.ring.push_exclusive(event) }
    }
}
