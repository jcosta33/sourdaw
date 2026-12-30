use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, ThreadId};
use std::time::Duration;

/// A UI thread that runs every task on one dedicated thread of its own,
/// which is how a shell's main loop behaves.
struct DedicatedUiThread {
    work: mpsc::Sender<Arc<UiThreadTask>>,
    thread_id: ThreadId,
    thread: Option<thread::JoinHandle<()>>,
}

impl DedicatedUiThread {
    fn start() -> Self {
        let (work, queued) = mpsc::channel::<Arc<UiThreadTask>>();
        let (announce, announced) = mpsc::channel();
        let thread = thread::spawn(move || {
            announce
                .send(thread::current().id())
                .expect("the UI thread must announce itself");
            while let Ok(task) = queued.recv() {
                task.run();
            }
        });
        let thread_id = announced.recv().expect("the UI thread must start");
        Self {
            work,
            thread_id,
            thread: Some(thread),
        }
    }
}

impl Drop for DedicatedUiThread {
    fn drop(&mut self) {
        let (closed, _) = mpsc::channel();
        drop(std::mem::replace(&mut self.work, closed));
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl UiThread for DedicatedUiThread {
    fn is_ui_thread(&self) -> bool {
        thread::current().id() == self.thread_id
    }

    fn run_on_ui_thread(&self, task: &Arc<UiThreadTask>) -> Result<(), UiThreadError> {
        // A real shell's loop cannot answer this either — it would be
        // waiting for the turn the caller is holding — but it would hang
        // rather than say so, and a hang proves nothing about what broke.
        if self.is_ui_thread() {
            return Err(UiThreadError::Shell(
                "a task posted from the UI thread waits for its own turn".to_string(),
            ));
        }
        let (done, waited) = mpsc::sync_channel(1);
        let queued = Arc::clone(task);
        self.work
            .send(UiThreadTask::new(move || {
                queued.run();
                let _ = done.send(());
            }))
            .map_err(|_| "the UI thread is gone".to_string())?;
        waited
            .recv()
            .map_err(|_| UiThreadError::Shell("the UI thread never answered".to_string()))
    }
}

/// The releases-only drain runs what is a release and leaves every other
/// task queued, in the order it was posted, for the pump.
#[test]
fn draining_releases_leaves_other_tasks_queued_in_order() {
    let posted = Arc::new(PostedUiThread::new(Duration::from_secs(10)));
    let log = Arc::new(Mutex::new(Vec::<&'static str>::new()));

    thread::scope(|scope| {
        // Posted one at a time, so the queue order is the order named.
        for (name, release) in [
            ("first-call", false),
            ("release", true),
            ("second-call", false),
        ] {
            let (queued, was_queued) = mpsc::channel();
            let entry = Arc::clone(&log);
            let work = move || entry.lock().expect("log").push(name);
            let task = if release {
                UiThreadTask::new_release(work)
            } else {
                UiThreadTask::new(work)
            };
            let queue = Arc::clone(&posted);
            scope.spawn(move || {
                let _ = queue.post_and_wait(&task, || {
                    queued.send(()).expect("announce the post");
                    Ok(())
                });
            });
            was_queued
                .recv_timeout(Duration::from_secs(5))
                .expect("the task must be queued");
        }

        posted.drain_releases();
        assert_eq!(*log.lock().expect("log"), ["release"]);

        posted.drain();
        assert_eq!(
            *log.lock().expect("log"),
            ["release", "first-call", "second-call"],
            "the tasks the releases-only drain skipped keep their order"
        );
    });
}

/// The whole point of the seam: a call made on a worker runs somewhere else.
#[test]
fn a_call_made_off_the_ui_thread_runs_on_it() {
    let ui = DedicatedUiThread::start();

    let ran_on = call_on_ui_thread(&ui, || thread::current().id()).expect("the task runs");

    assert_eq!(ran_on, ui.thread_id);
    assert_ne!(
        ran_on,
        thread::current().id(),
        "the fake UI thread must not be this one, or this test proves nothing"
    );
}

/// The re-entrancy rule. A VST3 view resizes its host window from inside
/// `attached`, which is already running on the UI thread — posting that
/// resize would wait for a turn the attach itself is holding up.
#[test]
fn a_call_already_on_the_ui_thread_runs_there_rather_than_waiting_for_a_turn() {
    let ui = Arc::new(DedicatedUiThread::start());
    let reached_again = Arc::clone(&ui);

    let nested = call_on_ui_thread(ui.as_ref(), move || {
        call_on_ui_thread(reached_again.as_ref(), || thread::current().id())
    })
    .expect("the outer task runs")
    .expect("a nested call must not wait for the turn the outer one is holding");

    assert_eq!(
        nested, ui.thread_id,
        "a nested call must run on the thread it was already on"
    );
}

/// A host that reports the caller's thread as the UI thread, which is what
/// every implementation does once it is already on it.
struct InlineWhenAsked;

impl UiThread for InlineWhenAsked {}

/// A host with no separate thread runs the work where it stands, so an
/// editor path that never reaches a shell still behaves.
#[test]
fn a_host_with_no_ui_thread_of_its_own_runs_the_work_in_place() {
    let ran_on = call_on_ui_thread(&InlineWhenAsked, || thread::current().id())
        .expect("the task runs in place");

    assert_eq!(ran_on, thread::current().id());
}

/// The deadline's half of the contract: work the UI thread never got to is
/// taken back, and taking it back is what guarantees it will not run later
/// against a borrow the caller has already given up.
#[test]
fn work_the_ui_thread_never_reached_is_withdrawn_unrun() {
    let ran = Arc::new(AtomicBool::new(false));
    let marker = Arc::clone(&ran);
    let task = UiThreadTask::new(move || marker.store(true, Ordering::Release));

    assert!(task.withdraw(), "unrun work must be there to withdraw");
    task.run();

    assert!(
        !ran.load(Ordering::Acquire),
        "withdrawn work must never run afterwards"
    );
}

/// The other half: work that already ran cannot be withdrawn, so a caller
/// that reaches its deadline in the same instant learns it happened.
#[test]
fn work_the_ui_thread_already_ran_cannot_be_withdrawn() {
    let task = UiThreadTask::new(|| {});

    task.run();

    assert!(!task.withdraw());
}

fn marked_when_run() -> (Arc<UiThreadTask>, Arc<AtomicBool>) {
    let ran = Arc::new(AtomicBool::new(false));
    let marker = Arc::clone(&ran);
    (
        UiThreadTask::new(move || marker.store(true, Ordering::Release)),
        ran,
    )
}

/// The reason the wait is bounded at all. A main thread parked on something
/// else — a control gate whose holder is this very caller — never reaches
/// the pump, and a caller that waited forever would hold that gate forever.
///
/// Asserted from another thread on purpose: a caller that never gives up
/// hangs rather than fails, and the failure has to be the missing answer.
#[test]
fn a_pump_that_never_runs_the_work_gives_up_inside_the_deadline() {
    let ui = Arc::new(PostedUiThread::new(Duration::from_millis(50)));
    let (task, ran) = marked_when_run();

    let posting = Arc::clone(&ui);
    let posted = Arc::clone(&task);
    let (answer, answered) = mpsc::channel();
    thread::spawn(move || {
        let _ = answer.send(posting.post_and_wait(&posted, || Ok(())));
    });

    let given_up = answered
        .recv_timeout(Duration::from_secs(5))
        .expect("a call whose pump never runs must give up rather than wait forever");

    assert!(
        given_up.is_err(),
        "work that never ran must be reported as work that never ran"
    );
    ui.drain();
    assert!(
        !ran.load(Ordering::Acquire),
        "withdrawn work must never run afterwards, or it writes through a borrow the caller has given back"
    );
}

/// The withdrawal race, from the side that loses it. The pump is *inside*
/// the work when the deadline passes, so the caller must wait it out and
/// report success — returning `Err` here would tell the caller its borrow is
/// free while the UI thread is still writing through it.
#[test]
fn work_the_pump_started_before_the_deadline_is_waited_out_and_reported_as_run() {
    let ui = Arc::new(PostedUiThread::new(Duration::from_millis(50)));
    let (release, released) = mpsc::channel::<()>();
    let finished = Arc::new(AtomicBool::new(false));
    let marker = Arc::clone(&finished);
    let task = UiThreadTask::new(move || {
        // Still running when the caller's deadline passes, which is the
        // whole race.
        let _ = released.recv();
        marker.store(true, Ordering::Release);
    });
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(150));
        let _ = release.send(());
    });

    let pumping = Arc::clone(&ui);
    let answer = ui.post_and_wait(&task, move || {
        thread::spawn(move || pumping.drain());
        Ok(())
    });

    assert!(
        finished.load(Ordering::Acquire),
        "the caller must not come back while the UI thread is still inside the work"
    );
    assert_eq!(
        answer,
        Ok(()),
        "work the UI thread ran is work that ran, whatever the wait did"
    );
}

/// A pump that took the work and only then reported itself unreachable did
/// the work. Answering `Err` would have the caller treat a completed editor
/// call as one that never happened.
#[test]
fn a_wake_that_fails_after_the_work_already_ran_reports_success() {
    let ui = PostedUiThread::new(Duration::from_secs(5));
    let (task, ran) = marked_when_run();

    let answer = ui.post_and_wait(&task, || {
        ui.drain();
        Err(UiThreadError::Shell("the shell's loop is gone".to_string()))
    });

    assert!(ran.load(Ordering::Acquire), "the pump ran the work");
    assert_eq!(
        answer,
        Ok(()),
        "a wake that failed after the work ran did not lose the work"
    );
}

/// The other side of the same branch: a pump that never took the work is a
/// real failure, and the work must be gone by the time it is reported.
#[test]
fn a_wake_that_fails_before_the_work_runs_reports_the_failure_and_withdraws_it() {
    let ui = PostedUiThread::new(Duration::from_secs(5));
    let (task, ran) = marked_when_run();

    let answer = ui.post_and_wait(&task, || {
        Err(UiThreadError::Shell("the shell's loop is gone".to_string()))
    });

    assert_eq!(
        answer,
        Err(UiThreadError::Shell("the shell's loop is gone".to_string()))
    );
    assert_eq!(answer.unwrap_err().to_string(), "the shell's loop is gone");
    ui.drain();
    assert!(
        !ran.load(Ordering::Acquire),
        "work reported as never having run must not run on a later pass"
    );
}

/// A value whose drop records the thread that ran it, standing in for a
/// plugin runtime whose drop is the plugin's own teardown.
struct DropRecorder(Arc<Mutex<Vec<ThreadId>>>);

impl Drop for DropRecorder {
    fn drop(&mut self) {
        self.0
            .lock()
            .expect("drop log")
            .push(thread::current().id());
    }
}

/// The release's whole purpose: the drop happens on the UI thread, not on
/// the caller's.
#[test]
fn a_released_value_is_dropped_on_the_ui_thread() {
    let ui = DedicatedUiThread::start();
    let dropped_on = Arc::new(Mutex::new(Vec::new()));

    release_on_ui_thread(&ui, DropRecorder(Arc::clone(&dropped_on)))
        .map_err(|(_, reason)| reason)
        .expect("the release runs");

    assert_ne!(ui.thread_id, thread::current().id());
    assert_eq!(*dropped_on.lock().expect("drop log"), [ui.thread_id]);
}

/// A hop that never lands must hand the value back undropped. Withdrawing
/// a closure that owned it would drop it right here, on the caller's
/// thread — the very teardown the release exists to move.
#[test]
fn a_release_whose_hop_never_lands_hands_the_value_back_undropped() {
    struct Refusing;
    impl UiThread for Refusing {
        fn is_ui_thread(&self) -> bool {
            false
        }
        fn run_on_ui_thread(&self, _task: &Arc<UiThreadTask>) -> Result<(), UiThreadError> {
            Err(UiThreadError::Shell("the shell's loop is gone".to_string()))
        }
    }
    let dropped_on = Arc::new(Mutex::new(Vec::new()));

    let (value, reason) =
        release_on_ui_thread(&Refusing, DropRecorder(Arc::clone(&dropped_on)))
            .expect_err("a refused hop cannot have released anything");

    assert_eq!(
        reason,
        UiThreadError::Shell("the shell's loop is gone".to_string())
    );
    assert_eq!(reason.to_string(), "the shell's loop is gone");
    assert!(
        dropped_on.lock().expect("drop log").is_empty(),
        "the value must come back whole, not be dropped on the way"
    );
    drop(value);
}
