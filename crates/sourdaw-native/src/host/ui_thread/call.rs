use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::contract::{UiThread, UiThreadError};
use super::task::UiThreadTask;

/// Run `work` on the UI thread and return what it produced.
///
/// Inline when the caller already is the UI thread — see the module note for
/// why that is a correctness rule and not an optimisation.
pub fn call_on_ui_thread<Ui: UiThread + ?Sized, Produced: Send + 'static>(
    ui: &Ui,
    work: impl FnOnce() -> Produced + Send + 'static,
) -> Result<Produced, UiThreadError> {
    call_marked_on_ui_thread(ui, UiThreadTask::new, None, work)
}

/// [`call_on_ui_thread`], withdrawing the work if the UI thread has not started
/// it by `deadline`. See [`UiThread::run_on_ui_thread_within`].
pub fn call_on_ui_thread_within<Ui: UiThread + ?Sized, Produced: Send + 'static>(
    ui: &Ui,
    deadline: Duration,
    work: impl FnOnce() -> Produced + Send + 'static,
) -> Result<Produced, UiThreadError> {
    call_marked_on_ui_thread(ui, UiThreadTask::new, Some(deadline), work)
}

fn call_marked_on_ui_thread<Ui: UiThread + ?Sized, Produced: Send + 'static>(
    ui: &Ui,
    make_task: fn(Box<dyn FnOnce() + Send>) -> Arc<UiThreadTask>,
    deadline: Option<Duration>,
    work: impl FnOnce() -> Produced + Send + 'static,
) -> Result<Produced, UiThreadError> {
    if ui.is_ui_thread() {
        return Ok(work());
    }

    let (answer, answered) = mpsc::sync_channel(1);
    let task = make_task(Box::new(move || {
        let _ = answer.send(work());
    }));
    match deadline {
        Some(deadline) => ui.run_on_ui_thread_within(&task, deadline)?,
        None => ui.run_on_ui_thread(&task)?,
    }

    answered.try_recv().map_err(|_| UiThreadError::Unanswered)
}

/// Drop `value` on the UI thread, or hand it back with the reason it could not
/// be.
///
/// Dropping a hosted runtime is a plugin's teardown — CLAP `deactivate` and
/// `destroy`, VST3 `setActive(false)`, `terminate` and the module's exit — and
/// both formats bind those to the main thread. [`call_on_ui_thread`] cannot
/// carry it: a call it gives up on is withdrawn by dropping its closure on the
/// caller's thread, which would run the very teardown this exists to move. Here
/// the value waits in a slot the closure only empties, so a hop that never ran
/// leaves the value where the caller can take it back and try again later.
pub fn release_on_ui_thread<Ui, Value>(ui: &Ui, value: Value) -> Result<(), (Value, UiThreadError)>
where
    Ui: UiThread + ?Sized,
    Value: Send + 'static,
{
    let slot = Arc::new(Mutex::new(Some(value)));
    let released = Arc::clone(&slot);
    let outcome = call_marked_on_ui_thread(ui, release_task, None, move || {
        let value = take_slot(&released);
        drop(value);
    });
    match (outcome, take_slot(&slot)) {
        (Err(reason), Some(value)) => Err((value, reason)),
        // The closure emptied the slot, so the drop ran on the UI thread
        // whatever the hop reported about its own wait.
        _ => Ok(()),
    }
}

fn release_task(work: Box<dyn FnOnce() + Send>) -> Arc<UiThreadTask> {
    UiThreadTask::new_release(work)
}

/// Empty the slot, ignoring poison: a panic inside the value's own drop has
/// already taken it out, and what is left still says what it always said.
fn take_slot<Value>(slot: &Mutex<Option<Value>>) -> Option<Value> {
    slot.lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
}

/// A `&mut` lent to the UI thread for exactly one call.
///
/// The borrow itself cannot cross: it is neither `Send` nor `'static`, and a
/// plugin runtime is `Send` only through the access seam that hands this
/// borrow out. What makes the lend sound is that [`call_on_ui_thread`] does not
/// return until the closure has run or been withdrawn unrun, so the lender is
/// parked for every instant the borrow is readable anywhere else.
pub struct LentMut<Value: ?Sized>(*mut Value);

// SAFETY: the pointer is only ever dereferenced inside one `call_on_ui_thread`,
// whose caller holds the `&mut` it came from and is blocked for that call's
// whole duration. No second reference to the value exists while it is used.
unsafe impl<Value: ?Sized> Send for LentMut<Value> {}

impl<Value: ?Sized> LentMut<Value> {
    pub fn new(value: &mut Value) -> Self {
        Self(value)
    }

    /// Take the lent borrow back up on the other thread.
    ///
    /// By value, so one lend is one use.
    ///
    /// # Safety
    /// Call only from inside the [`call_on_ui_thread`] this lend was made for,
    /// which is the only window in which the lender is parked.
    pub unsafe fn with<Produced>(self, use_it: impl FnOnce(&mut Value) -> Produced) -> Produced {
        // SAFETY: the caller's contract above.
        use_it(unsafe { &mut *self.0 })
    }
}

/// A shared borrow lent to the UI thread for exactly one call.
///
/// [`LentMut`]'s shared twin, for a target that is `Sync` and so may be read
/// from another thread, but whose borrow is not `'static`. Sound for the same
/// reason: [`call_on_ui_thread`] does not return until the closure has run or
/// been withdrawn unrun, so the lender — and the value it borrowed — outlives
/// every use made here.
pub struct LentRef<Value: ?Sized + Sync>(*const Value);

// SAFETY: `Value: Sync`, so a `&Value` may be used from any thread; the pointer
// is only dereferenced inside one `call_on_ui_thread` whose caller holds the
// borrow it came from and is blocked for that call's whole duration.
unsafe impl<Value: ?Sized + Sync> Send for LentRef<Value> {}

impl<Value: ?Sized + Sync> LentRef<Value> {
    pub fn new(value: &Value) -> Self {
        Self(value)
    }

    /// Take the lent borrow back up on the other thread.
    ///
    /// # Safety
    /// Call only from inside the [`call_on_ui_thread`] this lend was made for,
    /// which is the only window in which the lender is parked.
    pub unsafe fn with<Produced>(self, use_it: impl FnOnce(&Value) -> Produced) -> Produced {
        // SAFETY: the caller's contract above.
        use_it(unsafe { &*self.0 })
    }
}

/// Make one call against `target` on the UI thread, and wait for it.
///
/// The caller keeps whatever claim produced the `&mut` on its own thread for the
/// whole wait; only the call crosses. The borrow crosses with it as a
/// [`LentMut`] rather than as a reference, because a plugin runtime is reachable
/// across threads only through the access seam that produced this `&mut` — and
/// what makes the lend sound is that this does not return until the call has run
/// or been withdrawn unrun.
///
/// Not for a call into a registered runtime's editor: the `&mut` comes from the
/// audio access seam, which this would hold across the wait. Those go through
/// `ControlVisit::on_ui_thread`, which claims the seam only once the call has
/// landed, with one try and no wait.
pub fn lend_on_ui_thread<Ui, Target, Produced>(
    ui: &Ui,
    target: &mut Target,
    call: impl FnOnce(&mut Target) -> Produced + Send + 'static,
) -> Result<Produced, UiThreadError>
where
    Ui: UiThread + ?Sized,
    Target: ?Sized + 'static,
    Produced: Send + 'static,
{
    let lent = LentMut::new(target);
    call_on_ui_thread(ui, move || {
        // SAFETY: the borrow is lent for exactly this call, and `call_on_ui_thread`
        // parks the lender for every instant it is readable here.
        unsafe { lent.with(call) }
    })
}
