use super::*;

/// Quit cancels a render nobody can cancel by id, refuses every later one,
/// and gives up waiting once the stop budget is spent, reporting the render
/// that is still holding its slot.
#[test]
fn the_cascade_cancels_every_offline_render_and_reports_one_that_outlives_its_budget() {
    use crate::commands::offline_plugins::{InFlightRender, OFFLINE_RENDER_CLOSED};

    let state = AppState::default();
    let render = InFlightRender::begin(&state, None).expect("a render is admitted");

    // Every charge is measured, so the budget is spent only once at least
    // that much wall clock has passed.
    let started = Instant::now();
    let report = shutdown_with_wait(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&NoWindowHost),
        sleep_one_poll,
    );
    let waited = started.elapsed();

    assert!(render.control().is_cancelled(), "quit cancels the render");
    assert_eq!(report.offline_renders_left_running, 1);
    assert!(
        waited >= OFFLINE_RENDER_STOP_BUDGET,
        "the cascade waited its whole stop budget for the render: {waited:?}"
    );
    let Err(refusal) = InFlightRender::begin(&state, Some("late".to_string())) else {
        panic!("a render after quit is refused");
    };
    assert!(
        refusal.to_string().starts_with(OFFLINE_RENDER_CLOSED),
        "{refusal}"
    );
    drop(render);
}

/// How long one drain of [`SlowPostedWork`] takes while it is slow: a
/// heavy plugin's teardown, run inline by the quit thread.
const SLOW_POSTED_WORK: Duration = Duration::from_millis(300);

/// How many drains are slow before the posted queue runs dry, so a wait
/// that never charges the drain still ends, late, rather than hanging.
const SLOW_DRAINS: usize = 8;

/// How many drains end a wait that never stops, with a named failure
/// rather than a drain log that grows until the process runs out of
/// memory. Far above any drain count a stopping wait reaches.
const RUNAWAY_DRAINS: usize = 10_000;

/// A UI thread whose posted work takes [`SLOW_POSTED_WORK`] on each of
/// its first [`SLOW_DRAINS`] drains, recording how long every drain really
/// took: a sleep has a floor and no ceiling, so the test judges the wait
/// against these measurements, never against the sleep it asked for.
#[derive(Default)]
struct SlowPostedWork {
    drain_durations: std::sync::Mutex<Vec<Duration>>,
}

impl UiThread for SlowPostedWork {
    fn run_posted_releases(&self) {
        let started = Instant::now();
        let drain = self
            .drain_durations
            .lock()
            .expect("the drain log is not poisoned")
            .len();
        assert!(
            drain < RUNAWAY_DRAINS,
            "the wait never stopped draining: {drain} drains"
        );
        if drain < SLOW_DRAINS {
            thread::sleep(SLOW_POSTED_WORK);
        }
        self.drain_durations
            .lock()
            .expect("the drain log is not poisoned")
            .push(started.elapsed());
    }
}

/// The posted work the quit thread runs while it waits is charged to the
/// stop budget with the polls: a render whose instances take longer to
/// build or release than the budget costs the exit the budget plus one
/// drain, not every drain the wait would otherwise go on running.
#[test]
fn the_quit_wait_charges_the_posted_work_it_runs_to_its_stop_budget() {
    use crate::commands::offline_plugins::InFlightRender;

    let state = AppState::default();
    let render = InFlightRender::begin(&state, None).expect("a render is admitted");
    let ui = SlowPostedWork::default();

    let left_running = stop_offline_renders(&state, &ui, &mut |poll| poll);

    assert_eq!(left_running, 1, "the held render is reported");
    let drain_durations = ui
        .drain_durations
        .lock()
        .expect("the drain log is not poisoned")
        .clone();
    let drains = drain_durations.len();
    let drains_inside_the_budget = OFFLINE_RENDER_STOP_BUDGET
        .as_millis()
        .div_ceil(SLOW_POSTED_WORK.as_millis()) as usize;
    assert!(
        drains <= drains_inside_the_budget,
        "the wait stopped draining once the budget was spent: {drains} drains"
    );
    let spent_before_the_last_drain: Duration =
        drain_durations.iter().take(drains.saturating_sub(1)).sum();
    assert!(
        spent_before_the_last_drain < OFFLINE_RENDER_STOP_BUDGET,
        "a drain started only while budget remained: {drain_durations:?}"
    );
    drop(render);
}
