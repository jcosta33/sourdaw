use std::sync::{Arc, Mutex, MutexGuard};

/// One closure waiting for its turn on the UI thread.
///
/// The closure sits behind a mutex its runner holds for the whole call, which
/// is what makes a deadline safe to have: a caller that gives up either
/// withdraws work that never started, or blocks in [`Self::withdraw`] until
/// work that did start has finished. It never comes back while the UI thread is
/// still inside a borrow the closure was lent.
pub struct UiThreadTask {
    work: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    release: bool,
}

impl UiThreadTask {
    pub fn new(work: impl FnOnce() + Send + 'static) -> Arc<Self> {
        Arc::new(Self {
            work: Mutex::new(Some(Box::new(work))),
            release: false,
        })
    }

    /// A task whose whole work is dropping a runtime on the UI thread.
    ///
    /// The mark is what lets a holder of the UI thread run releases and nothing
    /// else — see [`UiThread::run_posted_releases`](super::UiThread::run_posted_releases). Any other task may call into
    /// third-party code under a worker's control claim, with no bound the
    /// holder could charge it to.
    pub fn new_release(work: impl FnOnce() + Send + 'static) -> Arc<Self> {
        Arc::new(Self {
            work: Mutex::new(Some(Box::new(work))),
            release: true,
        })
    }

    pub fn is_release(&self) -> bool {
        self.release
    }

    /// Run the work, unless it was already withdrawn. Called on the UI thread.
    pub fn run(&self) {
        let mut slot = self.lock();
        if let Some(work) = slot.take() {
            work();
        }
    }

    /// Take the work back, and report whether there was any left to take.
    ///
    /// `false` means the UI thread got there first, and this call waited for it
    /// to finish rather than returning while it ran.
    pub fn withdraw(&self) -> bool {
        self.lock().take().is_some()
    }

    /// A panic inside the work poisons the slot; the slot is still empty and
    /// still says what it always said, so taking it back is the honest read.
    fn lock(&self) -> MutexGuard<'_, Option<Box<dyn FnOnce() + Send>>> {
        self.work
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
