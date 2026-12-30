use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use super::task::UiThreadTask;

/// How long a worker waits for the shell's UI thread to take an editor call
/// before it withdraws it.
///
/// A worker waits here holding a plugin's control gate, and the main thread may
/// be blocked on that very gate — the one cycle the ordering rules above cannot
/// rule out. What ends it is this side giving up, so the bound is chosen against
/// what is waiting behind it: two seconds is the control timeout every editor
/// command already spends, so a hop can never outlast the claim it runs inside,
/// and the shell's own assertion keeps it clear of the deadline at which the
/// shell stops waiting for a graceful exit and kills every plugin mid-flight.
pub const EDITOR_UI_THREAD_DEADLINE: Duration = Duration::from_secs(2);

/// Why a call carried to the UI thread did not run there, or ran without
/// answering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UiThreadError {
    /// The UI thread did not take the call before the caller's deadline, and
    /// the call was withdrawn unrun.
    NotRunInTime,
    /// The UI thread ran the call but its answer never came back.
    Unanswered,
    /// The shell's own reason, text this crate does not generate.
    Shell(String),
}

impl fmt::Display for UiThreadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotRunInTime => {
                f.write_str("The shell's UI thread did not run the editor call in time")
            }
            Self::Unanswered => {
                f.write_str("The shell's UI thread ran the editor call without answering")
            }
            Self::Shell(reason) => f.write_str(reason),
        }
    }
}

impl std::error::Error for UiThreadError {}

/// A shell implementation's reason for not reaching its UI thread.
impl From<String> for UiThreadError {
    fn from(reason: String) -> Self {
        Self::Shell(reason)
    }
}

/// The shell's UI thread, as far as plugin editors are concerned.
///
/// Implemented by the same seam that owns the editor windows, because it is the
/// same shell and the same thread: a window may only be touched from the thread
/// that made it.
pub trait UiThread: Send + Sync {
    /// Whether the calling thread is the UI thread.
    ///
    /// A host with no thread of its own answers `true`: the caller's thread is
    /// the only one there is, so it is the one that will do the work.
    fn is_ui_thread(&self) -> bool {
        true
    }

    /// Hand `task` to the UI thread and wait until it has run, or report why it
    /// could not be.
    ///
    /// Returning `Ok` means the task ran; returning `Err` means it did not and
    /// never will. Neither answer may be given while the task is still running.
    ///
    /// An implementation with a real thread bounds this wait — see the module
    /// note on why the deadline is what breaks the reverse cycle — and
    /// [`UiThreadTask::withdraw`] is how it gives up without racing a task that
    /// started in the same instant.
    fn run_on_ui_thread(&self, task: &Arc<UiThreadTask>) -> Result<(), UiThreadError> {
        task.run();
        Ok(())
    }

    /// [`Self::run_on_ui_thread`], giving up once `deadline` has passed with the
    /// task not yet started, if that comes before the implementation's own.
    ///
    /// For a caller that serves every instance on a timer and must not stand
    /// behind one shell turn for longer than its tick allows: a withdrawn task
    /// never ran, so the caller retries it. A task the UI thread has started is
    /// still waited out, as [`Self::run_on_ui_thread`] does. The default is the
    /// unbounded wait, for an implementation that runs the task in place.
    fn run_on_ui_thread_within(
        &self,
        task: &Arc<UiThreadTask>,
        _deadline: Duration,
    ) -> Result<(), UiThreadError> {
        self.run_on_ui_thread(task)
    }

    /// Run, now, the runtime releases other threads have already posted to this
    /// UI thread and that its loop has not yet reached. Call it only on the UI
    /// thread. Every other posted task stays queued for the loop.
    ///
    /// For code that holds the UI thread for a long stretch and waits there for
    /// a worker whose own progress is a release hop onto it: the quit cascade
    /// runs synchronously on the UI thread, so the loop that would drain a
    /// worker's posted teardown cannot turn until the cascade returns. Releases
    /// only, because any other posted task is an editor call a worker made
    /// under its control claim, which the cascade has already closed the editors
    /// ahead of and cannot bound once running; its own deadline withdraws it.
    /// A host whose work runs inline, or which has no queue, has nothing posted
    /// and keeps this default.
    fn run_posted_releases(&self) {}
}
