use crate::host::ui_thread::UiThread;
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, TryLockError};

/// Take a lock whose data stays usable after a panic elsewhere.
///
/// Every store here is a plain map or vec: a thread that panicked mid-write left
/// it consistent enough to keep serving, and refusing to read it would turn one
/// panic into a whole subsystem — teardown included — that can never run again.
pub(crate) fn locked_or_poisoned<Value>(lock: &Mutex<Value>) -> MutexGuard<'_, Value> {
    match lock.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Take a store's lock, refusing rather than parking when this is the shell's
/// UI thread.
///
/// `None` means the store was busy and the caller must do without it. Only the
/// UI thread refuses. No path holds the command-owned store across a plugin
/// call — every dormant call clones its runtime out first — but a holder that
/// ever did would be waiting on this very thread for its editor call, and the
/// refusal keeps that from becoming a wait the shell only leaves through its
/// force-exit. Every other caller is a worker, and a worker waiting closes no
/// cycle.
///
/// A poisoned store is still handed over, for the reason
/// [`locked_or_poisoned`] gives: teardown is exactly what must survive a panic
/// somewhere else.
pub(super) fn claimed_unless_the_ui_thread_would_park<'store, Value, Ui: UiThread + ?Sized>(
    lock: &'store Mutex<Value>,
    ui: &Ui,
) -> Option<MutexGuard<'store, Value>> {
    if !ui.is_ui_thread() {
        return Some(locked_or_poisoned(lock));
    }

    match lock.try_lock() {
        Ok(guard) => Some(guard),
        Err(TryLockError::WouldBlock) => None,
        Err(TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
    }
}

/// Empty a store into a vec of its values, every one handed back **undropped**.
///
/// Dropping a plugin instance runs the plugin's own teardown — third-party code
/// of unbounded duration — and running that inside the store's critical section
/// parks every other plugin command for its whole length. So the values leave
/// the guard alive and the caller drops them outside it, the discipline
/// [`sweep_retired_runtimes`] keeps for the retirement vec.
pub(super) fn take_store_values<Value>(store: &mut HashMap<String, Value>) -> Vec<Value> {
    std::mem::take(store).into_values().collect()
}
