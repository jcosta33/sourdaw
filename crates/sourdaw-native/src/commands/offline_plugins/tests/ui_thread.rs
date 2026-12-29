//! The counting UI-thread double counts a task before its caller is answered.

use super::support::*;
use super::*;

/// Every count below is read straight after the call that ran the task
/// returns, so a task has to be counted before its caller is answered.
///
/// The window between the answer and a late count is a few instructions, so
/// the loop runs with half the cores kept busy: preempting the UI thread inside
/// it is what a loaded CI runner does. The other half, and the time bound, are
/// for the tests of this process running beside it, several of which hold
/// wall-clock deadlines.
#[test]
fn a_ui_thread_task_is_counted_before_its_caller_is_answered() {
    const ROUND_TRIPS: usize = 20_000;
    const LOAD_BOUND: std::time::Duration = std::time::Duration::from_millis(500);
    let cores = thread::available_parallelism().map_or(2, usize::from);
    let _load = SpinLoad::start((cores / 2).max(1));
    let ui = Arc::new(RecordingUiThread::start());
    let started = std::time::Instant::now();

    for expected in 1..=ROUND_TRIPS {
        if started.elapsed() > LOAD_BOUND {
            break;
        }
        ui.run_on_ui_thread(&UiThreadTask::new(|| {}))
            .expect("the UI thread runs the task");
        assert_eq!(
            ui.tasks_run(),
            expected,
            "an answered task must already be counted"
        );
    }
}
