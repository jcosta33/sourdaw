//! Process-wide hints and the published service-change model for hosted
//! instances.

use std::sync::atomic::{AtomicBool, Ordering};

/// Out-of-service reason published when a plugin refuses to start processing.
/// Both CLAP and VST3 pass the host's input through untouched on this path.
pub const PROCESSING_START_REFUSED_REASON: &str =
    "it refused to start processing; its blocks pass through unprocessed";

/// A change in whether the host serves a hosted instance, published once per
/// change by [`crate::traits::HostedPluginRuntime::take_service_change`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceChange {
    /// The host stopped serving the instance, for `reason`. Its blocks are
    /// passed through or silenced while this stands.
    OutOfService { reason: String },
    /// The instance is served again after an earlier `OutOfService`.
    BackInService,
}

impl ServiceChange {
    /// The change that takes an instance from the reason last published to the
    /// one it has now, or `None` when they are the same.
    pub fn between(published: &Option<String>, current: &Option<String>) -> Option<Self> {
        if published == current {
            return None;
        }
        Some(match current {
            Some(reason) => Self::OutOfService {
                reason: reason.clone(),
            },
            None => Self::BackInService,
        })
    }
}

/// Process-wide hint that some plugin latched a process failure, or lost its
/// first parameter value of a kind.
///
/// The same shape as the parameter-event hint and for the same reason: it is
/// recorded on the audio thread, which cannot name the instance without
/// allocating. A coalescing hint, never the record — each wrapper's own latch
/// or count is the record.
static PROCESS_REFUSAL_PENDING: AtomicBool = AtomicBool::new(false);

/// Raise the failure hint. **Called from the audio thread**, so it is one
/// release store and nothing else — and only on the first block that fails or
/// the first value lost, because the wrapper's own latch or count is what
/// decides there is news.
pub fn signal_pending_process_refusal() {
    PROCESS_REFUSAL_PENDING.store(true, Ordering::Release);
}

/// Read and clear the failure hint.
pub fn take_pending_process_refusal_signal() -> bool {
    PROCESS_REFUSAL_PENDING.swap(false, Ordering::AcqRel)
}

/// Process-wide hint that some plugin was taken out of service or put back.
///
/// A hint, never the record: each wrapper's own latched state is. It names no
/// instance because the audio thread that latches it cannot carry one.
static SERVICE_CHANGE_PENDING: AtomicBool = AtomicBool::new(false);

/// Raise the service-change hint. **Called from the audio thread** for the
/// processing refusals, so it is one release store and nothing else: it must
/// stay allocation-, lock- and log-free.
pub fn signal_pending_service_change() {
    SERVICE_CHANGE_PENDING.store(true, Ordering::Release);
}

/// Read and clear the service-change hint.
pub fn take_pending_service_change_signal() -> bool {
    SERVICE_CHANGE_PENDING.swap(false, Ordering::AcqRel)
}

/// Serialises every test that reads or clears the failure hint.
///
/// The hint is one process-wide flag shared by both backends, so two such tests
/// running side by side in the same binary would each consume the other's
/// signal.
#[cfg(test)]
pub(crate) static PROCESS_REFUSAL_HINT_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Serialises every test that asserts on the service-change hint, or raises it,
/// across both backends. Taken after a fixture's own lock and before
/// [`PROCESS_REFUSAL_HINT_TEST_LOCK`].
#[cfg(test)]
pub(crate) fn service_change_hint_test_guard() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
