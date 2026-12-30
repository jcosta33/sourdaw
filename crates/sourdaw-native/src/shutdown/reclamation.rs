use std::thread;
use std::time::{Duration, Instant};

use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;

use super::{SCHEDULER_RELEASE_BUDGET, SCHEDULER_RELEASE_POLL};

/// Sweep the retirement vec until it is empty or the waiting budget is spent.
///
/// Sweeping rather than dropping directly is what runs each plugin's teardown
/// here, on this thread, with the retirement mutex free. The loop sweeps once
/// more after every wait, so a runtime the scheduler releases mid-pass — an
/// unload seconds before the quit, say — still reaches the reclamation point
/// instead of falling past it.
///
/// Waiting costs the budget plus at most one poll's overshoot, whatever the load
/// on the machine, because every sleep is charged what it measured. Teardown
/// inside a sweep is not waiting and is not charged, so it is bounded by the
/// plugins themselves and by the shell's force-exit behind them.
pub(super) fn reclaim_until_waiting_budget_is_spent(
    app_state: &AppState,
    editor_thread: &dyn PluginWindowHost,
    wait: &mut impl FnMut(Duration) -> Duration,
) {
    let mut remaining_budget = SCHEDULER_RELEASE_BUDGET;

    loop {
        // This cascade holds the UI thread, so a worker sweep's teardown hop
        // posted before the quit cannot be pumped until it returns. Run it
        // here, or the worker waits out its deadline and the process exits
        // with that runtime never torn down.
        if editor_thread.is_ui_thread() {
            editor_thread.run_posted_releases();
        }
        app_state.sweep_retired_engine_plugins(editor_thread);

        // The whole vec, not just this pass's own entries: waiting on those
        // alone would stop watching the retirement an unload left behind
        // moments before the quit, and giving that one its last sweep is half
        // the point of waiting at all. The trade is that a retirement the
        // scheduler will never release costs the full budget — including on a
        // second `shutdown()`, which finds nothing new to do and waits anyway.
        // That is an abnormal exit already, and the budget is a tenth of the
        // shell's force-exit deadline, so it buys the ordinary case its sweep.
        if app_state.unreclaimed_retirement_count() == 0 || remaining_budget.is_zero() {
            return;
        }

        let poll = SCHEDULER_RELEASE_POLL.min(remaining_budget);
        remaining_budget = remaining_budget.saturating_sub(wait(poll));
    }
}

/// Sleep one poll interval, and report how long that actually took.
///
/// The measurement is the point. `thread::sleep` guarantees a floor, never a
/// ceiling, and on a loaded machine a 2 ms request comes back several times
/// later; charging the budget the *requested* interval instead makes the loop
/// run its full iteration count whatever each one really cost, so the wall
/// clock the budget exists to bound grows without limit — seconds against a
/// half-second budget, with the shell's force-exit as the only thing left
/// stopping it.
pub(super) fn sleep_one_poll(poll: Duration) -> Duration {
    let started = Instant::now();
    thread::sleep(poll);
    started.elapsed()
}
