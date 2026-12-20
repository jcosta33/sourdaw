//! Notes a plugin produces, carried off the thread it produced them on.
//!
//! A MIDI effect — an arpeggiator, a chord generator — answers the notes it is
//! handed with notes of its own, written into the output event list of the
//! block that produced them. That is the audio thread, so the capture is a
//! fixed-capacity wait-free ring the control path drains, with every note it
//! had no room for counted rather than lost silently.
//!
//! Each note keeps the frame offset the plugin stamped it with, inside the
//! block it arrived in: a note routed onward sounds on the sample it was
//! written for, not at the head of whichever block carried it. Routing the
//! captured notes to another track is the MIDI routing work's to do.

use crate::traits::HostMidiEvent;
use std::cell::{Cell, UnsafeCell};
use std::marker::PhantomData;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;

const _: () = assert!(!std::mem::needs_drop::<HostMidiEvent>());

struct DrainGuard<'a>(&'a AtomicBool);

impl<'a> DrainGuard<'a> {
    fn try_acquire(flag: &'a AtomicBool) -> Option<Self> {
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

/// How many plugin-produced notes one instance holds between drains.
///
/// A power of two so the ring indexes with a mask. Sized for a dense
/// arpeggio across many blocks between two control-path visits; a queue this
/// deep going full is reported through [`OutputNoteQueue::take_dropped`].
pub const OUTPUT_NOTE_CAPACITY: usize = 1024;

/// A fixed-capacity wait-free ring for plugin-produced notes.
///
/// # Real-time contract
///
/// [`OutputNoteProducer::push`] runs on the audio thread after the plugin's
/// `process` returns. It is two atomic loads, one masked index, one plain store
/// into memory allocated when the queue was built and one atomic store — or,
/// when the queue is full, one atomic fetch-add instead. No allocation, no
/// lock, no syscall, no unbounded loop.
///
/// # Producer discipline
///
/// Single-producer exclusivity is enforced at compile time via
/// [`OutputNoteQueue::channel`], which returns a `!Sync`, non-`Clone`
/// [`OutputNoteProducer`] whose [`push`](OutputNoteProducer::push) method takes
/// `&mut self`. The consumer is single by the same rule as
/// `PluginParameterEventQueue`'s (`DrainGuard` enforces a single active
/// drainer).
pub struct OutputNoteQueue {
    /// Preallocated slots, written only ahead of the read cursor.
    slots: Box<[UnsafeCell<HostMidiEvent>]>,
    /// Index mask; `slots.len()` is a power of two.
    mask: usize,
    /// Monotonic write cursor. Written by the producer only.
    write: AtomicUsize,
    /// Monotonic read cursor. Written by the consumer only.
    read: AtomicUsize,
    /// Notes the queue had no room for since the last time it was asked.
    dropped: AtomicU32,
    draining: AtomicBool,
}

// SAFETY: every field is immutable after construction or an atomic, and the
// slots are only touched under the single-producer / single-consumer index
// discipline documented on the type; the notes are owned `Copy` data with no
// thread affinity.
unsafe impl Send for OutputNoteQueue {}
// SAFETY: shared access goes through atomics, or through the slot cells under
// that discipline: a slot is written only while ahead of the read cursor and
// read only after the write cursor publishes it.
unsafe impl Sync for OutputNoteQueue {}

/// Exclusive producer handle for an [`OutputNoteQueue`].
pub struct OutputNoteProducer {
    queue: Arc<OutputNoteQueue>,
    _not_sync: PhantomData<Cell<()>>,
}

impl OutputNoteProducer {
    /// Record one note. **Wait-free; safe on the audio thread.** A full queue
    /// counts the loss and answers `false`.
    pub fn push(&mut self, note: HostMidiEvent) -> bool {
        // SAFETY: `OutputNoteQueue::channel` returns a single
        // `OutputNoteProducer`, and `&mut self` forbids concurrent calls on it,
        // so this is the sole active producer on `self.queue`.
        unsafe { self.queue.push_exclusive(note) }
    }

    /// Count `notes` lost before they reached the queue. **Wait-free.**
    pub fn count_dropped(&self, notes: u32) {
        self.queue.count_dropped(notes);
    }

    /// Return a shared handle to the underlying queue for consumer draining.
    pub fn queue(&self) -> Arc<OutputNoteQueue> {
        Arc::clone(&self.queue)
    }
}

impl OutputNoteQueue {
    /// Build a queue holding `capacity` notes.
    ///
    /// # Panics
    /// When `capacity` is not a power of two. Every call site passes a
    /// constant, so this cannot fire for a reason a user could produce.
    fn with_capacity(capacity: usize) -> Self {
        assert!(
            capacity.is_power_of_two(),
            "output note queue capacity must be a power of two"
        );
        let empty = HostMidiEvent::default();
        let slots = (0..capacity)
            .map(|_| UnsafeCell::new(empty))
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

    /// Build a queue holding `capacity` notes, paired with its exclusive
    /// producer.
    ///
    /// # Panics
    /// When `capacity` is not a power of two.
    pub fn channel(capacity: usize) -> (OutputNoteProducer, Arc<Self>) {
        let queue = Arc::new(Self::with_capacity(capacity));
        let producer = OutputNoteProducer {
            queue: Arc::clone(&queue),
            _not_sync: PhantomData,
        };
        (producer, queue)
    }

    /// Build a queue holding [`OUTPUT_NOTE_CAPACITY`] notes, paired with its
    /// exclusive producer.
    pub fn default_channel() -> (OutputNoteProducer, Arc<Self>) {
        Self::channel(OUTPUT_NOTE_CAPACITY)
    }

    /// Record one note. **Wait-free; safe on the audio thread.** A full queue
    /// counts the loss and answers `false`.
    ///
    /// # Safety
    /// No other call to `push_exclusive` may run concurrently on `self`.
    unsafe fn push_exclusive(&self, note: HostMidiEvent) -> bool {
        let write = self.write.load(Ordering::Relaxed);
        let read = self.read.load(Ordering::Acquire);

        if write.wrapping_sub(read) >= self.slots.len() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            return false;
        }

        // SAFETY: the slot is ahead of the consumer's cursor, which the
        // capacity check above establishes, so nothing is reading it.
        unsafe {
            *self.slots[write & self.mask].get() = note;
        }
        self.write.store(write.wrapping_add(1), Ordering::Release);
        true
    }

    /// Move every waiting note into `out`, in the order the plugin produced
    /// them. **Consumer thread only.**
    pub fn drain(&self, out: &mut Vec<HostMidiEvent>) {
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

    /// Count `notes` lost before they reached the queue. **Wait-free.**
    pub fn count_dropped(&self, notes: u32) {
        self.dropped.fetch_add(notes, Ordering::Relaxed);
    }

    /// Read and clear how many notes the queue had no room for.
    pub fn take_dropped(&self) -> u32 {
        self.dropped.swap(0, Ordering::AcqRel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(note: u8, frame_offset: u32) -> HostMidiEvent {
        HostMidiEvent {
            note,
            velocity: 100,
            channel: 0,
            is_note_on: true,
            frame_offset,
            message: crate::traits::HostMidiMessage::Note,
        }
    }

    #[test]
    fn notes_drain_in_the_order_they_were_pushed_with_their_offsets() {
        let (mut producer, queue) = OutputNoteQueue::channel(4);
        assert!(producer.push(note(60, 3)));
        assert!(producer.push(note(64, 17)));

        let mut drained = Vec::new();
        queue.drain(&mut drained);

        assert_eq!(drained, [note(60, 3), note(64, 17)]);
        assert_eq!(queue.take_dropped(), 0);
    }

    #[test]
    fn a_full_queue_refuses_and_counts_every_note_it_could_not_hold() {
        let (mut producer, queue) = OutputNoteQueue::channel(2);
        assert!(producer.push(note(60, 0)));
        assert!(producer.push(note(62, 1)));
        assert!(!producer.push(note(64, 2)));
        assert!(!producer.push(note(65, 3)));

        let mut drained = Vec::new();
        queue.drain(&mut drained);

        assert_eq!(drained, [note(60, 0), note(62, 1)]);
        assert_eq!(queue.take_dropped(), 2);
        assert_eq!(queue.take_dropped(), 0, "the count clears when read");
        assert!(
            producer.push(note(67, 4)),
            "a drained queue takes notes again"
        );
    }

    #[test]
    fn producer_send_to_thread_drains_correctly() {
        let (mut producer, queue) = OutputNoteQueue::channel(4);
        let handle = std::thread::spawn(move || {
            assert!(producer.push(note(72, 5)));
        });
        handle.join().unwrap();

        let mut drained = Vec::new();
        queue.drain(&mut drained);
        assert_eq!(drained, [note(72, 5)]);
    }

    #[test]
    fn capacity_one_output_note_queue_wraps_across_drains() {
        let (mut producer, queue) = OutputNoteQueue::channel(1);

        for step in 0..5u8 {
            assert!(producer.push(note(60 + step, u32::from(step))));
            assert!(!producer.push(note(99, 0)));
            assert_eq!(queue.take_dropped(), 1);

            let mut drained = Vec::new();
            queue.drain(&mut drained);
            assert_eq!(drained, [note(60 + step, u32::from(step))]);
        }
    }

    #[test]
    fn concurrent_producer_push_and_consumer_drain_preserves_order() {
        const CAPACITY: usize = 8;
        const TOTAL: u32 = 400;

        let (mut producer, queue) = OutputNoteQueue::channel(CAPACITY);
        let done = Arc::new(AtomicBool::new(false));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);

        let producer_handle = {
            let d = Arc::clone(&done);
            std::thread::spawn(move || {
                for idx in 0..TOTAL {
                    while !producer.push(note(60, idx)) {
                        std::hint::spin_loop();
                    }
                }
                d.store(true, Ordering::Release);
            })
        };

        let consumer_queue = Arc::clone(&queue);
        let consumer_done = Arc::clone(&done);
        let consumer_handle = std::thread::spawn(move || {
            let mut observed = Vec::with_capacity(TOTAL as usize);
            let mut batch = Vec::new();
            while !consumer_done.load(Ordering::Acquire) {
                assert!(
                    std::time::Instant::now() < deadline,
                    "timed out draining output notes"
                );
                consumer_queue.drain(&mut batch);
                observed.append(&mut batch);
                std::hint::spin_loop();
            }
            consumer_queue.drain(&mut batch);
            observed.append(&mut batch);
            observed
        });

        producer_handle.join().unwrap();
        let mut observed = consumer_handle.join().unwrap();
        queue.drain(&mut observed);

        assert_eq!(observed.len(), TOTAL as usize);
        for (index, ev) in observed.iter().enumerate() {
            assert_eq!(ev.frame_offset, index as u32);
        }
    }

    #[test]
    fn drain_guard_refuses_concurrent_acquisition_until_released() {
        let flag = AtomicBool::new(false);
        let guard = DrainGuard::try_acquire(&flag).expect("first acquisition succeeds");
        assert!(DrainGuard::try_acquire(&flag).is_none());
        drop(guard);
        assert!(DrainGuard::try_acquire(&flag).is_some());
    }

    #[test]
    fn concurrent_drains_preserve_all_notes_without_duplication() {
        use std::collections::HashSet;
        use std::sync::Barrier;

        const CAPACITY: usize = 64;
        const TOTAL: u32 = 400;

        let (mut producer, queue) = OutputNoteQueue::channel(CAPACITY);
        let barrier = Arc::new(Barrier::new(3));
        let done = Arc::new(AtomicBool::new(false));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);

        let producer_handle = {
            let b = Arc::clone(&barrier);
            let d = Arc::clone(&done);
            std::thread::spawn(move || {
                b.wait();
                for idx in 0..TOTAL {
                    while !producer.push(note(60, idx)) {
                        std::hint::spin_loop();
                    }
                }
                d.store(true, Ordering::Release);
            })
        };

        let spawn_consumer = || {
            let q = Arc::clone(&queue);
            let b = Arc::clone(&barrier);
            let d = Arc::clone(&done);
            std::thread::spawn(move || {
                b.wait();
                let mut local = Vec::new();
                let mut batch = Vec::new();
                while !d.load(Ordering::Acquire) {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "timed out draining concurrent output note consumers"
                    );
                    q.drain(&mut batch);
                    local.append(&mut batch);
                    std::hint::spin_loop();
                }
                q.drain(&mut batch);
                local.append(&mut batch);
                local
            })
        };

        let c1 = spawn_consumer();
        let c2 = spawn_consumer();

        producer_handle.join().unwrap();
        let mut combined = c1.join().unwrap();
        combined.extend(c2.join().unwrap());
        queue.drain(&mut combined);

        assert_eq!(combined.len(), TOTAL as usize);
        let mut seen = HashSet::with_capacity(TOTAL as usize);
        for ev in &combined {
            assert!(seen.insert(ev.frame_offset));
        }
        assert_eq!(seen.len(), TOTAL as usize);
        assert!((0..TOTAL).all(|idx| seen.contains(&idx)));
    }
}
