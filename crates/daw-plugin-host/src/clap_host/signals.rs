//! Process-wide CLAP host wake hints and the locks that serialize their tests.

use std::sync::atomic::{AtomicBool, Ordering};

/// Process-wide hint that some plugin reported a new processing tail.
///
/// A hint, never the record — each instance's own flag is that. A lost signal
/// costs at most one drain interval, because the flag stays set until a control
/// pass takes it.
static TAIL_CHANGE_PENDING: AtomicBool = AtomicBool::new(false);

/// Raise the tail hint. **Called from the plugin's own audio thread**, so it is
/// one release store and nothing else.
pub fn signal_pending_tail_change() {
    TAIL_CHANGE_PENDING.store(true, Ordering::Release);
}

/// Read and clear the tail hint.
pub fn take_pending_tail_change_signal() -> bool {
    TAIL_CHANGE_PENDING.swap(false, Ordering::AcqRel)
}

/// Process-wide hint that some plugin asked something of its editor window: a
/// different size, to be shown or hidden, a closed editor, new resize hints.
///
/// A hint, never the record — each instance's own packed size slot is that. A
/// lost signal costs at most one drain interval, because the recorded size
/// stays until a drain pass applies it.
static EDITOR_RESIZE_PENDING: AtomicBool = AtomicBool::new(false);

/// Raise the editor-resize hint. **Called from the plugin's own thread** — CLAP
/// marks `gui.request_resize` `[thread-safe & !floating]`, so this may be the
/// audio thread — one release store and nothing else.
pub fn signal_pending_editor_resize() {
    EDITOR_RESIZE_PENDING.store(true, Ordering::Release);
}

/// Read and clear the editor-resize hint.
pub fn take_pending_editor_resize_signal() -> bool {
    EDITOR_RESIZE_PENDING.swap(false, Ordering::AcqRel)
}

/// Serialises every raiser of the process-wide tail hint against every asserter
/// of it. The hint is raised from this module's tests and from the wrapper's, so
/// the lock is crate-visible beside the hint it guards; `#[cfg(test)]` keeps it
/// out of production builds.
#[cfg(test)]
pub(crate) static TAIL_SIGNAL_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Serialises every raiser of the process-wide editor-resize hint against
/// every asserter of it, so one test's raise cannot stand in for another's
/// deleted one. Raisers live in more than one of this crate's test modules,
/// which is why the lock is crate-visible here beside the hint it guards;
/// `#[cfg(test)]` keeps it out of production builds.
#[cfg(test)]
pub(crate) static RESIZE_SIGNAL_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Serialises every test that reads or clears the restart hint, for the same
/// reason the resize lock exists: the hint is process-wide, and its raisers
/// live in more than one of this crate's test modules.
#[cfg(test)]
pub(crate) static LATENCY_REQUERY_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Process-wide hint that some plugin raised `clap_host.request_restart`.
///
/// A hint, never the record — each instance's own latency-dirty flag is that.
/// A lost signal costs at most one watcher interval, because the flag stays set
/// until a control pass takes it. The hint carries no instance id because the
/// raising callback is `[thread-safe]`: a plugin may raise it from inside
/// `process()`, where copying the id onto the heap is the allocation this
/// whole path exists to keep off the callback.
static LATENCY_REQUERY_PENDING: AtomicBool = AtomicBool::new(false);

/// Raise the restart hint. **Called from the plugin's own thread — CLAP marks
/// `request_restart` `[thread-safe]`, so this may be the audio thread — so it
/// is one release store and nothing else.**
pub fn signal_pending_latency_requery() {
    LATENCY_REQUERY_PENDING.store(true, Ordering::Release);
}

/// Read and clear the restart hint.
pub fn take_pending_latency_requery_signal() -> bool {
    LATENCY_REQUERY_PENDING.swap(false, Ordering::AcqRel)
}

/// Process-wide hint that some plugin raised `clap_host.request_callback`.
///
/// A hint, never the record — each instance's own pending flag is that. A lost
/// signal costs at most one watcher interval, because the flag stays set until
/// a control visit takes it. The hint carries no instance id because the raising
/// callback is `[thread-safe]`: a plugin may raise it from inside `process()`,
/// where copying the id onto the heap is the allocation this path exists to keep
/// off the calling thread.
static MAIN_THREAD_CALLBACK_PENDING: AtomicBool = AtomicBool::new(false);

/// Raise the main-thread callback hint. **Called from the plugin's own thread —
/// CLAP marks `request_callback` `[thread-safe]`, so this may be the audio
/// thread — so it is one release store and nothing else.**
pub fn signal_pending_main_thread_callback() {
    MAIN_THREAD_CALLBACK_PENDING.store(true, Ordering::Release);
}

/// Read and clear the main-thread callback hint.
pub fn take_pending_main_thread_callback_signal() -> bool {
    MAIN_THREAD_CALLBACK_PENDING.swap(false, Ordering::AcqRel)
}

/// Serialises every test that raises or reads the main-thread callback hint,
/// for the same reason the restart lock exists: the hint is process-wide.
#[cfg(test)]
pub(crate) static MAIN_THREAD_CALLBACK_SIGNAL_TEST_LOCK: std::sync::Mutex<()> =
    std::sync::Mutex::new(());
