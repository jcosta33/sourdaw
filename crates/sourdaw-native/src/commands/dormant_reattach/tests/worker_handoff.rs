use std::sync::{Arc, Mutex};

use super::super::{let_go_off_this_thread, pass_on_upgraded_owner};
use crate::host::ui_thread::UiThread;

/// A value whose drop records the thread that ran it, standing in for the
/// singletons whose last drop tears every hosted runtime down.
struct DropRecorder(Arc<Mutex<Vec<std::thread::ThreadId>>>);

impl Drop for DropRecorder {
    fn drop(&mut self) {
        self.0
            .lock()
            .expect("drop log")
            .push(std::thread::current().id());
    }
}

/// Runs each task on a thread of its own, so a drop it carries is
/// distinguishable from one on the caller's thread.
struct SpawningUiThread;

impl UiThread for SpawningUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<crate::host::ui_thread::UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        let task = Arc::clone(task);
        std::thread::spawn(move || task.run())
            .join()
            .expect("the UI thread's task ends cleanly");
        Ok(())
    }
}

/// The owner finalized during a pass leaves the worker holding the last
/// reference, and its drop is every hosted runtime's teardown: it must
/// never run on the worker. Mutation: drop `held` in place, and the drop
/// log names this thread.
#[test]
fn the_worker_hands_a_last_reference_to_the_ui_thread_rather_than_dropping_it() {
    let dropped_on = Arc::new(Mutex::new(Vec::new()));

    let_go_off_this_thread(
        Arc::new(DropRecorder(Arc::clone(&dropped_on))),
        Some(&SpawningUiThread),
    );

    let dropped_on = dropped_on.lock().expect("drop log");
    assert_eq!(dropped_on.len(), 1, "the last reference was released");
    assert_ne!(
        dropped_on[0],
        std::thread::current().id(),
        "and not on the worker"
    );
}

/// A reference the owner still shares is simply let go: the owner's drop
/// stays the last one, on its own thread. With no UI thread at all the
/// last reference is never dropped here.
#[test]
fn the_worker_lets_go_of_a_shared_reference_and_never_drops_a_last_one_itself() {
    let dropped_on = Arc::new(Mutex::new(Vec::new()));
    let owner = Arc::new(DropRecorder(Arc::clone(&dropped_on)));

    let_go_off_this_thread(Arc::clone(&owner), Some(&SpawningUiThread));
    assert!(dropped_on.lock().expect("drop log").is_empty());
    assert_eq!(Arc::strong_count(&owner), 1, "only the owner's is left");

    let_go_off_this_thread(owner, None);
    assert!(
        dropped_on.lock().expect("drop log").is_empty(),
        "a last reference with no UI thread to take it is not dropped here"
    );
}

/// The turn the worker runs hands the last reference to the UI thread: the
/// owner finalizes while the pass runs, so the upgraded reference is the
/// last. Mutation: replace the let-go in `pass_on_upgraded_owner` with a
/// plain `drop`, and the drop log names this thread.
#[test]
fn a_worker_turn_that_ends_holding_the_last_reference_hands_it_to_the_ui_thread() {
    let dropped_on = Arc::new(Mutex::new(Vec::new()));
    let owner = Arc::new(DropRecorder(Arc::clone(&dropped_on)));
    let weak = Arc::downgrade(&owner);
    let owners_reference = Mutex::new(Some(owner));

    let flow = pass_on_upgraded_owner(&weak, Some(&SpawningUiThread), |_| {
        drop(owners_reference.lock().expect("owner slot").take());
        assert!(
            dropped_on.lock().expect("drop log").is_empty(),
            "the pass's own reference keeps the owner alive"
        );
    });

    assert!(flow.is_continue());
    let dropped_on = dropped_on.lock().expect("drop log");
    assert_eq!(dropped_on.len(), 1, "the last reference was released");
    assert_ne!(
        dropped_on[0],
        std::thread::current().id(),
        "and not on the worker"
    );
}

#[test]
fn a_worker_turn_with_no_owner_left_ends_the_worker_without_a_pass() {
    let weak = Arc::downgrade(&Arc::new(DropRecorder(Arc::default())));

    let flow = pass_on_upgraded_owner(&weak, None, |_| panic!("no owner, no pass"));

    assert!(flow.is_break());
}
