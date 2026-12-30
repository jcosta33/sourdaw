use std::time::{Duration, Instant};

use crate::commands::offline_plugins::{cancel_every_offline_render, offline_renders_in_flight};
use crate::host::ui_thread::UiThread;
use crate::state::AppState;

use super::{OFFLINE_RENDER_STOP_BUDGET, SCHEDULER_RELEASE_POLL};

/// Cancel every offline render, refuse any later one, and wait for those in
/// flight to give back their slots, until the stop budget is spent. Returns how
/// many still hold one.
///
/// The registry is polled, never waited on: a render takes it to give its slot
/// back. Each poll first runs the runtime releases other threads have posted to
/// the UI thread, because a render releases its plugin instances there and this
/// cascade is that thread's turn. That drain is charged to the budget with the
/// polls; dropping it instead would leave a render waiting on this thread for
/// a turn that never comes.
///
/// One drain runs every release posted so far, and each release is a plugin's
/// teardown, so one drain can hold several teardowns and can exceed its share
/// of the budget: the budget is checked between drains, never inside one. The
/// shell's force-exit deadline backs it. Only releases run here — a posted
/// construction stays queued, and reads the render's cancel when it does run
/// (`build_offline_instances`), so it opens no plugin.
pub(crate) fn stop_offline_renders<Ui: UiThread + ?Sized>(
    app_state: &AppState,
    ui: &Ui,
    wait: &mut impl FnMut(Duration) -> Duration,
) -> usize {
    cancel_every_offline_render(app_state);
    let mut remaining_budget = OFFLINE_RENDER_STOP_BUDGET;
    loop {
        remaining_budget = remaining_budget.saturating_sub(run_posted_releases_measured(ui));
        let in_flight = offline_renders_in_flight(app_state);
        if in_flight == Some(0) {
            return 0;
        }
        if remaining_budget.is_zero() {
            // A registry held at the last poll is held by a render still
            // giving its slot back, so at least that one is in flight.
            return in_flight.unwrap_or(1);
        }
        let poll = SCHEDULER_RELEASE_POLL.min(remaining_budget);
        remaining_budget = remaining_budget.saturating_sub(wait(poll));
    }
}

/// Run the runtime releases posted to the UI thread, and report how long that
/// took — a plugin's teardown takes as long as it takes, and the stop budget is
/// charged for it, measured like [`sleep_one_poll`](super::reclamation::sleep_one_poll).
fn run_posted_releases_measured<Ui: UiThread + ?Sized>(ui: &Ui) -> Duration {
    let started = Instant::now();
    ui.run_posted_releases();
    started.elapsed()
}
