//! Process-wide wake hints for pending parameter events and parameter flush
//! requests.

use std::sync::atomic::{AtomicBool, Ordering};

/// Process-wide hint that some queue has something in it.
///
/// A coalescing hint, never the record — each queue's ring is the record. It
/// exists so an idle session costs one atomic swap per drain interval instead of
/// a lock and a map walk, and a lost signal costs at most one interval of
/// latency because the next pass reads the queues anyway.
static PARAMETER_EVENTS_PENDING: AtomicBool = AtomicBool::new(false);

pub(super) fn signal_pending_parameter_events() {
    PARAMETER_EVENTS_PENDING.store(true, Ordering::Release);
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
