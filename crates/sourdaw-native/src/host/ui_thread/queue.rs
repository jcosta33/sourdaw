use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use super::contract::UiThreadError;
use super::task::UiThreadTask;

/// A UI thread reached by posting work to a queue that an external pump drains.
///
/// The whole protocol a shell loop needs, with nothing shell-specific left in
/// it: post the work, wake the pump, wait for the deadline, and take the work
/// back if the wait expires. Waking is the caller's, because only it knows how
/// to reach its own loop.
///
/// Every answer this gives obeys [`UiThread::run_on_ui_thread`](super::UiThread::run_on_ui_thread)'s contract that
/// neither answer may be given while the task is still running. The single place
/// that could break it is giving up, and [`UiThreadTask::withdraw`] is what does
/// not: it blocks while the pump is inside the work, so a task that started an
/// instant before the deadline is reported as having run — which it did.
pub struct PostedUiThread {
    queued: Mutex<Vec<Arc<UiThreadTask>>>,
    deadline: Duration,
}

impl PostedUiThread {
    /// `deadline` is how long a caller waits before it takes its work back. See
    /// the module note on why this wait, and not the control gate's, is the one
    /// that yields.
    pub fn new(deadline: Duration) -> Self {
        Self {
            queued: Mutex::new(Vec::new()),
            deadline,
        }
    }

    /// Run everything posted so far. Called on the UI thread, by the pump.
    ///
    /// The queue is emptied before any work runs, so work posted from inside
    /// this pass waits for the next one rather than extending this one.
    pub fn drain(&self) {
        let queued = std::mem::take(&mut *self.lock());
        for task in queued {
            task.run();
        }
    }

    /// Run the posted releases and leave every other task queued, in its
    /// original order, for the pump. Called on the UI thread by a holder of it
    /// that cannot wait for the pump; see [`UiThread::run_posted_releases`](super::UiThread::run_posted_releases).
    pub fn drain_releases(&self) {
        let releases: Vec<Arc<UiThreadTask>> = {
            let mut queued = self.lock();
            let (releases, others) = std::mem::take(&mut *queued)
                .into_iter()
                .partition(|task| task.is_release());
            *queued = others;
            releases
        };
        for task in releases {
            task.run();
        }
    }

    /// Post `task`, wake the pump with `wake`, and wait until the task has run.
    pub fn post_and_wait(
        &self,
        task: &Arc<UiThreadTask>,
        wake: impl FnOnce() -> Result<(), UiThreadError>,
    ) -> Result<(), UiThreadError> {
        self.post_and_wait_within(task, self.deadline, wake)
    }

    /// [`Self::post_and_wait`], giving up at `deadline` when that comes before
    /// this queue's own. See [`UiThread::run_on_ui_thread_within`](super::UiThread::run_on_ui_thread_within).
    pub fn post_and_wait_within(
        &self,
        task: &Arc<UiThreadTask>,
        deadline: Duration,
        wake: impl FnOnce() -> Result<(), UiThreadError>,
    ) -> Result<(), UiThreadError> {
        let deadline = deadline.min(self.deadline);
        let (ran, waited) = mpsc::sync_channel(1);
        let inner = Arc::clone(task);
        let work = move || {
            inner.run();
            let _ = ran.send(());
        };
        // The wrapper is what the queue holds, so it carries the task's mark.
        let posted = if task.is_release() {
            UiThreadTask::new_release(work)
        } else {
            UiThreadTask::new(work)
        };
        self.lock().push(Arc::clone(&posted));

        if let Err(unreachable) = wake() {
            return self.give_up(&posted, unreachable);
        }

        if waited.recv_timeout(deadline).is_ok() {
            return Ok(());
        }

        self.give_up(&posted, UiThreadError::NotRunInTime)
    }

    /// Take the work back, and report `reason` only if there was work to take.
    ///
    /// A pump that ran the task and only then reported a failure — or that
    /// reached it a moment after the deadline — did the work, and the caller's
    /// answer is the truth about the work rather than about the wait.
    fn give_up(
        &self,
        posted: &Arc<UiThreadTask>,
        reason: UiThreadError,
    ) -> Result<(), UiThreadError> {
        self.lock().retain(|pending| !Arc::ptr_eq(pending, posted));
        if posted.withdraw() {
            return Err(reason);
        }
        Ok(())
    }

    /// A panic inside one task's work poisons the queue; the queue itself is
    /// just a list and the tasks in it are still runnable, so a later pass takes
    /// it rather than refusing every editor call for the life of the process.
    fn lock(&self) -> MutexGuard<'_, Vec<Arc<UiThreadTask>>> {
        self.queued
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
