use crate::host::ui_thread::UiThread;
use std::sync::{Arc, RwLock, RwLockReadGuard};

/// The shell's UI thread, once it has registered its window host.
///
/// A VST3 component restart is a sequence of host-to-plugin lifecycle calls —
/// `setActive`, `getBusInfo`, `setBusArrangements`, `setupProcessing` — and the
/// format makes every one of them on the UI thread. This watcher is not that
/// thread, so it carries the restart there through the same lending seam the
/// editor commands use.
static UI_THREAD: RwLock<Option<Arc<dyn UiThread>>> = RwLock::new(None);

/// Name the thread a plugin's restarts are carried to — bus, reload and
/// latency alike. The shell's window host is that thread; registering a later
/// one replaces the first.
pub fn use_ui_thread(ui: Arc<dyn UiThread>) {
    *UI_THREAD
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(ui);
}

pub(crate) fn registered_ui_thread() -> Option<Arc<dyn UiThread>> {
    UI_THREAD
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Check a UI registration without parking the shell thread.
pub(crate) fn is_registered_ui_thread(ui: &Arc<dyn UiThread>) -> Result<bool, ()> {
    let registered = UI_THREAD.try_read().map_err(|_| ())?;
    Ok(registered
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, ui)))
}

/// Acquire a non-blocking read guard on the registered UI thread slot.
pub(super) fn try_read_ui_thread() -> Option<RwLockReadGuard<'static, Option<Arc<dyn UiThread>>>> {
    UI_THREAD.try_read().ok()
}

#[cfg(test)]
static UI_THREAD_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
pub(crate) struct RegisteredUiGuard {
    previous: Option<Arc<dyn UiThread>>,
    _guard: std::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
impl Drop for RegisteredUiGuard {
    fn drop(&mut self) {
        *UI_THREAD
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = self.previous.take();
    }
}

#[cfg(test)]
pub(crate) fn registered_ui_thread_guard(ui: Option<Arc<dyn UiThread>>) -> RegisteredUiGuard {
    let guard = UI_THREAD_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let previous = std::mem::replace(
        &mut *UI_THREAD
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
        ui,
    );
    RegisteredUiGuard {
        previous,
        _guard: guard,
    }
}
