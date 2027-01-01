//! The per-instance queue that owns the two parameter-event lanes and its
//! processor-report producer.

use super::event::{PluginParameterEvent, PARAMETER_EVENT_CAPACITY};
use super::rings::{EventRing, EventRingProducer, MpscEventRing};

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

static NEXT_EVENT_GENERATION: AtomicU64 = AtomicU64::new(1);

/// A fixed-capacity lock-free ring for plugin-generated parameter events.
///
/// # Real-time contract
///
/// [`push`](Self::push) feeds the `edits` lane, a lock-free bounded MPSC ring.
/// On the uncontended single-producer CLAP audio and control paths
/// (`clap_process.out_events.try_push` inside `process()` and `params.flush()`,
/// where exclusive `&mut ClapWrapper` access guarantees no concurrent producer),
/// `push` performs one `compare_exchange` to claim the slot, one plain store
/// into memory allocated when the queue was built, one `Release` store on the
/// slot sequence, and one `Release` store on the process-wide pending hint (or,
/// when the queue is full, one `fetch_add` on the drop counter) — with zero
/// allocations, locks, syscalls, or integer division.
/// [`ProcessorReportProducer::push`] feeds the `processor_reports` lane, a
/// wait-free SPSC [`EventRing`] that performs no allocation, lock, syscall, or
/// CAS loop.
///
/// # Producer discipline
///
/// Two independent lanes:
///
/// * `edits` is a bounded MPSC ring. In CLAP its callers — the plugin's
///   `process()` and `params.flush()` — each hold the wrapper exclusively
///   (`&mut ClapWrapper`), and the runtime owner never lets the audio path and
///   the control path into the wrapper at once. In VST3 its callers arrive
///   through `IComponentHandler` (`beginEdit`, `performEdit`, `endEdit`), which
///   plugins may invoke concurrently from editor or worker threads; concurrent
///   producers claim disjoint slots via CAS on the write cursor and publish
///   each slot through its per-slot sequence number.
/// * `processor_reports` is an SPSC `EventRing` accessed exclusively through
///   [`ProcessorReportProducer`] (`!Sync`, `&mut self`), paired at construction
///   via [`Self::with_processor_producer`] or
///   [`Self::default_with_processor_producer`] for a VST3 processor's output
///   parameter changes recorded after `process` under the wrapper's exclusive
///   access.
///
/// The consumer is the drain thread, and it is single by construction: the queue
/// is drained from one watcher (`DrainGuard` enforces a single active drainer
/// per lane) and nowhere else.
pub struct PluginParameterEventQueue {
    generation: u64,
    /// What the plugin's edit path reported: CLAP output events, VST3
    /// `IComponentHandler` edits and gesture boundaries.
    edits: MpscEventRing,
    /// What a VST3 processor reported through its output parameter changes.
    processor_reports: Arc<EventRing>,
}

impl Default for PluginParameterEventQueue {
    fn default() -> Self {
        Self::with_capacity(PARAMETER_EVENT_CAPACITY)
    }
}

impl PluginParameterEventQueue {
    /// Build a queue holding `capacity` events in each lane.
    ///
    /// # Panics
    /// When `capacity` is not a power of two. It is a constant at every call
    /// site, so this cannot fire at runtime for a reason a user could produce —
    /// and a silently rounded capacity would make the mask index the wrong slot.
    pub fn with_capacity(capacity: usize) -> Self {
        let (producer, processor_reports) = EventRing::channel(capacity);
        drop(producer);
        Self {
            generation: NEXT_EVENT_GENERATION.fetch_add(1, Ordering::Relaxed),
            edits: MpscEventRing::with_capacity(capacity),
            processor_reports,
        }
    }

    /// Build a queue holding `capacity` events in each lane, paired with the
    /// exclusive producer for its processor-report lane.
    ///
    /// # Panics
    /// When `capacity` is not a power of two.
    pub fn with_processor_producer(capacity: usize) -> (Self, ProcessorReportProducer) {
        let (producer, processor_reports) = EventRing::channel(capacity);
        (
            Self {
                generation: NEXT_EVENT_GENERATION.fetch_add(1, Ordering::Relaxed),
                edits: MpscEventRing::with_capacity(capacity),
                processor_reports,
            },
            ProcessorReportProducer(producer),
        )
    }

    /// Build a queue with [`PARAMETER_EVENT_CAPACITY`] events per lane, paired
    /// with its processor-report producer.
    pub fn default_with_processor_producer() -> (Self, ProcessorReportProducer) {
        Self::with_processor_producer(PARAMETER_EVENT_CAPACITY)
    }

    /// Stable through a dormant-to-engine ownership move; never reused by a reload.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Record one event on the edit lane. **Wait-free; safe on the audio
    /// thread.**
    ///
    /// Reports whether the queue took it. A full queue counts the loss and
    /// answers `false`, which is what the CLAP output list is allowed to tell a
    /// plugin — an honest refusal the plugin may retry on its next block beats
    /// an acceptance that silently discards.
    pub fn push(&self, event: PluginParameterEvent) -> bool {
        self.edits.push(event)
    }

    /// Move every waiting event into `out`: the edit lane in the order the
    /// plugin produced it, then the processor lane in its own order. The lanes
    /// come from different threads, so no order between them was ever stated;
    /// the processor's report lands last because the processor is the one
    /// rendering the value. **Consumer thread only.**
    pub fn drain(&self, out: &mut Vec<PluginParameterEvent>) {
        self.edits.drain(out);
        self.processor_reports.drain(out);
    }

    /// Read and clear how many events either lane had no room for.
    pub fn take_dropped(&self) -> u32 {
        self.edits
            .take_dropped()
            .saturating_add(self.processor_reports.take_dropped())
    }

    /// Whether anything is waiting. Cheap enough to ask on every drain pass.
    pub fn has_pending(&self) -> bool {
        self.edits.has_pending() || self.processor_reports.has_pending()
    }
}

/// Exclusive producer handle for a [`PluginParameterEventQueue`]'s
/// processor-report lane.
pub struct ProcessorReportProducer(EventRingProducer);

impl ProcessorReportProducer {
    /// Record one event on the processor-report lane. **Wait-free; safe on the
    /// audio thread.**
    pub fn push(&mut self, event: PluginParameterEvent) -> bool {
        self.0.push(event)
    }
}
