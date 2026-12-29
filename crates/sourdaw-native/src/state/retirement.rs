use super::app::AppState;
use super::store_access::locked_or_poisoned;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::ui_thread::{release_on_ui_thread, UiThread};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// Keep a runtime whose UI-thread release did not land in the retirement vec,
/// deduplicated like every other retirement. The vec is the already-Arc handle
/// an owned offline-plugin set keeps, so its drop does not need `AppState`.
pub(crate) fn retain_retired_engine_plugin_in(
    retired_engine_plugins: &Mutex<Vec<Arc<SharedHostedPlugin>>>,
    runtime: Arc<SharedHostedPlugin>,
) {
    match retired_engine_plugins.lock() {
        Ok(mut retired_plugins) => retain_runtime_once(&mut retired_plugins, runtime),
        Err(poisoned) => {
            let mut retired_plugins = poisoned.into_inner();
            retain_runtime_once(&mut retired_plugins, runtime);
        }
    }
}

pub(super) fn retain_runtime_once<Runtime>(
    retired_runtimes: &mut Vec<Arc<Runtime>>,
    runtime: Arc<Runtime>,
) {
    if retired_runtimes
        .iter()
        .any(|retired_runtime| Arc::ptr_eq(retired_runtime, &runtime))
    {
        return;
    }

    retired_runtimes.push(runtime);
}

/// Move every retired runtime the scheduler has already released out of the vec
/// and hand it back to the caller — *without* dropping it.
///
/// The retirement vec exists so the render callback never final-drops a hosted
/// plugin: removal from the scheduler is *queued*, so at the moment a runtime is
/// retired the audio thread may still be holding — and processing — the
/// `HostedPluginSlot` that owns the second `Arc`. Freeing then is a use-after-free
/// on the audio thread.
///
/// The scheduler's own `Arc` is therefore the acknowledgment: when the slot is
/// dropped, that clone goes with it, and a retirement entry whose strong count
/// is back to 1 is provably referenced by nothing but this vec. An entry the
/// scheduler still holds keeps a count above 1 and survives every sweep — the
/// conservatism is unchanged, this only marks the point at which it stops being
/// needed.
///
/// The released entries are *returned* rather than freed here because dropping
/// one runs CLAP teardown — arbitrary third-party code, including a plugin's
/// `destroy`, which may take unbounded time. See `sweep_retired_runtimes` for
/// the lock discipline that depends on this.
pub(super) fn take_released_retired_runtimes<Runtime>(
    retired_runtimes: &mut Vec<Arc<Runtime>>,
) -> Vec<Arc<Runtime>> {
    let (released_runtimes, scheduler_held_runtimes): (Vec<_>, Vec<_>) =
        std::mem::take(retired_runtimes)
            .into_iter()
            .partition(|retired_runtime| Arc::strong_count(retired_runtime) == 1);
    *retired_runtimes = scheduler_held_runtimes;
    released_runtimes
}

/// Reclaim every released runtime in a retirement vec, running its teardown
/// outside the retirement critical section.
///
/// Dropping a released runtime runs the plugin's own teardown — CLAP
/// `deactivate`/`destroy`, VST3 `setActive(false)`/`terminate` — which is
/// third-party code of unbounded duration. Doing that while the retirement mutex is held
/// would park every concurrent `retain_retired_engine_plugin` (i.e. every
/// unload) for the whole teardown, so the released entries are taken out under
/// the lock, the guard is released, and only then are they dropped.
///
/// The teardown itself runs on the shell's UI thread, because both formats bind
/// it to the main thread: CLAP marks `deactivate` and `destroy` `[main-thread]`,
/// and VST3 binds `setActive`, `terminate` and the module's exit to the UI
/// thread. A sweep whose hop never lands puts the runtimes back, so the next
/// sweep tries again; tearing them down here instead would make the plugin's
/// teardown the crash a Qt-based plugin turns an off-thread call into.
pub(super) fn sweep_retired_runtimes<Runtime, Ui>(
    retired_runtimes: &Mutex<Vec<Arc<Runtime>>>,
    releases_in_flight: &AtomicUsize,
    ui: &Ui,
) where
    Runtime: Send + Sync + 'static,
    Ui: UiThread + ?Sized,
{
    // The in-flight count rises under the same lock that takes the runtimes
    // out, so a reader holding that lock never sees them in neither place.
    let (released_runtimes, _in_flight) = {
        let mut retired_runtimes = locked_or_poisoned(retired_runtimes);
        let released_runtimes = take_released_retired_runtimes(&mut retired_runtimes);
        let in_flight = InFlightReleases::begin(releases_in_flight, released_runtimes.len());
        (released_runtimes, in_flight)
    };
    if released_runtimes.is_empty() {
        return;
    }

    // Guard released. Plugin teardown runs with the retirement mutex free.
    if let Err((unreleased, reason)) = release_on_ui_thread(ui, released_runtimes) {
        eprintln!(
            "[Plugin] {} retired runtime(s) kept for the next sweep: {reason}",
            unreleased.len()
        );
        let mut retired_runtimes = locked_or_poisoned(retired_runtimes);
        for runtime in unreleased {
            retain_runtime_once(&mut retired_runtimes, runtime);
        }
    }
    // `_in_flight` falls last, after the put-back above, so a reader never
    // sees the runtimes in neither the vec nor the count.
}

/// Runtimes a sweep has taken out of the retirement vec and not yet finished
/// releasing, counted for exactly as long as this guard lives.
///
/// A guard rather than a pair of calls so no exit path from the sweep — the
/// hop landing, the put-back, a panic in a plugin's teardown — can leave the
/// count raised and the quit cascade waiting for a release that is over.
pub(super) struct InFlightReleases<'count> {
    count: &'count AtomicUsize,
    runtimes: usize,
}

impl<'count> InFlightReleases<'count> {
    fn begin(count: &'count AtomicUsize, runtimes: usize) -> Self {
        count.fetch_add(runtimes, Ordering::SeqCst);
        Self { count, runtimes }
    }
}

impl Drop for InFlightReleases<'_> {
    fn drop(&mut self) {
        self.count.fetch_sub(self.runtimes, Ordering::SeqCst);
    }
}

impl AppState {
    pub fn retain_retired_engine_plugin(&self, runtime: Arc<SharedHostedPlugin>) {
        retain_retired_engine_plugin_in(&self.retired_engine_plugins, runtime);
    }

    /// Reclamation point for the retirement vec. Runs off the audio thread, on
    /// the load and unload paths and once more at app exit — the moments a
    /// plugin's memory is about to be wanted again, plus the terminal one — and
    /// frees only runtimes the scheduler has demonstrably released. Teardown
    /// runs with the retirement mutex free; see `sweep_retired_runtimes`.
    ///
    /// `ui` is the thread that teardown runs on; see `sweep_retired_runtimes`.
    pub fn sweep_retired_engine_plugins<Ui: UiThread + ?Sized>(&self, ui: &Ui) {
        sweep_retired_runtimes(
            &self.retired_engine_plugins,
            &self.retired_releases_in_flight,
            ui,
        );
    }

    /// Retired runtimes whose teardown has not run: the ones in the retirement
    /// vec, plus the ones a sweep took out and is still releasing on the UI
    /// thread.
    ///
    /// Both are read under the retirement lock, which is also where a sweep
    /// moves a runtime from one to the other, so none is ever counted in
    /// neither.
    pub fn unreclaimed_retirement_count(&self) -> usize {
        let retired = locked_or_poisoned(&self.retired_engine_plugins);
        retired.len() + self.retired_releases_in_flight.load(Ordering::SeqCst)
    }
}
