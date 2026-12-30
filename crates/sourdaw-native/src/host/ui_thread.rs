//! Running one call on the shell's UI thread and waiting for it.
//!
//! Both hosted plugin formats make their editor lifecycle thread-affine: CLAP
//! marks the `gui` extension `[main-thread]`, and VST3 specifies `IPlugView` to
//! be driven from the thread that owns the parent window. On macOS `attached`
//! mutates the AppKit view hierarchy, which off the main thread is a crash
//! rather than a mistake. The command bodies run on the async executor's
//! workers, so an editor call has to be carried to the shell's thread and its
//! answer carried back.
//!
//! The same carry serves a runtime's construction and its teardown, which both
//! formats bind to the host's main thread as well: VST3 module entry, factory
//! use and component `initialize`, CLAP `plugin.init` and `destroy`. Off it a
//! plugin whose module startup builds a Qt application trips a macOS
//! main-queue assertion and takes the whole app down.
//!
//! Two rules keep that carry from deadlocking, and neither is optional.
//!
//! The first is that the gate stays behind. An editor command takes the
//! runtime owner's control gate on its own worker and only then hands the
//! plugin call over; the UI thread never waits for a control gate itself. The
//! other arrangement closes a cycle — the UI thread waiting on a gate whose
//! holder is waiting for the UI thread — and the app freezes with no way out.
//!
//! The audio access seam is the other way round: it does not cross the wait at
//! all. The worker hops holding only the gate, and the call claims the seam
//! when it lands on the UI thread, for as long as the plugin call itself
//! (`ControlVisit::on_ui_thread`). The seam is the one claim the audio thread
//! competes for, and a hop can wait for as long as the
//! shell's thread is busy; held across that wait, it skips the plugin's blocks
//! for the whole of it. Landed, the call makes a single non-blocking try at the
//! seam and the UI thread never waits for it: a plugin whose block hangs holds
//! the seam indefinitely, and the UI thread is the shell's one thread for every
//! window. A busy seam returns the call unrun to the worker, which still holds
//! the gate, backs off off the UI thread, and hops again until its own timeout.
//! A visit already on the UI thread (a window close, the quit cascade) has no
//! other thread to back off on, so it retries for a few milliseconds only
//! (`UI_THREAD_SEAM_WAIT`) before refusing.
//!
//! The second is that a call already on the UI thread runs there, inline. The
//! editor lifecycle re-enters the host from inside its own calls (a VST3 view
//! resizes the host window from inside `attached`), and posting that re-entry
//! to the thread it is already on would wait for a turn that cannot come until
//! it returns.
//!
//! Those two keep the ordinary path acyclic. What keeps the reverse one
//! survivable is that this wait is the bounded side of the pair: the shell's
//! own quit cascade runs on the UI thread and does claim control gates there,
//! so a worker holding a gate while waiting here is a cycle the ordering rules
//! alone cannot rule out. An implementation therefore gives up after a
//! deadline, which releases the claim and lets the UI thread through. The
//! control gate's own deadline is sized for a hung plugin, far beyond the
//! shell's force-exit deadline, so it cannot be the one to yield.

mod call;
mod contract;
mod queue;
mod task;

#[cfg(test)]
mod tests;

pub use call::call_on_ui_thread;
pub use call::call_on_ui_thread_within;
pub use call::lend_on_ui_thread;
pub use call::release_on_ui_thread;
pub use call::LentMut;
pub use call::LentRef;
pub use contract::UiThread;
pub use contract::UiThreadError;
pub use contract::EDITOR_UI_THREAD_DEADLINE;
pub use queue::PostedUiThread;
pub use task::UiThreadTask;
