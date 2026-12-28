//! What a plugin says about its own parameters, carried off the thread it said
//! it on.
//!
//! A user turning a knob in a plugin's own editor produces two different
//! arrivals, and neither may do real work where it lands:
//!
//! * while the plugin is processing, the values come back through
//!   `clap_process.out_events`, which is the audio thread;
//! * while it is not, the plugin asks the host to call `params.flush()` and the
//!   values come back through that call's output list, which is the control
//!   thread.
//!
//! Both write into [`PluginParameterEventQueue`], a fixed-capacity lock-free
//! ring the control path drains (its MPSC edit lane is lock-free, while its
//! SPSC `processor_reports` lane is wait-free). The queue is the record; nothing
//! else is. It is
//! deliberately *not* a coalescing slot table like the host→plugin gesture queue
//! in `vst3_host`: order is the payload here, because a gesture boundary only
//! means anything relative to the values between it and its partner.
//!
//! Seam vocabulary rather than a CLAP one. VST3 raises the same three facts
//! through `IComponentHandler::beginEdit` / `performEdit` / `endEdit`, and its
//! backend fills the same queue.

use std::cell::{Cell, UnsafeCell};
use std::collections::HashSet;
use std::marker::PhantomData;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;

const _: () = assert!(!std::mem::needs_drop::<PluginParameterEvent>());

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

/// How many plugin-generated events one instance holds between drains.
///
/// A power of two so the ring indexes with a mask: the producer runs on the
/// audio thread, where an integer division is a cost with no reason to exist.
///
/// Sized far above what a real plugin produces. The drain runs at
/// [`crate::parameter_events`]'s consumer interval and one editor gesture emits
/// at UI rate, so a full ride between two drains is a handful of events. A
/// queue this deep going full means the plugin is emitting pathologically, and
/// that case is reported rather than hidden — see [`PluginParameterEventQueue::push`].
pub const PARAMETER_EVENT_CAPACITY: usize = 512;

/// What one plugin-generated event says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PluginParameterEventKind {
    /// The plugin opened an edit. Every value until the matching end belongs to
    /// one continuous user gesture — a knob held, not a knob nudged.
    GestureBegin,
    /// The plugin's own value for this parameter changed.
    Value,
    /// The plugin closed the edit it opened.
    GestureEnd,
}

/// One thing a plugin reported about one of its parameters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PluginParameterEvent {
    /// The plugin's own parameter id, the same number `get_parameters` reports.
    pub param_id: u32,
    pub kind: PluginParameterEventKind,
    /// The value the plugin reported, in the plugin's own units.
    ///
    /// Meaningful only for [`PluginParameterEventKind::Value`]. A gesture
    /// boundary carries an identity and no value, and reads `0.0` here rather
    /// than repeating a value the plugin never stated at that boundary.
    pub value: f64,
}

impl PluginParameterEvent {
    pub const fn value(param_id: u32, value: f64) -> Self {
        Self {
            param_id,
            kind: PluginParameterEventKind::Value,
            value,
        }
    }

    pub const fn gesture_begin(param_id: u32) -> Self {
        Self {
            param_id,
            kind: PluginParameterEventKind::GestureBegin,
            value: 0.0,
        }
    }

    pub const fn gesture_end(param_id: u32) -> Self {
        Self {
            param_id,
            kind: PluginParameterEventKind::GestureEnd,
            value: 0.0,
        }
    }
}

/// VST3 origin attached to a queued event for the history consumer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Vst3EventOrigin {
    Controller,
    Processor,
}

/// Scalar controller-report words captured at a VST3 gesture boundary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Vst3ReportCoordinate {
    pub issued: u64,
    pub dropped: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct QueuedParameterEvent {
    event: PluginParameterEvent,
    origin: Option<Vst3EventOrigin>,
    ordinal: usize,
    report_boundary: Option<Vst3ReportCoordinate>,
    report_ordinal: Option<u64>,
}

impl QueuedParameterEvent {
    fn raw(event: PluginParameterEvent) -> Self {
        Self {
            event,
            origin: None,
            ordinal: 0,
            report_boundary: None,
            report_ordinal: None,
        }
    }
}

// Half the ordinal space is a guard band for simultaneous producer threads
// preempted between the load and reservation. Each such producer needs its own
// address-space stack, so the supported thread count fits in that band.
const VST3_ORDINAL_LIMIT: usize = usize::MAX / 2;

#[derive(Default)]
struct Vst3EventClock {
    issued: AtomicUsize,
    settled: AtomicUsize,
    losses: AtomicUsize,
    pending_losses: AtomicUsize,
    pending_refused_ordinal: AtomicUsize,
    pending_unknown_refusal: AtomicBool,
    exhausted: AtomicBool,
    roster_revision: AtomicUsize,
    roster_settled: AtomicUsize,
    roster_exhausted: AtomicBool,
    #[cfg(test)]
    roster_interposition: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Vst3EventClock {
    fn begin_roster_notification(&self) -> Option<Vst3RosterTurn<'_>> {
        if self.roster_revision.load(Ordering::SeqCst) >= VST3_ORDINAL_LIMIT {
            self.roster_exhausted.store(true, Ordering::SeqCst);
            return None;
        }
        let previous = self.roster_revision.fetch_add(1, Ordering::SeqCst);
        #[cfg(test)]
        {
            let hook = self.roster_interposition.lock().unwrap().take();
            if let Some(hook) = hook {
                hook();
            }
        }
        if previous >= VST3_ORDINAL_LIMIT - 1 {
            self.roster_exhausted.store(true, Ordering::SeqCst);
        }
        Some(Vst3RosterTurn(self))
    }

    fn roster_revision(&self) -> Option<usize> {
        let settled_before = self.roster_settled.load(Ordering::SeqCst);
        let revision = self.roster_revision.load(Ordering::SeqCst);
        let settled_after = self.roster_settled.load(Ordering::SeqCst);
        if revision >= VST3_ORDINAL_LIMIT
            || self.roster_exhausted.load(Ordering::SeqCst)
            || settled_before != revision
            || settled_after != revision
        {
            return None;
        }
        Some(revision)
    }

    fn issue(&self, event: PluginParameterEvent, origin: Vst3EventOrigin) -> QueuedParameterEvent {
        if self.issued.load(Ordering::SeqCst) >= VST3_ORDINAL_LIMIT {
            self.exhausted.store(true, Ordering::SeqCst);
            return QueuedParameterEvent {
                event,
                origin: Some(origin),
                ordinal: 0,
                report_boundary: None,
                report_ordinal: None,
            };
        }
        let previous = self.issued.fetch_add(1, Ordering::SeqCst);
        let ordinal = previous + 1;
        if ordinal >= VST3_ORDINAL_LIMIT {
            self.exhausted.store(true, Ordering::SeqCst);
            return QueuedParameterEvent {
                event,
                origin: Some(origin),
                ordinal: 0,
                report_boundary: None,
                report_ordinal: None,
            };
        }
        QueuedParameterEvent {
            event,
            origin: Some(origin),
            ordinal,
            report_boundary: None,
            report_ordinal: None,
        }
    }

    fn settle(&self, accepted: bool, ordinal: usize) {
        self.settle_with(accepted, ordinal, signal_pending_parameter_events);
    }

    fn settle_with(&self, accepted: bool, ordinal: usize, wake: impl FnOnce()) {
        if !accepted {
            if ordinal == 0 {
                self.pending_unknown_refusal.store(true, Ordering::SeqCst);
            } else {
                self.pending_refused_ordinal
                    .fetch_max(ordinal, Ordering::SeqCst);
            }
            if self.losses.fetch_add(1, Ordering::SeqCst) == usize::MAX {
                self.exhausted.store(true, Ordering::SeqCst);
            }
            if self.pending_losses.fetch_add(1, Ordering::SeqCst) == usize::MAX {
                self.exhausted.store(true, Ordering::SeqCst);
            }
            wake();
        }
        if self.settled.fetch_add(1, Ordering::SeqCst) == usize::MAX {
            self.exhausted.store(true, Ordering::SeqCst);
        }
    }
}

pub(crate) struct Vst3RosterTurn<'a>(&'a Vst3EventClock);

impl Drop for Vst3RosterTurn<'_> {
    fn drop(&mut self) {
        self.0.roster_settled.fetch_add(1, Ordering::SeqCst);
    }
}

/// A VST3 event with its producer and issue order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Vst3CapturedEvent {
    pub event: PluginParameterEvent,
    pub origin: Option<Vst3EventOrigin>,
    pub ordinal: Option<usize>,
    pub report_boundary: Option<Vst3ReportCoordinate>,
    pub report_ordinal: Option<u64>,
}

/// Events drained from VST3, and whether the sampled cut can support history.
pub struct Vst3CapturedBatch {
    pub events: Vec<Vst3CapturedEvent>,
    pub dropped: u32,
    pub refused_ordinal: Option<usize>,
    pub unknown_refusal: bool,
    pub history_eligible: bool,
}

#[cfg(test)]
pub(crate) struct Vst3TestInterposition {
    pub after_issue: Box<dyn FnOnce() + Send>,
    pub before_refusal: Box<dyn FnOnce() + Send>,
    pub after_refusal: Box<dyn FnOnce() + Send>,
    pub wake: Box<dyn FnOnce() + Send>,
}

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
    /// What the plugin's edit path reported: CLAP output events, VST3
    /// `IComponentHandler` edits and gesture boundaries.
    edits: MpscEventRing,
    /// What a VST3 processor reported through its output parameter changes.
    processor_reports: Arc<EventRing>,
    vst3_clock: Option<Arc<Vst3EventClock>>,
    #[cfg(test)]
    vst3_interposition: std::sync::Mutex<Option<Vst3TestInterposition>>,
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
            edits: MpscEventRing::with_capacity(capacity),
            processor_reports,
            vst3_clock: None,
            #[cfg(test)]
            vst3_interposition: std::sync::Mutex::new(None),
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
                edits: MpscEventRing::with_capacity(capacity),
                processor_reports,
                vst3_clock: None,
                #[cfg(test)]
                vst3_interposition: std::sync::Mutex::new(None),
            },
            ProcessorReportProducer {
                producer,
                vst3_clock: None,
            },
        )
    }

    /// Revision of notifications that invalidate a VST3 parameter roster or values.
    pub fn vst3_roster_revision(&self) -> Option<usize> {
        self.vst3_clock.as_ref()?.roster_revision()
    }

    pub(crate) fn begin_vst3_roster_notification(&self) -> Option<Vst3RosterTurn<'_>> {
        self.vst3_clock.as_ref()?.begin_roster_notification()
    }

    #[cfg(test)]
    pub(crate) fn interpose_vst3_roster_terminal(&self, hook: impl FnOnce() + Send + 'static) {
        let clock = self.vst3_clock.as_ref().unwrap();
        clock
            .roster_revision
            .store(VST3_ORDINAL_LIMIT - 1, Ordering::SeqCst);
        clock
            .roster_settled
            .store(VST3_ORDINAL_LIMIT - 1, Ordering::SeqCst);
        *clock.roster_interposition.lock().unwrap() = Some(Box::new(hook));
    }

    #[cfg(test)]
    pub(crate) fn interpose_vst3_roster_notification(&self, hook: impl FnOnce() + Send + 'static) {
        *self
            .vst3_clock
            .as_ref()
            .unwrap()
            .roster_interposition
            .lock()
            .unwrap() = Some(Box::new(hook));
    }

    pub(crate) fn vst3_with_processor_producer() -> (Self, ProcessorReportProducer) {
        let (mut queue, mut producer) = Self::with_processor_producer(PARAMETER_EVENT_CAPACITY);
        let clock = Arc::new(Vst3EventClock::default());
        queue.vst3_clock = Some(Arc::clone(&clock));
        producer.vst3_clock = Some(clock);
        (queue, producer)
    }

    /// Build a queue with [`PARAMETER_EVENT_CAPACITY`] events per lane, paired
    /// with its processor-report producer.
    pub fn default_with_processor_producer() -> (Self, ProcessorReportProducer) {
        Self::with_processor_producer(PARAMETER_EVENT_CAPACITY)
    }

    /// Record one event on the edit lane. **Wait-free; safe on the audio
    /// thread.**
    ///
    /// Reports whether the queue took it. A full queue counts the loss and
    /// answers `false`, which is what the CLAP output list is allowed to tell a
    /// plugin — an honest refusal the plugin may retry on its next block beats
    /// an acceptance that silently discards.
    pub fn push(&self, event: PluginParameterEvent) -> bool {
        self.edits.push(QueuedParameterEvent::raw(event))
    }

    pub(crate) fn push_vst3_controller(&self, event: PluginParameterEvent, deliver: impl FnOnce()) {
        self.push_vst3_controller_with_boundary(event, || None, deliver);
    }

    pub(crate) fn push_vst3_controller_with_boundary(
        &self,
        event: PluginParameterEvent,
        boundary: impl FnOnce() -> Option<Vst3ReportCoordinate>,
        deliver: impl FnOnce(),
    ) {
        let clock = self.vst3_clock.as_ref().expect("VST3 event clock");
        let mut queued = clock.issue(event, Vst3EventOrigin::Controller);
        queued.report_boundary = boundary();
        #[cfg(test)]
        {
            let hook = self.vst3_interposition.lock().unwrap().take();
            if let Some(hook) = hook {
                (hook.after_issue)();
                deliver();
                let accepted = self.edits.push_before_refusal(queued, hook.before_refusal);
                if !accepted {
                    (hook.after_refusal)();
                }
                clock.settle_with(accepted, queued.ordinal, hook.wake);
                return;
            }
        }
        deliver();
        let accepted = self.edits.push(queued);
        clock.settle(accepted, queued.ordinal);
    }

    #[cfg(test)]
    pub(crate) fn interpose_vst3(&self, hook: Vst3TestInterposition) {
        *self.vst3_interposition.lock().unwrap() = Some(hook);
    }

    /// The last event issued before a new owner took the instance.
    pub fn vst3_owner_floor(&self) -> Option<usize> {
        let clock = self.vst3_clock.as_ref()?;
        let issued = clock.issued.load(Ordering::SeqCst);
        if issued >= VST3_ORDINAL_LIMIT || clock.exhausted.load(Ordering::SeqCst) {
            None
        } else {
            Some(issued)
        }
    }

    /// Drive the native command fixture to the VST3 terminal boundary.
    #[cfg(any(test, feature = "engine-owned-command-fixture"))]
    pub fn exhaust_vst3_clock_for_fixture(&self) {
        let clock = self.vst3_clock.as_ref().expect("VST3 fixture clock");
        clock.issued.store(VST3_ORDINAL_LIMIT, Ordering::SeqCst);
    }

    /// A nonterminal, quiescent VST3 issue position for a control-side read.
    pub fn vst3_quiescent_cut(&self) -> Option<usize> {
        let clock = self.vst3_clock.as_ref()?;
        let settled = clock.settled.load(Ordering::SeqCst);
        let issued = clock.issued.load(Ordering::SeqCst);
        if settled != issued
            || issued >= VST3_ORDINAL_LIMIT
            || clock.exhausted.load(Ordering::SeqCst)
        {
            return None;
        }
        Some(issued)
    }

    /// Drain the same event lanes with VST3 provenance and a loss-sensitive cut.
    pub fn drain_vst3(&self) -> Option<Vst3CapturedBatch> {
        self.drain_vst3_during(|| {})
    }

    fn drain_vst3_during(&self, during: impl FnOnce()) -> Option<Vst3CapturedBatch> {
        let clock = self.vst3_clock.as_ref()?;
        let losses_before = clock.losses.load(Ordering::SeqCst);
        let settled_before = clock.settled.load(Ordering::SeqCst);
        let issued_before = clock.issued.load(Ordering::SeqCst);
        during();
        let mut events = Vec::new();
        let mut classified = true;
        let mut collect = |queued: QueuedParameterEvent| {
            if queued.origin.is_none() || queued.ordinal == 0 {
                classified = false;
            }
            events.push(Vst3CapturedEvent {
                event: queued.event,
                origin: queued.origin,
                ordinal: (queued.ordinal != 0).then_some(queued.ordinal),
                report_boundary: queued.report_boundary,
                report_ordinal: queued.report_ordinal,
            });
        };
        self.edits.drain(&mut collect);
        self.processor_reports.drain(&mut collect);
        let legacy_dropped = self.take_dropped();
        let captured_dropped = clock.pending_losses.swap(0, Ordering::SeqCst);
        let refused_ordinal = clock.pending_refused_ordinal.swap(0, Ordering::SeqCst);
        let unknown_refusal = clock.pending_unknown_refusal.swap(false, Ordering::SeqCst);
        let dropped = legacy_dropped;
        let settled_after = clock.settled.load(Ordering::SeqCst);
        let issued_after = clock.issued.load(Ordering::SeqCst);
        let losses_after = clock.losses.load(Ordering::SeqCst);
        Some(Vst3CapturedBatch {
            events,
            dropped,
            refused_ordinal: (refused_ordinal != 0).then_some(refused_ordinal),
            unknown_refusal,
            history_eligible: classified
                && issued_before < VST3_ORDINAL_LIMIT
                && issued_after < VST3_ORDINAL_LIMIT
                && captured_dropped == 0
                && refused_ordinal == 0
                && !unknown_refusal
                && settled_before == issued_before
                && settled_after == issued_after
                && losses_before == losses_after
                && dropped == 0
                && !clock.exhausted.load(Ordering::SeqCst),
        })
    }

    /// Move every waiting event into `out`: the edit lane in the order the
    /// plugin produced it, then the processor lane in its own order. The lanes
    /// come from different threads, so no order between them was ever stated;
    /// the processor's report lands last because the processor is the one
    /// rendering the value. **Consumer thread only.**
    pub fn drain(&self, out: &mut Vec<PluginParameterEvent>) {
        self.edits.drain(&mut |queued| out.push(queued.event));
        self.processor_reports
            .drain(&mut |queued| out.push(queued.event));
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
pub struct ProcessorReportProducer {
    producer: EventRingProducer,
    vst3_clock: Option<Arc<Vst3EventClock>>,
}

impl ProcessorReportProducer {
    pub(crate) fn belongs_to(&self, queue: &PluginParameterEventQueue) -> bool {
        match (&self.vst3_clock, &queue.vst3_clock) {
            (Some(producer), Some(queue)) => Arc::ptr_eq(producer, queue),
            _ => false,
        }
    }

    /// Record one event on the processor-report lane. **Wait-free; safe on the
    /// audio thread.**
    pub fn push(&mut self, event: PluginParameterEvent) -> bool {
        self.push_with(event, || None)
    }

    pub(crate) fn push_with(
        &mut self,
        event: PluginParameterEvent,
        deliver: impl FnOnce() -> Option<u64>,
    ) -> bool {
        let Some(clock) = &self.vst3_clock else {
            deliver();
            return self.producer.push(QueuedParameterEvent::raw(event));
        };
        let mut queued = clock.issue(event, Vst3EventOrigin::Processor);
        queued.report_ordinal = deliver();
        let accepted = self.producer.push(queued);
        clock.settle(accepted, queued.ordinal);
        accepted
    }
}

struct MpscSlot {
    sequence: AtomicUsize,
    event: UnsafeCell<QueuedParameterEvent>,
}

struct MpscEventRing {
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
    fn with_capacity(capacity: usize) -> Self {
        assert!(
            capacity.is_power_of_two() && capacity <= (isize::MAX as usize) / 2,
            "parameter event queue capacity must be a power of two and within valid size"
        );
        let slots = (0..capacity)
            .map(|i| MpscSlot {
                sequence: AtomicUsize::new(i * 2),
                event: UnsafeCell::new(QueuedParameterEvent::raw(PluginParameterEvent::value(
                    0, 0.0,
                ))),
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

    fn push(&self, event: QueuedParameterEvent) -> bool {
        self.push_before_refusal(event, || {})
    }

    fn push_before_refusal(
        &self,
        event: QueuedParameterEvent,
        before_refusal: impl FnOnce(),
    ) -> bool {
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
                before_refusal();
                self.dropped.fetch_add(1, Ordering::Relaxed);
                return false;
            } else {
                std::hint::spin_loop();
            }
        }
    }

    fn drain(&self, visit: &mut impl FnMut(QueuedParameterEvent)) {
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
            visit(unsafe { *slot.event.get() });
            slot.sequence
                .store(pos.wrapping_add(len).wrapping_mul(2), Ordering::Release);
            pos = pos.wrapping_add(1);
        }
        self.read.store(pos, Ordering::Release);
    }

    fn take_dropped(&self) -> u32 {
        self.dropped.swap(0, Ordering::AcqRel)
    }

    fn has_pending(&self) -> bool {
        self.write.load(Ordering::Acquire) != self.read.load(Ordering::Acquire)
    }
}

/// One single-producer, single-consumer lane of a [`PluginParameterEventQueue`].
struct EventRing {
    /// Preallocated slots. `UnsafeCell` because the producer writes a slot the
    /// consumer is not looking at, which the index discipline below guarantees
    /// and the borrow checker cannot see.
    slots: Box<[UnsafeCell<QueuedParameterEvent>]>,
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

struct EventRingProducer {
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
            .map(|_| {
                UnsafeCell::new(QueuedParameterEvent::raw(PluginParameterEvent::value(
                    0, 0.0,
                )))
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

    fn channel(capacity: usize) -> (EventRingProducer, Arc<EventRing>) {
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
    unsafe fn push_exclusive(&self, event: QueuedParameterEvent) -> bool {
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

    fn drain(&self, visit: &mut impl FnMut(QueuedParameterEvent)) {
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
            visit(unsafe { *self.slots[cursor & self.mask].get() });
            cursor = cursor.wrapping_add(1);
        }

        self.read.store(cursor, Ordering::Release);
    }

    fn take_dropped(&self) -> u32 {
        self.dropped.swap(0, Ordering::AcqRel)
    }

    fn has_pending(&self) -> bool {
        self.write.load(Ordering::Acquire) != self.read.load(Ordering::Acquire)
    }
}

impl EventRingProducer {
    fn push(&mut self, event: QueuedParameterEvent) -> bool {
        // SAFETY: `EventRing::channel` returns a single `EventRingProducer`,
        // and `&mut self` forbids concurrent calls on it, so this is the sole
        // active producer on `self.ring`.
        unsafe { self.ring.push_exclusive(event) }
    }
}

/// Process-wide hint that some queue has something in it.
///
/// A coalescing hint, never the record — each queue's ring is the record. It
/// exists so an idle session costs one atomic swap per drain interval instead of
/// a lock and a map walk, and a lost signal costs at most one interval of
/// latency because the next pass reads the queues anyway.
static PARAMETER_EVENTS_PENDING: AtomicBool = AtomicBool::new(false);

fn signal_pending_parameter_events() {
    PARAMETER_EVENTS_PENDING.store(true, Ordering::Release);
    #[cfg(test)]
    PARAMETER_WAKE_OBSERVER.with(|observer| {
        if let Some(count) = observer.get() {
            observer.set(Some(count + 1));
        }
    });
}

#[cfg(test)]
thread_local! {
    static PARAMETER_WAKE_OBSERVER: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn count_parameter_event_wakes(run: impl FnOnce()) -> usize {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            PARAMETER_WAKE_OBSERVER.with(|observer| observer.set(None));
        }
    }

    PARAMETER_WAKE_OBSERVER.with(|observer| {
        assert!(observer.replace(Some(0)).is_none());
    });
    let _reset = Reset;
    run();
    PARAMETER_WAKE_OBSERVER.with(|observer| observer.get().unwrap())
}

/// Read and clear the hint. The drain thread's first question on every pass.
pub fn take_pending_parameter_events_signal() -> bool {
    PARAMETER_EVENTS_PENDING.swap(false, Ordering::AcqRel)
}

/// Process-wide hint that some plugin asked its host to call `params.flush()`.
///
/// Separate from the event hint because the two ticks cost different things: an
/// event drain reads lock-free rings, while answering a flush takes each
/// instance's control seam. Coalescing them would make every parameter edit pay
/// for a seam the flush path needs and the drain does not.
///
/// A hint, never the record — each instance's own flag is. A lost signal costs
/// at most one drain interval, because the flag stays set until a pass takes it.
static PARAMETER_FLUSH_PENDING: AtomicBool = AtomicBool::new(false);

/// Raise the shared flush hint without allocating or locking.
///
/// CLAP requests it outside the audio thread; VST3 may signal from processing,
/// and the watcher re-arms it when a pending request must be retried.
pub fn signal_pending_parameter_flush() {
    PARAMETER_FLUSH_PENDING.store(true, Ordering::Release);
}

/// Read and clear the flush hint. The drain thread's second question.
pub fn take_pending_parameter_flush_signal() -> bool {
    PARAMETER_FLUSH_PENDING.swap(false, Ordering::AcqRel)
}

/// One instance's drained batch, after gesture pairing.
#[derive(Debug, Default, PartialEq)]
pub struct PairedParameterEvents {
    pub events: Vec<PluginParameterEvent>,
    /// Events the queue had no room for. Non-zero means the stream is lossy.
    pub dropped: u32,
}

/// Fold one drained batch against the gestures this instance already has open.
///
/// Four things a consumer must never be handed, because each one leaves a
/// recorder in a state the plugin never asked for:
///
/// * a second begin for a parameter already open — it would nest a gesture that
///   has no nesting, and the first end would close only the inner one;
/// * an end for a parameter that was never opened — it would release a touch
///   nobody took, which in latch mode is what ends a pass;
/// * a non-finite value event — JSON IPC cannot carry `NaN` or `±Inf`, and the
///   renderer rejects an entire batch that contains one, discarding valid edits
///   and `gesture_end` boundaries alongside it;
/// * an open gesture left standing after a lossy drain. A dropped event can be
///   an end, and a touch the host never releases holds its lane in write mode
///   for the rest of the instance's life. So any drop closes every gesture still
///   open: closing early costs the tail of one ride, and not closing costs the
///   lane.
///
/// `open` is per instance and lives with the drain that owns it, so a gesture a
/// plugin never ended dies when the instance is forgotten rather than leaking
/// onto whatever loads next.
pub fn pair_gestures(
    open: &mut HashSet<u32>,
    drained: Vec<PluginParameterEvent>,
    dropped: u32,
) -> PairedParameterEvents {
    let mut events = Vec::with_capacity(drained.len());

    for event in drained {
        if accept_paired_event(open, event) {
            events.push(event);
        }
    }

    if dropped > 0 {
        let mut abandoned = open.drain().collect::<Vec<_>>();
        // The set has no order of its own, and an event stream that varies run
        // to run is one no test can pin.
        abandoned.sort_unstable();
        events.extend(abandoned.into_iter().map(PluginParameterEvent::gesture_end));
    }

    PairedParameterEvents { events, dropped }
}

fn accept_paired_event(open: &mut HashSet<u32>, event: PluginParameterEvent) -> bool {
    match event.kind {
        PluginParameterEventKind::GestureBegin => open.insert(event.param_id),
        PluginParameterEventKind::GestureEnd => open.remove(&event.param_id),
        PluginParameterEventKind::Value => event.value.is_finite(),
    }
}

/// A paired VST3 event retaining its source; synthetic releases have none.
pub struct Vst3PairedEvent {
    pub event: PluginParameterEvent,
    pub origin: Option<Vst3EventOrigin>,
    pub ordinal: Option<usize>,
    pub report_boundary: Option<Vst3ReportCoordinate>,
    pub report_ordinal: Option<u64>,
    pub synthetic: bool,
}

pub struct Vst3PairedEvents {
    pub events: Vec<Vst3PairedEvent>,
    pub malformed_controller: bool,
}

/// Apply the shared pairing rule while preserving VST3 source and omissions.
pub fn pair_vst3_gestures(
    open: &mut HashSet<u32>,
    drained: Vec<Vst3CapturedEvent>,
    dropped: u32,
) -> Vst3PairedEvents {
    let mut events = Vec::with_capacity(drained.len());
    let mut malformed_controller = false;
    for captured in drained {
        if accept_paired_event(open, captured.event) {
            events.push(Vst3PairedEvent {
                event: captured.event,
                origin: captured.origin,
                ordinal: captured.ordinal,
                report_boundary: captured.report_boundary,
                report_ordinal: captured.report_ordinal,
                synthetic: false,
            });
        } else if captured.origin == Some(Vst3EventOrigin::Controller) {
            malformed_controller = true;
        }
    }
    if dropped > 0 {
        let mut abandoned = open.drain().collect::<Vec<_>>();
        abandoned.sort_unstable();
        events.extend(abandoned.into_iter().map(|param_id| Vst3PairedEvent {
            event: PluginParameterEvent::gesture_end(param_id),
            origin: None,
            ordinal: None,
            report_boundary: None,
            report_ordinal: None,
            synthetic: true,
        }));
    }
    Vst3PairedEvents {
        events,
        malformed_controller,
    }
}

/// Whether a drained batch carries anything worth publishing.
pub fn is_empty_batch(batch: &PairedParameterEvents) -> bool {
    batch.events.is_empty() && batch.dropped == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vst3_cut_allows_a_successful_processor_report_inside_the_sample() {
        let (queue, mut producer) = PluginParameterEventQueue::vst3_with_processor_producer();
        queue.push_vst3_controller(PluginParameterEvent::gesture_begin(7), || {});
        let batch = queue
            .drain_vst3_during(|| {
                assert!(producer.push(PluginParameterEvent::value(7, 0.41)));
            })
            .unwrap();
        assert!(batch.history_eligible);
        assert_eq!(batch.events.len(), 2);
        assert_eq!(batch.events[1].origin, Some(Vst3EventOrigin::Processor));
        assert_eq!(batch.events[1].event, PluginParameterEvent::value(7, 0.41));
    }

    #[test]
    fn vst3_cut_permanently_refuses_after_counter_exhaustion() {
        let (queue, _) = PluginParameterEventQueue::vst3_with_processor_producer();
        queue
            .vst3_clock
            .as_ref()
            .unwrap()
            .issued
            .store(usize::MAX, Ordering::SeqCst);
        queue.push_vst3_controller(PluginParameterEvent::gesture_begin(1), || {});
        assert_eq!(queue.vst3_owner_floor(), None);
        assert!(!queue.drain_vst3().unwrap().history_eligible);
    }

    #[test]
    fn vst3_cut_terminal_word_rejects_floor_before_poison() {
        let (queue, _) = PluginParameterEventQueue::vst3_with_processor_producer();
        let clock = queue.vst3_clock.as_ref().unwrap();
        clock.issued.store(VST3_ORDINAL_LIMIT, Ordering::SeqCst);
        assert!(!clock.exhausted.load(Ordering::SeqCst));
        assert_eq!(queue.vst3_owner_floor(), None);
        assert!(!queue.drain_vst3().unwrap().history_eligible);
        assert!(!clock.exhausted.load(Ordering::SeqCst));
    }

    #[test]
    fn vst3_cut_unknown_refusal_is_reported_once_after_exhaustion() {
        let (queue, _) = PluginParameterEventQueue::vst3_with_processor_producer();
        for _ in 0..PARAMETER_EVENT_CAPACITY {
            queue.push_vst3_controller(PluginParameterEvent::value(1, 0.5), || {});
        }
        queue
            .vst3_clock
            .as_ref()
            .unwrap()
            .issued
            .store(VST3_ORDINAL_LIMIT, Ordering::SeqCst);
        queue.push_vst3_controller(PluginParameterEvent::gesture_end(1), || {});
        let lost = queue.drain_vst3().unwrap();
        assert!(lost.unknown_refusal);
        assert!(!lost.history_eligible);
        let later = queue.drain_vst3().unwrap();
        assert!(!later.unknown_refusal);
        assert!(!later.history_eligible);
    }

    #[test]
    fn vst3_cut_floor_refuses_while_terminal_reservation_is_paused() {
        use std::sync::mpsc;
        let (queue, _) = PluginParameterEventQueue::vst3_with_processor_producer();
        let queue = Arc::new(queue);
        let boundary = usize::MAX / 2;
        queue
            .vst3_clock
            .as_ref()
            .unwrap()
            .issued
            .store(boundary - 1, Ordering::SeqCst);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        queue.interpose_vst3(Vst3TestInterposition {
            after_issue: Box::new(move || {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
            }),
            before_refusal: Box::new(|| {}),
            after_refusal: Box::new(|| {}),
            wake: Box::new(|| {}),
        });
        let producer = Arc::clone(&queue);
        let worker = std::thread::spawn(move || {
            producer.push_vst3_controller(PluginParameterEvent::gesture_begin(1), || {});
        });
        entered_rx.recv().unwrap();
        assert_eq!(queue.vst3_owner_floor(), None);
        resume_tx.send(()).unwrap();
        worker.join().unwrap();
        assert_eq!(queue.vst3_owner_floor(), None);
    }

    fn drained(queue: &PluginParameterEventQueue) -> Vec<PluginParameterEvent> {
        let mut out = Vec::new();
        queue.drain(&mut out);
        out
    }

    #[test]
    fn a_pushed_event_is_drained_back_unchanged() {
        let queue = PluginParameterEventQueue::default();

        assert!(queue.push(PluginParameterEvent::value(7, 0.25)));

        assert_eq!(drained(&queue), vec![PluginParameterEvent::value(7, 0.25)]);
    }

    /// Order is the payload: a gesture boundary only means anything relative to
    /// the values between it and its partner, so a queue that coalesced or
    /// reordered would destroy exactly the fact this path exists to carry.
    #[test]
    fn events_drain_in_the_order_the_plugin_produced_them() {
        let queue = PluginParameterEventQueue::default();

        queue.push(PluginParameterEvent::gesture_begin(3));
        queue.push(PluginParameterEvent::value(3, 0.1));
        queue.push(PluginParameterEvent::value(3, 0.9));
        queue.push(PluginParameterEvent::gesture_end(3));

        assert_eq!(
            drained(&queue),
            vec![
                PluginParameterEvent::gesture_begin(3),
                PluginParameterEvent::value(3, 0.1),
                PluginParameterEvent::value(3, 0.9),
                PluginParameterEvent::gesture_end(3),
            ]
        );
    }

    #[test]
    fn a_drain_clears_the_queue() {
        let queue = PluginParameterEventQueue::default();
        queue.push(PluginParameterEvent::value(1, 0.5));

        drained(&queue);

        assert!(!queue.has_pending());
        assert!(drained(&queue).is_empty());
    }

    /// The producer is the audio thread and it may not wait, so the only answer
    /// to a full queue is a refusal it counts. The count is what tells the
    /// consumer its stream went lossy.
    #[test]
    fn a_full_queue_refuses_and_counts_rather_than_overwriting() {
        let queue = PluginParameterEventQueue::with_capacity(4);

        for step in 0..4u32 {
            assert!(queue.push(PluginParameterEvent::value(step, f64::from(step))));
        }
        assert!(!queue.push(PluginParameterEvent::value(99, 1.0)));
        assert!(!queue.push(PluginParameterEvent::value(98, 1.0)));

        assert_eq!(queue.take_dropped(), 2);
        assert_eq!(
            drained(&queue),
            (0..4u32)
                .map(|step| PluginParameterEvent::value(step, f64::from(step)))
                .collect::<Vec<_>>(),
            "the events already accepted survive an overflow untouched"
        );
    }

    #[test]
    fn taking_the_drop_count_clears_it() {
        let queue = PluginParameterEventQueue::with_capacity(1);
        queue.push(PluginParameterEvent::value(0, 0.0));
        queue.push(PluginParameterEvent::value(1, 1.0));

        assert_eq!(queue.take_dropped(), 1);
        assert_eq!(queue.take_dropped(), 0);
    }

    /// A drain frees the slots it took, or one busy block would retire the queue
    /// for the rest of the session.
    #[test]
    fn draining_makes_room_for_the_next_block() {
        let queue = PluginParameterEventQueue::with_capacity(2);
        queue.push(PluginParameterEvent::value(0, 0.0));
        queue.push(PluginParameterEvent::value(1, 1.0));
        assert!(!queue.push(PluginParameterEvent::value(2, 2.0)));

        drained(&queue);

        assert!(queue.push(PluginParameterEvent::value(2, 2.0)));
        assert_eq!(drained(&queue), vec![PluginParameterEvent::value(2, 2.0)]);
    }

    #[test]
    fn a_refused_push_still_reports_pending_work_from_the_events_it_could_not_take() {
        let queue = PluginParameterEventQueue::with_capacity(1);
        queue.push(PluginParameterEvent::value(0, 0.0));
        take_pending_parameter_events_signal();

        assert!(!queue.push(PluginParameterEvent::value(1, 0.0)));

        assert_eq!(
            queue.take_dropped(),
            1,
            "the drop is recorded even though no signal was raised for it"
        );
    }

    #[test]
    fn pairing_keeps_a_well_formed_gesture_whole() {
        let mut open = HashSet::new();
        let batch = pair_gestures(
            &mut open,
            vec![
                PluginParameterEvent::gesture_begin(2),
                PluginParameterEvent::value(2, 0.4),
                PluginParameterEvent::gesture_end(2),
            ],
            0,
        );

        assert_eq!(
            batch.events,
            vec![
                PluginParameterEvent::gesture_begin(2),
                PluginParameterEvent::value(2, 0.4),
                PluginParameterEvent::gesture_end(2),
            ]
        );
        assert!(open.is_empty(), "a closed gesture leaves nothing open");
    }

    /// Defense in depth at the pairing boundary: even if a backend ever queued a
    /// non-finite value event, pairing drops it so the IPC batch cannot be
    /// discarded whole by the renderer along with its gesture boundaries.
    #[test]
    fn pairing_drops_non_finite_values_while_keeping_valid_values_and_gestures() {
        let mut open = HashSet::new();
        let batch = pair_gestures(
            &mut open,
            vec![
                PluginParameterEvent::gesture_begin(4),
                PluginParameterEvent::value(4, 0.2),
                PluginParameterEvent::value(4, f64::NAN),
                PluginParameterEvent::value(4, f64::INFINITY),
                PluginParameterEvent::value(4, f64::NEG_INFINITY),
                PluginParameterEvent::value(4, 0.6),
                PluginParameterEvent::gesture_end(4),
            ],
            0,
        );

        assert_eq!(
            batch.events,
            vec![
                PluginParameterEvent::gesture_begin(4),
                PluginParameterEvent::value(4, 0.2),
                PluginParameterEvent::value(4, 0.6),
                PluginParameterEvent::gesture_end(4),
            ]
        );
        assert_eq!(batch.dropped, 0);
        assert!(open.is_empty());

        let only_non_finite = pair_gestures(
            &mut open,
            vec![
                PluginParameterEvent::value(4, f64::NAN),
                PluginParameterEvent::value(4, f64::INFINITY),
            ],
            0,
        );
        assert!(is_empty_batch(&only_non_finite));
    }

    /// A gesture that spans two drains is still one gesture: the open set is
    /// what carries it across, and a second begin must not re-open it.
    #[test]
    fn a_repeated_begin_for_an_open_gesture_is_dropped() {
        let mut open = HashSet::new();
        pair_gestures(&mut open, vec![PluginParameterEvent::gesture_begin(5)], 0);

        let batch = pair_gestures(
            &mut open,
            vec![
                PluginParameterEvent::gesture_begin(5),
                PluginParameterEvent::value(5, 0.2),
            ],
            0,
        );

        assert_eq!(batch.events, vec![PluginParameterEvent::value(5, 0.2)]);
        assert!(
            open.contains(&5),
            "the original gesture is still the open one"
        );
    }

    /// An end with no begin releases a touch nobody took — in latch mode that is
    /// what ends a recording pass, so forwarding it would stop a pass the user
    /// never stopped.
    #[test]
    fn an_end_with_no_open_gesture_is_dropped() {
        let mut open = HashSet::new();

        let batch = pair_gestures(&mut open, vec![PluginParameterEvent::gesture_end(9)], 0);

        assert!(batch.events.is_empty());
    }

    /// A dropped event can be a gesture end, and an unreleased touch holds its
    /// lane in write mode for the rest of the instance's life. Closing early
    /// costs the tail of one ride; not closing costs the lane.
    #[test]
    fn a_lossy_drain_closes_every_gesture_it_can_no_longer_vouch_for() {
        let mut open = HashSet::new();
        pair_gestures(
            &mut open,
            vec![
                PluginParameterEvent::gesture_begin(4),
                PluginParameterEvent::gesture_begin(1),
            ],
            0,
        );

        let batch = pair_gestures(&mut open, vec![PluginParameterEvent::value(4, 0.7)], 3);

        assert_eq!(
            batch.events,
            vec![
                PluginParameterEvent::value(4, 0.7),
                PluginParameterEvent::gesture_end(1),
                PluginParameterEvent::gesture_end(4),
            ],
            "the surviving values still publish, then every open gesture is closed in id order"
        );
        assert_eq!(batch.dropped, 3);
        assert!(open.is_empty());
    }

    #[test]
    fn a_batch_with_neither_events_nor_drops_is_not_worth_publishing() {
        assert!(is_empty_batch(&PairedParameterEvents::default()));
        assert!(!is_empty_batch(&PairedParameterEvents {
            events: Vec::new(),
            dropped: 1,
        }));
    }

    /// The queue's whole purpose is to cross a thread boundary — the plugin
    /// pushes on the audio thread and the watcher drains on its own — and every
    /// test above it runs both ends on one thread, where the acquire/release
    /// pairing that makes a published slot visible is never exercised at all.
    ///
    /// This drives the real topology: one producer thread, one consumer thread,
    /// every event accounted for and in order. What it catches everywhere is a
    /// producer or consumer that loses, duplicates or reorders under contention.
    /// On a weakly-ordered host it also catches the fences themselves — relaxing
    /// the write cursor's store/load pair breaks the order assertion here — while
    /// a strongly-ordered one may let that mutation through, so the ordering is
    /// argued from the acquire/release pairing rather than from this test alone.
    #[test]
    fn every_event_one_thread_pushes_reaches_the_thread_draining_it_in_order() {
        use std::sync::Arc;

        // Deliberately far more events than slots, so the consumer must actually
        // keep up and the producer must actually see the room it frees.
        const CAPACITY: usize = 16;
        const EVENTS: u32 = 10_000;

        let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
        let producer_queue = Arc::clone(&queue);

        let producer = std::thread::spawn(move || {
            let mut sent = 0u32;
            while sent < EVENTS {
                // Retrying a refusal is what the CLAP output-list contract lets
                // a plugin do, and it keeps this test about ordering rather
                // than about how fast the consumer happens to run. Each refusal
                // still bumps the drop counter, which counts refusals rather
                // than losses, so nothing here asserts that counter is zero.
                if producer_queue.push(PluginParameterEvent::value(sent, f64::from(sent))) {
                    sent += 1;
                }
            }
        });

        let mut observed = Vec::with_capacity(EVENTS as usize);
        let mut batch = Vec::new();
        while (observed.len() as u32) < EVENTS {
            queue.drain(&mut batch);
            observed.append(&mut batch);
        }
        producer.join().expect("the producer thread finishes");

        assert_eq!(
            observed.len() as u32,
            EVENTS,
            "no event may be lost or duplicated"
        );
        let out_of_order = observed
            .iter()
            .enumerate()
            .find(|(index, event)| event.param_id != *index as u32);
        assert!(
            out_of_order.is_none(),
            "events must arrive in the order the producer pushed them, first break at {:?}",
            out_of_order
        );
    }

    #[test]
    fn concurrent_pushes_from_multiple_threads_deliver_every_distinct_event() {
        use std::sync::{Arc, Barrier};

        const CAPACITY: usize = 64;
        const THREADS: usize = 2;
        const EDITS_PER_THREAD: usize = 400;
        const TOTAL_EDITS: usize = THREADS * EDITS_PER_THREAD;

        for _round in 0..10 {
            let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
            let barrier = Arc::new(Barrier::new(THREADS));
            let remaining = Arc::new(AtomicUsize::new(THREADS));
            let mut handles = vec![];

            for t in 0..THREADS {
                let q = Arc::clone(&queue);
                let b = Arc::clone(&barrier);
                let rem = Arc::clone(&remaining);
                handles.push(std::thread::spawn(move || {
                    b.wait();
                    for i in 0..EDITS_PER_THREAD {
                        let param_id = (t as u32) * 1000 + (i as u32);
                        let val = f64::from(i as u32);
                        while !q.push(PluginParameterEvent::value(param_id, val)) {
                            std::hint::spin_loop();
                        }
                    }
                    rem.fetch_sub(1, Ordering::Release);
                }));
            }

            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            let mut observed = Vec::new();
            let mut batch = Vec::new();
            while remaining.load(Ordering::Acquire) > 0 || queue.has_pending() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "timed out draining concurrent MPSC pushes"
                );
                queue.drain(&mut batch);
                observed.append(&mut batch);
                std::hint::spin_loop();
            }

            for h in handles {
                h.join().unwrap();
            }

            queue.drain(&mut batch);
            observed.append(&mut batch);

            assert_eq!(observed.len(), TOTAL_EDITS);

            let mut pairs = HashSet::new();
            for ev in &observed {
                pairs.insert((ev.param_id, ev.value.to_bits()));
            }
            assert_eq!(pairs.len(), TOTAL_EDITS);

            let expected_seq: Vec<u32> = (0..EDITS_PER_THREAD as u32).collect();
            for t in 0..THREADS {
                let seq: Vec<u32> = observed
                    .iter()
                    .filter(|ev| ev.param_id / 1000 == t as u32)
                    .map(|ev| {
                        let idx = ev.param_id % 1000;
                        assert_eq!(ev.value.to_bits(), f64::from(idx).to_bits());
                        idx
                    })
                    .collect();
                assert_eq!(seq, expected_seq);
            }
        }
    }

    #[test]
    fn concurrent_pushes_under_backpressure_account_for_every_event() {
        use std::sync::{Arc, Barrier};

        const CAPACITY: usize = 64;
        const THREADS: usize = 2;
        const EDITS_PER_THREAD: usize = 400;
        const TOTAL_EDITS: usize = THREADS * EDITS_PER_THREAD;

        for _round in 0..10 {
            let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
            let barrier = Arc::new(Barrier::new(THREADS));
            let mut handles = vec![];

            for t in 0..THREADS {
                let q = Arc::clone(&queue);
                let b = Arc::clone(&barrier);
                handles.push(std::thread::spawn(move || {
                    b.wait();
                    for i in 0..EDITS_PER_THREAD {
                        let param_id = (t as u32) * 1000 + (i as u32);
                        let val = f64::from(i as u32);
                        let _ = q.push(PluginParameterEvent::value(param_id, val));
                    }
                }));
            }

            for h in handles {
                h.join().unwrap();
            }

            let mut observed = Vec::new();
            let mut batch = Vec::new();
            for _ in 0..1024 {
                if !queue.has_pending() {
                    break;
                }
                queue.drain(&mut batch);
                observed.append(&mut batch);
            }
            assert!(!queue.has_pending(), "pending events did not drain");

            let dropped = queue.take_dropped();
            assert_eq!(observed.len() + dropped as usize, TOTAL_EDITS);
            assert!(observed.len() <= CAPACITY);
            assert!(dropped > 0);

            let mut pairs = HashSet::new();
            for ev in &observed {
                assert!(pairs.insert((ev.param_id, ev.value.to_bits())));
            }
            assert_eq!(pairs.len(), observed.len());

            for t in 0..THREADS {
                let seq: Vec<u32> = observed
                    .iter()
                    .filter(|ev| ev.param_id / 1000 == t as u32)
                    .map(|ev| {
                        let idx = ev.param_id % 1000;
                        assert_eq!(ev.value.to_bits(), f64::from(idx).to_bits());
                        idx
                    })
                    .collect();
                assert!(seq.windows(2).all(|w| w[0] < w[1]));
            }
        }
    }

    #[test]
    fn capacity_one_mpsc_and_processor_rings_wrap_across_drains() {
        let (queue, mut processor_producer) = PluginParameterEventQueue::with_processor_producer(1);

        for step in 0..5u32 {
            assert!(queue.push(PluginParameterEvent::value(step, f64::from(step))));
            assert!(!queue.push(PluginParameterEvent::value(99, 99.0)));
            assert!(processor_producer.push(PluginParameterEvent::value(
                100 + step,
                f64::from(step) + 0.5,
            )));
            assert!(!processor_producer.push(PluginParameterEvent::value(199, 199.0)));
            assert_eq!(queue.take_dropped(), 2);

            let mut out = Vec::new();
            queue.drain(&mut out);
            assert_eq!(
                out,
                vec![
                    PluginParameterEvent::value(step, f64::from(step)),
                    PluginParameterEvent::value(100 + step, f64::from(step) + 0.5),
                ]
            );
            assert!(!queue.has_pending());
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
    fn concurrent_drains_preserve_all_events_without_duplication() {
        use std::sync::{Arc, Barrier};

        const CAPACITY: usize = 64;
        const TOTAL: u32 = 400;

        let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
        let barrier = Arc::new(Barrier::new(3));
        let done = Arc::new(AtomicBool::new(false));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);

        let producer = {
            let q = Arc::clone(&queue);
            let b = Arc::clone(&barrier);
            let d = Arc::clone(&done);
            std::thread::spawn(move || {
                b.wait();
                for id in 0..TOTAL {
                    let ev = PluginParameterEvent::value(id, f64::from(id));
                    while !q.push(ev) {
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
                while !d.load(Ordering::Acquire) || q.has_pending() {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "timed out draining concurrent consumers"
                    );
                    q.drain(&mut batch);
                    local.append(&mut batch);
                    std::hint::spin_loop();
                }
                local
            })
        };

        let c1 = spawn_consumer();
        let c2 = spawn_consumer();

        producer.join().unwrap();
        let mut combined = c1.join().unwrap();
        combined.extend(c2.join().unwrap());
        queue.drain(&mut combined);

        assert_eq!(combined.len(), TOTAL as usize);
        let mut seen = HashSet::with_capacity(TOTAL as usize);
        for ev in &combined {
            assert_eq!(ev.value.to_bits(), f64::from(ev.param_id).to_bits());
            assert!(seen.insert(ev.param_id));
        }
        assert_eq!(seen.len(), TOTAL as usize);
        assert!((0..TOTAL).all(|id| seen.contains(&id)));
    }

    #[test]
    fn concurrent_processor_drains_preserve_all_events_without_duplication() {
        use std::sync::{Arc, Barrier};

        const CAPACITY: usize = 64;
        const TOTAL: u32 = 400;

        let (queue, mut processor_producer) =
            PluginParameterEventQueue::with_processor_producer(CAPACITY);
        let queue = Arc::new(queue);
        let barrier = Arc::new(Barrier::new(3));
        let done = Arc::new(AtomicBool::new(false));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);

        let producer = {
            let b = Arc::clone(&barrier);
            let d = Arc::clone(&done);
            std::thread::spawn(move || {
                b.wait();
                for id in 0..TOTAL {
                    let ev = PluginParameterEvent::value(id, f64::from(id));
                    while !processor_producer.push(ev) {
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
                while !d.load(Ordering::Acquire) || q.has_pending() {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "timed out draining concurrent processor consumers"
                    );
                    q.drain(&mut batch);
                    local.append(&mut batch);
                    std::hint::spin_loop();
                }
                local
            })
        };

        let c1 = spawn_consumer();
        let c2 = spawn_consumer();

        producer.join().unwrap();
        let mut combined = c1.join().unwrap();
        combined.extend(c2.join().unwrap());
        queue.drain(&mut combined);

        assert_eq!(combined.len(), TOTAL as usize);
        let mut seen = HashSet::with_capacity(TOTAL as usize);
        for ev in &combined {
            assert_eq!(ev.value.to_bits(), f64::from(ev.param_id).to_bits());
            assert!(seen.insert(ev.param_id));
        }
        assert_eq!(seen.len(), TOTAL as usize);
        assert!((0..TOTAL).all(|id| seen.contains(&id)));
    }

    #[test]
    fn processor_report_producer_pushes_drain_after_edits_in_order() {
        let (queue, mut processor_producer) =
            PluginParameterEventQueue::default_with_processor_producer();
        queue.push(PluginParameterEvent::gesture_begin(1));
        queue.push(PluginParameterEvent::value(1, 0.5));
        processor_producer.push(PluginParameterEvent::value(1, 0.8));
        queue.push(PluginParameterEvent::gesture_end(1));

        let mut out = Vec::new();
        queue.drain(&mut out);

        assert_eq!(
            out,
            vec![
                PluginParameterEvent::gesture_begin(1),
                PluginParameterEvent::value(1, 0.5),
                PluginParameterEvent::gesture_end(1),
                PluginParameterEvent::value(1, 0.8),
            ]
        );
    }

    #[test]
    fn drain_caps_batch_at_capacity_under_continuous_producer() {
        use std::sync::{Arc, Barrier};

        const CAPACITY: usize = 8;
        const MAX_EXTRA: usize = 512;

        for _round in 0..10 {
            let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
            for i in 0..CAPACITY as u32 {
                assert!(queue.push(PluginParameterEvent::value(i, f64::from(i))));
            }

            let barrier = Arc::new(Barrier::new(2));
            let attempts = Arc::new(AtomicUsize::new(0));
            let stop = Arc::new(AtomicBool::new(false));

            let producer = {
                let q = Arc::clone(&queue);
                let b = Arc::clone(&barrier);
                let att = Arc::clone(&attempts);
                let st = Arc::clone(&stop);
                std::thread::spawn(move || {
                    b.wait();
                    let mut sent_extra = 0usize;
                    while sent_extra < MAX_EXTRA && !st.load(Ordering::Acquire) {
                        let id = (CAPACITY + sent_extra) as u32;
                        if q.push(PluginParameterEvent::value(id, f64::from(id))) {
                            sent_extra += 1;
                        } else {
                            att.fetch_add(1, Ordering::Relaxed);
                            std::hint::spin_loop();
                        }
                    }
                    sent_extra
                })
            };

            barrier.wait();
            while attempts.load(Ordering::Relaxed) == 0 {
                std::hint::spin_loop();
            }

            let mut out = Vec::new();
            queue.drain(&mut out);

            assert!(
                out.len() <= CAPACITY,
                "single drain exceeded ring capacity: {} > {}",
                out.len(),
                CAPACITY
            );
            assert!(!out.is_empty());

            stop.store(true, Ordering::Release);
            let sent_extra = producer.join().unwrap();

            for _ in 0..1024 {
                if !queue.has_pending() {
                    break;
                }
                queue.drain(&mut out);
            }
            assert!(!queue.has_pending(), "pending events did not drain");
            assert_eq!(out.len(), CAPACITY + sent_extra);
        }
    }
}
