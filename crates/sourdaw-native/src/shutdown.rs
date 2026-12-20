//! The process-exit cascade, in the one order that is correct.
//!
//! Quit is the only chance to run all six of these, and they are ordered by
//! what stops being possible if they are late:
//!
//! 1. Cancel every offline render in flight, refuse any later one, and wait,
//!    bounded, for each to end. A render reads live runtimes' state and hands
//!    them back to the store, and owns offline plugin instances of its own;
//!    one still running past the drain below could return a runtime to a store
//!    already emptied, or hold instances nothing ever terminates. A render
//!    releases its instances on the UI thread, which is this thread at quit,
//!    so the wait runs the runtime releases posted to the UI thread as it
//!    polls, and nothing else that was posted there.
//! 2. Retire the mDNS advertisement and the discovery threads. Skipping it
//!    leaves peers a joinable ghost session until the record's TTL expires.
//! 3. Release the open MIDI input. The device handle is quick to close and
//!    nothing after this step needs it; leaving it open pins the controller
//!    for every other application until the OS notices the process is gone.
//! 4. Close the dormant re-attach, waiting out a pass already running, then
//!    give every open plugin editor its CLAP `gui.destroy` while there is still
//!    a process to run it in. A plugin that refuses is reported, never fatal:
//!    exit must not be blocked by a third-party editor. Closing an editor lets
//!    go of a dormant runtime's clone, which wakes the re-attach; a pass that
//!    ran after step 6 took the live instances would register one into the
//!    engine store that nothing then terminates.
//! 5. Sweep the retirement vec. Load and unload are the only other sweep sites,
//!    so without this terminal one the last retirement of a session is never
//!    freed and a plugin that persists settings in `destroy` never gets to.
//! 6. Retire every instance that is still *live* into that same vec and free it
//!    from there. Nothing else ever will: the host process does not run
//!    destructors at exit, so a plugin left in the stores is a CLAP or VST3
//!    binary killed mid-flight, without the `deactivate`/`destroy` or
//!    `setActive(0)`/`terminate` its format requires.
//!
//! Step 1 comes first, before the editor close, because every later step tears
//! down what a render may still be touching; a render the wait gives up on
//! leaves whatever it releases late in the retirement vec, which steps 5 and 6
//! still sweep. Step 5 has to follow step 4 — closing an editor is what can
//! retire a runtime — and step 4 is best effort, so a failure there must not
//! skip it. Step 6 follows both, because an instance whose editor is still open
//! would be torn down with its editor. Step 6 sweeps as it waits, which is what keeps the
//! retirement vec's reclamation terminal: a runtime the scheduler releases
//! during step 6's wait window would otherwise be past its only sweep. That is
//! why this lives in the crate rather than in each shell: a shell that
//! reimplements the cascade can silently drop a step, and the second shell has
//! no `RunEvent::Exit` to hang it off.

use std::sync::{Arc, Weak};
use std::thread;
use std::time::{Duration, Instant};

use crate::commands::collab::{shutdown_discovery, CollabState};
use crate::commands::dormant_reattach::close_dormant_reattach;
use crate::commands::midi::MidiState;
use crate::commands::offline_plugins::{cancel_every_offline_render, offline_renders_in_flight};
use crate::commands::plugin_gui::close_every_plugin_gui;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::{NoWindowHost, PluginWindowHost};
use crate::host::ui_thread::UiThread;
use crate::state::{locked_or_poisoned, AppState, EnginePluginInstanceData};

/// How long the teardown pass may spend *waiting* for the scheduler to release
/// the runtimes whose removal it has just queued.
///
/// The audio thread applies a queued removal within a callback period and the
/// reclaimer thread drops the slot right after, so this is generous for the
/// ordinary case. Only sleeping is charged to it, and charged as *measured*
/// rather than as requested: a plugin whose `destroy` persists a large preset
/// takes as long as it takes, and charging that to a wall clock fixed at the
/// pass's start would leave every instance after the first with nothing left to
/// wait with — while charging a sleep what it asked for rather than what it took
/// bounds nothing at all on a loaded machine. It is one budget for the whole
/// pass rather than one per instance, so a stalled audio thread costs the exit
/// the same whether one plugin is loaded or thirty.
const SCHEDULER_RELEASE_BUDGET: Duration = Duration::from_millis(500);

/// Poll interval while waiting for that release.
const SCHEDULER_RELEASE_POLL: Duration = Duration::from_millis(2);

/// How long the cascade may spend waiting for cancelled offline renders to
/// end. A cancel lands before a render's next block, so the ordinary case is a
/// block's processing plus the release of its instances.
///
/// Unlike [`SCHEDULER_RELEASE_BUDGET`], the work run while waiting is charged
/// too: the wait drains the runtime releases posted to the UI thread, which is
/// how a render tears its plugin instances down, and that is the wall clock
/// this budget bounds. Each sleep and each drain is charged what it measured,
/// so the wait ends within the budget plus one drain. A construction a render
/// posted is never run here: it stays queued until its own deadline withdraws
/// it, so a cancelled render builds nothing on the quit thread.
pub(crate) const OFFLINE_RENDER_STOP_BUDGET: Duration = Duration::from_millis(500);

/// The deadline the shell gives this whole cascade before it stops waiting and
/// exits the process anyway (`SHUTDOWN_DEADLINE_MS` in `electron/shutdown.ts`).
///
/// Mirrored here as a bound, not as a schedule: nothing in the cascade may
/// approach it, because reaching it means the graceful path was abandoned and
/// every plugin still waiting is killed mid-flight — the outcome this module
/// exists to prevent.
pub(crate) const SHELL_FORCE_EXIT_DEADLINE: Duration = Duration::from_millis(5_000);

const _: () = assert!(
    (SCHEDULER_RELEASE_BUDGET.as_millis() + OFFLINE_RENDER_STOP_BUDGET.as_millis()) * 2
        <= SHELL_FORCE_EXIT_DEADLINE.as_millis(),
    "the waiting budgets together must stay a small fraction of the shell's force-exit deadline"
);

/// What the exit cascade managed to do. Every field is diagnostic: nothing here
/// can fail the exit.
#[derive(Debug, Default, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ShutdownReport {
    /// Instances whose editor was closed.
    pub closed_editors: Vec<String>,
    /// Instances whose editor refused to close, one message each.
    pub editors_that_refused: Vec<String>,
    /// Set when the close pass could not run at all — a poisoned lock, not an
    /// individual editor's refusal.
    pub editor_close_error: Option<String>,
    /// Live instances whose own teardown ran before the process exited.
    pub destroyed_instances: usize,
    /// Live instances left standing, one entry each: a name when the runtime
    /// was still held elsewhere as the waiting budget ran out, a message when a
    /// whole store was busy and could not be read for the names in it. Their
    /// teardown did *not* run here.
    pub abandoned_instances: Vec<String>,
    /// Runtimes still sitting in the retirement vec when the pass gave up,
    /// including every abandoned instance above — they are retained there
    /// rather than left for a background thread to free. Non-zero means the
    /// terminal reclamation point was not reached for that many plugins.
    pub unreclaimed_retirements: usize,
    /// Offline renders still holding a slot when the stop budget ran out. They
    /// were cancelled; what they release late waits in the retirement vec.
    pub offline_renders_left_running: usize,
    /// Whether an open MIDI input connection was released. `false` for a
    /// session that had none open; the close itself cannot fail the exit.
    pub closed_midi_input: bool,
}

/// Run the exit cascade. Idempotent: a second call finds nothing left to do.
///
/// `windows` is optional because a shell may reach exit with no window host —
/// the editors' CLAP `gui.destroy` still runs, only the native window teardown
/// is skipped.
pub fn shutdown(
    collab: &CollabState,
    midi: &MidiState,
    app_state: &AppState,
    windows: Option<&dyn PluginWindowHost>,
) -> ShutdownReport {
    shutdown_with_wait(collab, midi, app_state, windows, sleep_one_poll)
}

fn shutdown_with_wait(
    collab: &CollabState,
    midi: &MidiState,
    app_state: &AppState,
    windows: Option<&dyn PluginWindowHost>,
    mut wait: impl FnMut(Duration) -> Duration,
) -> ShutdownReport {
    // A quit that has already lost its windows has also lost the shell thread
    // they lived on, and `NoWindowHost` says so: what is left of the cascade
    // runs here, on the only thread there is.
    let editor_thread = windows.unwrap_or(&NoWindowHost);

    let offline_renders_left_running = stop_offline_renders(app_state, editor_thread, &mut wait);

    shutdown_discovery(collab);

    // The MIDI step runs before the plugin passes: it is quick, bounded by the
    // port close alone, and must not compete with a plugin teardown for the
    // shell's force-exit deadline.
    let closed_midi_input = midi.close_open_input();

    let mut report = ShutdownReport {
        offline_renders_left_running,
        closed_midi_input,
        ..ShutdownReport::default()
    };
    close_dormant_reattach(app_state);
    match close_every_plugin_gui(windows, app_state) {
        Ok(gui_report) => {
            report.closed_editors = gui_report.closed_instance_ids;
            report.editors_that_refused = gui_report.errors;
        }
        Err(error) => report.editor_close_error = Some(error.to_string()),
    }

    // Deliberately after the close pass and outside the match: a close that
    // could not run is exactly the case where reclamation still matters.
    app_state.sweep_retired_engine_plugins(editor_thread);

    destroy_live_plugin_instances(app_state, editor_thread, &mut report, &mut wait);

    report
}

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
/// (`offline_plugins::build_offline_instances`), so it opens no plugin.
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

/// Run every live instance's own termination sequence, on this thread, before
/// the process goes away.
///
/// This pass — not a `Drop` on some later teardown that never comes — is what
/// gives a plugin binary the termination its format specifies. It takes no
/// plugin control lock of its own: a runtime is freed only once nothing else
/// holds it, so there is no lock here for the close pass that precedes it, or a
/// watcher thread, to be waiting on.
///
/// Known residual window, deliberately left open: this pass takes neither the
/// plugin runtime gate nor a per-instance lifecycle lock, so a `load_plugin`
/// already in flight when the shell begins quitting can insert its instance
/// after the drain and go untorn-down and unreported. Taking the runtime gate's
/// write side would close it, but that gate is `async` and this cascade runs
/// synchronously on the shell's JS thread — blocking there is what a load's own
/// completion needs, so the acquisition could wedge the graceful exit into the
/// shell's force-exit instead. The window is as wide as whatever remains of an
/// in-flight `load_plugin` — the tens to hundreds of milliseconds a plugin takes
/// to instantiate and activate — not an instant, and its cost is that one plugin
/// missing the teardown this pass exists to give it. The shell closes plugin
/// IPC admission before calling this cascade (#2977); anything already past
/// that gate when quit began is the only residual window.
///
/// It also takes no store the shell's UI thread would have to wait for. The
/// close pass ahead of it already refuses a busy store rather than parking, and
/// a pass that then parked on that same store would put the freeze back one
/// step later — with the editor hops behind it burning their own deadlines
/// against a pump only this thread can run.
fn destroy_live_plugin_instances(
    app_state: &AppState,
    editor_thread: &dyn PluginWindowHost,
    report: &mut ShutdownReport,
    wait: &mut impl FnMut(Duration) -> Duration,
) {
    let instances = app_state.take_live_plugin_instances(editor_thread);
    report
        .abandoned_instances
        .extend(instances.left_in_a_busy_store);

    // Command-owned runtimes go the same way as engine-owned ones: a dormant
    // control call that is still inside the plugin holds a clone, and the
    // retirement sweep is what keeps the final drop off that call's thread.
    let mut runtimes = remove_runtimes_from_scheduler(app_state, instances.engine_owned);
    runtimes.extend(
        instances
            .command_owned
            .into_iter()
            .map(|instance| instance.plugin),
    );
    let retired = retire_for_reclamation(app_state, runtimes);
    reclaim_until_waiting_budget_is_spent(app_state, editor_thread, wait);
    record_reclamation(app_state, retired, report);
}

/// One runtime handed to the retirement vec, and the name to report it under if
/// it never comes back out.
struct RetiredForTeardown {
    name: String,
    runtime: Weak<SharedHostedPlugin>,
}

/// Queue every engine-owned runtime's removal from the audio graph, and hand
/// the runtimes back.
///
/// Removal is what makes the scheduler release its own `Arc`, and that release
/// is the acknowledgment the reclamation below waits for.
fn remove_runtimes_from_scheduler(
    app_state: &AppState,
    instances: Vec<EnginePluginInstanceData>,
) -> Vec<Arc<SharedHostedPlugin>> {
    let mut engine = locked_or_poisoned(&app_state.engine);

    instances
        .into_iter()
        .map(|instance| {
            if let Some(engine) = engine.as_mut() {
                report_refused_scheduler_removal(
                    engine.remove_plugin(instance.engine_plugin_id),
                    &instance.name,
                );
            }
            instance.runtime
        })
        .collect()
}

/// A removal the engine would not take is diagnostic, not fatal: the runtime is
/// retired either way, so it stays this process's to free rather than the
/// scheduler's, and the report names it if the wait expires. Swallowing the
/// refusal silently would leave the one case that produces an abandoned
/// instance — the scheduler keeping its `Arc` forever — with no trace at all.
fn report_refused_scheduler_removal(
    removal: Result<(), daw_engine::CommandError>,
    plugin_name: &str,
) {
    if let Err(error) = removal {
        eprintln!("[Shutdown] scheduler removal refused for '{plugin_name}': {error}");
    }
}

/// Hand every runtime to the retirement vec, and let go of the pass's own
/// reference only after that.
///
/// Retention is what keeps the final drop on a swept command path — this
/// cascade, or a later `load_plugin` / `unload_plugin` sweep, all of them
/// control paths that may call into a plugin. Dropping the pass's `Arc` while
/// the scheduler — or the host-request or latency watcher — still holds one
/// makes *that* thread the final owner instead, and it would then run
/// `gui.destroy`, `deactivate`, `destroy` and the entry's `deinit`, every one of
/// them main-thread work in CLAP, with the same affinity for VST3's `terminate`.
/// `unload_plugin` retains before it lets go for exactly this reason.
fn retire_for_reclamation(
    app_state: &AppState,
    runtimes: Vec<Arc<SharedHostedPlugin>>,
) -> Vec<RetiredForTeardown> {
    runtimes
        .into_iter()
        .map(|runtime| {
            runtime.retire();
            let retired = RetiredForTeardown {
                name: runtime.name().to_string(),
                runtime: Arc::downgrade(&runtime),
            };
            app_state.retain_retired_engine_plugin(runtime);
            retired
        })
        .collect()
}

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
fn reclaim_until_waiting_budget_is_spent(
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
fn sleep_one_poll(poll: Duration) -> Duration {
    let started = Instant::now();
    thread::sleep(poll);
    started.elapsed()
}

/// Run the runtime releases posted to the UI thread, and report how long that
/// took — a plugin's teardown takes as long as it takes, and the stop budget is
/// charged for it, measured like [`sleep_one_poll`].
fn run_posted_releases_measured<Ui: UiThread + ?Sized>(ui: &Ui) -> Duration {
    let started = Instant::now();
    ui.run_posted_releases();
    started.elapsed()
}

fn record_reclamation(
    app_state: &AppState,
    retired: Vec<RetiredForTeardown>,
    report: &mut ShutdownReport,
) {
    for instance in retired {
        // A dead `Weak` is the teardown itself having run: the sweep is the only
        // thing that could have freed the runtime.
        if instance.runtime.strong_count() == 0 {
            report.destroyed_instances += 1;
            continue;
        }

        report.abandoned_instances.push(instance.name);
    }

    report.unreclaimed_retirements = app_state.unreclaimed_retirement_count();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::plugin_window::{NoWindowHost, PluginEditorWindow};
    use crate::host::ui_thread::PostedUiThread;
    use daw_engine::timeline::DeviceKind;
    use daw_plugin_host::ProcessingGate;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::thread;

    /// Records what the stores held at `destroy_window` time.
    ///
    /// Both readings are order guards: the sweep empties the retirement vec and
    /// the teardown pass empties the live store, so a cascade that ran either
    /// before closing editors would record 0 for it here.
    struct OrderRecordingHost {
        state: Arc<AppState>,
        retired_at_destroy: AtomicUsize,
        live_engine_plugins_at_destroy: AtomicUsize,
        destroyed: Mutex<Vec<String>>,
    }

    /// The default: this fake has no thread of its own, so editor calls run on
    /// whichever thread the cascade is already on.
    impl crate::host::ui_thread::UiThread for OrderRecordingHost {}

    impl PluginWindowHost for OrderRecordingHost {
        fn window_exists(&self, _label: &str) -> bool {
            true
        }

        fn create_editor_window(
            &self,
            _label: &str,
            _title: &str,
            _instance_id: &str,
        ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError>
        {
            Err("test host creates no windows".to_string().into())
        }

        fn destroy_window(&self, label: &str) {
            let retired = self
                .state
                .retired_engine_plugins
                .lock()
                .expect("retirement lock should be available")
                .len();
            self.retired_at_destroy.store(retired, Ordering::SeqCst);
            let live_engine_plugins = self
                .state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock should be available")
                .len();
            self.live_engine_plugins_at_destroy
                .store(live_engine_plugins, Ordering::SeqCst);
            self.destroyed
                .lock()
                .expect("destroyed lock should be available")
                .push(label.to_string());
        }

        fn hide_window(&self, _label: &str) {}

        fn show_window(&self, _label: &str) {}
    }

    fn order_recording_host(state: &Arc<AppState>) -> OrderRecordingHost {
        OrderRecordingHost {
            state: Arc::clone(state),
            retired_at_destroy: AtomicUsize::new(usize::MAX),
            live_engine_plugins_at_destroy: AtomicUsize::new(usize::MAX),
            destroyed: Mutex::new(Vec::new()),
        }
    }

    fn live_runtime(name: &str) -> Arc<SharedHostedPlugin> {
        Arc::new(SharedHostedPlugin::new(
            daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(name, Vec::new(), true)
                .into(),
        ))
    }

    /// Put a live engine-owned instance in the store and hand back its
    /// processing gate.
    ///
    /// The gate is the teardown witness: the fixture starts in the processing
    /// state, and nothing but the wrapper's own termination sequence — reached
    /// only by dropping the runtime — takes it out of one while no audio thread
    /// is running.
    fn insert_live_engine_plugin(state: &AppState, instance_id: &str) -> Arc<ProcessingGate> {
        let runtime = live_runtime("Live Fixture");
        let processing = runtime.processing_gate();
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .insert(
                instance_id.to_string(),
                EnginePluginInstanceData {
                    engine_plugin_id: 41,
                    runtime,
                    name: "Live Fixture".to_string(),
                    parameters: Vec::new(),
                    has_gui: true,
                    chain_kind: DeviceKind::Effect,
                    parameter_events: None,
                    load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
                },
            );
        processing
    }

    fn insert_command_owned_plugin(state: &AppState, instance_id: &str) {
        state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .insert(
                instance_id.to_string(),
                crate::state::PluginInstanceData::dormant_fixture(
                    daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                        "Command Fixture",
                        Vec::new(),
                        false,
                    )
                    .into(),
                ),
            );
    }

    /// A second owner of a live instance's runtime, standing in for the
    /// scheduler slot or a watcher thread.
    fn engine_runtime(state: &AppState, instance_id: &str) -> Arc<SharedHostedPlugin> {
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .get(instance_id)
            .map(|instance| Arc::clone(&instance.runtime))
            .expect("the fixture instance should be in the store")
    }

    fn retirement_vec_holds(state: &AppState, runtime: &Arc<SharedHostedPlugin>) -> bool {
        state
            .retired_engine_plugins
            .lock()
            .expect("retirement lock should be available")
            .iter()
            .any(|retired| Arc::ptr_eq(retired, runtime))
    }

    fn engine_plugin_count(state: &AppState) -> usize {
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .len()
    }

    fn retire_a_runtime(state: &AppState) {
        state
            .retired_engine_plugins
            .lock()
            .expect("retirement lock should be available")
            .push(Arc::new(
                crate::host::native_bridge::SharedHostedPlugin::new(
                    daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                        "Retired Fixture",
                        Vec::new(),
                        false,
                    )
                    .into(),
                ),
            ));
    }

    #[test]
    fn shutdown_closes_editors_before_it_sweeps_the_retirement_vec() {
        let state = Arc::new(AppState::default());
        retire_a_runtime(&state);
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock should be available")
            .insert("instance-a".to_string(), "plugin-instance-a".to_string());

        let host = order_recording_host(&state);

        shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&host),
        );

        assert_eq!(
            host.destroyed
                .lock()
                .expect("destroyed lock should be available")
                .as_slice(),
            ["plugin-instance-a"],
            "the editor's native window must be destroyed on exit"
        );
        assert_eq!(
            host.retired_at_destroy.load(Ordering::SeqCst),
            1,
            "the sweep must run after the editors close, not before"
        );
    }

    #[test]
    fn shutdown_is_idempotent() {
        let state = AppState::default();
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock should be available")
            .insert("instance-a".to_string(), "plugin-instance-a".to_string());

        let first = shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&NoWindowHost),
        );
        let second = shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&NoWindowHost),
        );

        assert_eq!(first, ShutdownReport::default());
        assert_eq!(second, first);
        assert!(
            state
                .plugin_windows
                .lock()
                .expect("plugin_windows lock should be available")
                .is_empty(),
            "the first pass must leave no editor for the second to find"
        );
    }

    #[test]
    fn shutdown_sweeps_even_without_a_window_host() {
        let state = AppState::default();
        retire_a_runtime(&state);

        shutdown(&CollabState::default(), &MidiState::default(), &state, None);

        assert!(
            state
                .retired_engine_plugins
                .lock()
                .expect("retirement lock should be available")
                .is_empty(),
            "the terminal reclamation point must not depend on a window host"
        );
    }

    /// Runs a dormant re-attach pass from inside the editor close, standing in
    /// for the wake a closed editor's dormant clone raises once quit has begun.
    struct ReattachingHost {
        state: Arc<AppState>,
        events: ChannelEventSink,
        attached_at_destroy: Mutex<Option<bool>>,
    }

    struct ChannelEventSink(Mutex<mpsc::Sender<String>>);

    impl crate::events::EventSink for ChannelEventSink {
        fn emit_json(&self, event: &str, _payload: serde_json::Value) {
            let _ = self
                .0
                .lock()
                .expect("event sender lock")
                .send(event.to_string());
        }
    }

    impl crate::host::ui_thread::UiThread for ReattachingHost {}

    impl PluginWindowHost for ReattachingHost {
        fn window_exists(&self, _label: &str) -> bool {
            true
        }

        fn create_editor_window(
            &self,
            _label: &str,
            _title: &str,
            _instance_id: &str,
        ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError>
        {
            Err("test host creates no windows".to_string().into())
        }

        fn destroy_window(&self, _label: &str) {
            crate::commands::dormant_reattach::reattach_dormant_plugins(&self.state, &self.events);
            let attached = self
                .state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock should be available")
                .contains_key("dormant-during-quit");
            *self.attached_at_destroy.lock().expect("record lock") = Some(attached);
        }

        fn hide_window(&self, _label: &str) {}

        fn show_window(&self, _label: &str) {}
    }

    /// A wake raised once quit has begun moves nothing: an instance a pass took
    /// out of the dormant store after the cascade took the live ones would be
    /// registered where nothing terminates it. Mutation: drop the cascade's
    /// `close_dormant_reattach` call, and the pass attaches the instance and
    /// says so.
    #[test]
    fn a_reattach_woken_after_quit_began_attaches_nothing_and_says_nothing() {
        let _gate_serial = crate::commands::plugins::serialize_against_exclusive_gate_holds();
        let state = Arc::new(AppState::default());
        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);
        insert_command_owned_plugin(&state, "dormant-during-quit");
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock should be available")
            .insert("editor-a".to_string(), "plugin-editor-a".to_string());
        let (sender, events) = mpsc::channel();
        let host = ReattachingHost {
            state: Arc::clone(&state),
            events: ChannelEventSink(Mutex::new(sender)),
            attached_at_destroy: Mutex::new(None),
        };

        shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&host),
        );

        assert_eq!(
            *host.attached_at_destroy.lock().expect("record lock"),
            Some(false),
            "the pass ran inside the editor close and took nothing"
        );
        drop(host);
        assert_eq!(
            events.try_iter().collect::<Vec<_>>(),
            Vec::<String>::new(),
            "and it told the renderer nothing"
        );
        assert_eq!(
            engine_plugin_count(&state),
            0,
            "the cascade left nothing in the engine store"
        );
    }

    /// Exit is the last chance a loaded plugin has to be terminated the way its
    /// format requires: the host process does not run destructors on the way
    /// out, so an instance the cascade leaves in the stores is a CLAP or VST3
    /// binary killed mid-flight.
    #[test]
    fn shutdown_terminates_every_live_plugin_instance() {
        let state = AppState::default();
        let processing = insert_live_engine_plugin(&state, "engine-instance");
        insert_command_owned_plugin(&state, "command-instance");

        let report = shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&NoWindowHost),
        );

        assert_eq!(
            processing.off_audio_thread_stops(),
            1,
            "the engine-owned instance's own termination sequence must have run"
        );
        assert_eq!(
            report.destroyed_instances, 2,
            "the report must count both torn-down instances"
        );
        assert!(
            report.abandoned_instances.is_empty(),
            "nothing else held either runtime, so nothing may be reported as left standing"
        );
        assert_eq!(engine_plugin_count(&state), 0);
        assert!(
            state
                .plugins
                .lock()
                .expect("plugins lock should be available")
                .is_empty(),
            "a store still holding an instance is one nothing will ever tear down"
        );
    }

    /// The teardown drops the plugin, and an instance whose editor is still
    /// open would be torn down with its editor open — so the close pass has to
    /// come first, and this pins that it does.
    #[test]
    fn shutdown_closes_editors_before_it_terminates_their_instances() {
        let state = Arc::new(AppState::default());
        insert_live_engine_plugin(&state, "instance-a");
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock should be available")
            .insert("instance-a".to_string(), "plugin-instance-a".to_string());

        let host = order_recording_host(&state);

        let report = shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&host),
        );

        assert_eq!(
            host.live_engine_plugins_at_destroy.load(Ordering::SeqCst),
            1,
            "the instance must still be live while its editor is being closed"
        );
        assert_eq!(report.closed_editors, ["instance-a"]);
        assert_eq!(report.destroyed_instances, 1);
        assert_eq!(engine_plugin_count(&state), 0);
    }

    /// A runtime the scheduler — or a watcher thread — still holds cannot be
    /// terminated here: freeing it would free nothing while a clone survives.
    /// The pass must say so instead of claiming a teardown that never ran, must
    /// leave the runtime retired rather than let the other owner become its
    /// last — the plugin's teardown would then run on that thread — and must
    /// not spend the shell's exit deadline waiting.
    #[test]
    fn a_runtime_something_else_still_holds_is_reported_rather_than_claimed() {
        let state = AppState::default();
        let processing = insert_live_engine_plugin(&state, "engine-instance");
        let scheduler_reference = engine_runtime(&state, "engine-instance");

        let started = Instant::now();
        let report = shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&NoWindowHost),
        );
        let elapsed = started.elapsed();

        assert_eq!(report.destroyed_instances, 0);
        assert_eq!(
            report.abandoned_instances,
            ["Live Fixture"],
            "an instance left standing must be named, not counted as destroyed"
        );
        assert_eq!(
            processing.off_audio_thread_stops(),
            0,
            "no termination sequence may run while another owner holds the runtime"
        );
        assert_eq!(
            Arc::strong_count(&scheduler_reference),
            2,
            "the runtime must be left retained, so this process — not the other owner — frees it"
        );
        assert!(
            retirement_vec_holds(&state, &scheduler_reference),
            "an abandoned runtime belongs in the retirement vec, not in a background thread's hands"
        );
        assert_eq!(
            report.unreclaimed_retirements, 1,
            "the report must say the reclamation point was not reached"
        );
        // Bounded against the shell's own force-exit rather than against the
        // budget: `elapsed < BUDGET * 4` reduces to `BUDGET < 4 * BUDGET` and
        // holds for any budget at all, including one that blows the deadline.
        assert!(
            elapsed < SHELL_FORCE_EXIT_DEADLINE / 4,
            "an abandoned instance must cost a fraction of the shell's force-exit deadline, took {elapsed:?}"
        );
    }

    /// The cascade runs synchronously on the shell's UI thread, and a worker
    /// closing an editor holds the command-owned store across a call that needs
    /// that thread to run. Parking on the store there waits for this thread, and
    /// the only way out is the force-exit that kills every plugin mid-flight.
    ///
    /// The cascade runs on its own thread here so a pass that parks fails the
    /// wait instead of hanging the test run.
    #[test]
    fn the_teardown_pass_refuses_a_command_owned_store_the_ui_thread_cannot_take() {
        let state = Arc::new(AppState::default());
        insert_command_owned_plugin(&state, "command-instance");
        let held = state
            .plugins
            .lock()
            .expect("plugins lock should be available");

        let (reported, report) = mpsc::channel();
        let cascade_state = Arc::clone(&state);
        thread::spawn(move || {
            let _ = reported.send(shutdown(
                &CollabState::default(),
                &MidiState::default(),
                &cascade_state,
                Some(&NoWindowHost),
            ));
        });

        let report = report
            .recv_timeout(SHELL_FORCE_EXIT_DEADLINE)
            .expect("the cascade must not park on a store the UI thread itself has to release");

        assert_eq!(
            report.destroyed_instances, 0,
            "an instance the pass never took must not be counted as torn down"
        );
        assert_eq!(
            report.abandoned_instances,
            ["Command-owned plugin instances were busy; they were not torn down".to_string()],
            "a store the pass could not take must be named in the report"
        );
        assert_eq!(
            held.len(),
            1,
            "the instances must be left in the store rather than half-taken"
        );
    }

    /// Time the pass spends blocked — on a contended store lock, or inside one
    /// plugin's own unbounded teardown — must not come out of the waiting
    /// budget. A clock started when the pass began would let the first slow
    /// thing spend the whole allowance and abandon every instance behind it.
    ///
    /// The contended engine lock stands in for that slow thing: the pass takes
    /// it after the drain and no earlier step touches it, so the delay lands
    /// inside the pass and outlasts its entire budget without the pass sleeping
    /// once.
    #[test]
    fn time_the_pass_spends_not_waiting_does_not_spend_the_waiting_budget() {
        let state = Arc::new(AppState::default());
        let processing = insert_live_engine_plugin(&state, "engine-instance");
        let scheduler_reference = engine_runtime(&state, "engine-instance");
        let blocked_for = SCHEDULER_RELEASE_BUDGET + Duration::from_millis(100);

        let blocking_state = Arc::clone(&state);
        let blocker = thread::spawn(move || {
            let engine = blocking_state
                .engine
                .lock()
                .expect("engine lock should be available");
            thread::sleep(blocked_for);
            drop(engine);
        });
        // Let the blocker take the lock before the cascade reaches for it.
        thread::sleep(Duration::from_millis(20));

        let release = thread::spawn(move || {
            thread::sleep(blocked_for + Duration::from_millis(50));
            drop(scheduler_reference);
        });

        let report = shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&NoWindowHost),
        );
        blocker.join().expect("the blocking thread should finish");
        release.join().expect("the releasing thread should finish");

        assert_eq!(
            processing.off_audio_thread_stops(),
            1,
            "the instance must still have a full budget to wait with once the pass is unblocked"
        );
        assert_eq!(report.destroyed_instances, 1);
        assert!(report.abandoned_instances.is_empty());
    }

    /// The retirement vec's reclamation point has to stay terminal. A runtime
    /// the scheduler releases *during* the teardown pass — an unload moments
    /// before the quit — is past the cascade's own sweep, so the pass has to
    /// sweep as it waits or that plugin's `destroy` never runs.
    ///
    /// Sweeping *as* it waits, specifically: a pass that slept its whole budget
    /// and swept once at the end would reclaim this runtime too. The requested
    /// polls and the release after the first one distinguish those paths without
    /// timing the other synchronous work in the cascade.
    #[test]
    fn a_runtime_released_during_the_pass_is_still_reclaimed() {
        let state = Arc::new(AppState::default());
        let processing = insert_live_engine_plugin(&state, "engine-instance");
        let mut scheduler_reference = Some(engine_runtime(&state, "engine-instance"));
        let mut requested_polls = Vec::new();

        let report = shutdown_with_wait(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&NoWindowHost),
            |requested| {
                requested_polls.push(requested);
                assert!(
                    retirement_vec_holds(
                        &state,
                        scheduler_reference
                            .as_ref()
                            .expect("the scheduler must still hold the runtime"),
                    ),
                    "the first sweep must leave a still-held runtime retired"
                );
                assert_eq!(
                    processing.off_audio_thread_stops(),
                    0,
                    "the runtime must not be destroyed before the scheduler releases it"
                );
                drop(scheduler_reference.take());
                Duration::from_nanos(252_790_917)
            },
        );

        assert_eq!(requested_polls, [SCHEDULER_RELEASE_POLL]);
        assert_eq!(
            processing.off_audio_thread_stops(),
            1,
            "the release must be picked up by a later sweep and the teardown run here"
        );
        assert_eq!(report.destroyed_instances, 1);
        assert!(report.abandoned_instances.is_empty());
        assert_eq!(report.unreclaimed_retirements, 0);
    }

    #[test]
    fn a_still_held_runtime_spends_the_measured_waiting_budget() {
        let state = AppState::default();
        let processing = insert_live_engine_plugin(&state, "engine-instance");
        let scheduler_reference = engine_runtime(&state, "engine-instance");
        let mut requested_polls = Vec::new();

        let report = shutdown_with_wait(
            &CollabState::default(),
            &MidiState::default(),
            &state,
            Some(&NoWindowHost),
            |requested| {
                requested_polls.push(requested);
                Duration::from_millis(502)
            },
        );

        assert_eq!(requested_polls, [SCHEDULER_RELEASE_POLL]);
        assert_eq!(processing.off_audio_thread_stops(), 0);
        assert_eq!(report.destroyed_instances, 0);
        assert_eq!(report.abandoned_instances, ["Live Fixture"]);
        assert_eq!(report.unreclaimed_retirements, 1);
        assert_eq!(Arc::strong_count(&scheduler_reference), 2);
        assert!(retirement_vec_holds(&state, &scheduler_reference));
    }

    /// A shell whose UI thread is the thread that built it and whose loop pumps
    /// only when told to, which is the cascade's situation: the cascade holds the
    /// UI thread, so nothing posted from a worker runs until the cascade drains.
    struct PostedShellHost {
        ui_thread: thread::ThreadId,
        posted: PostedUiThread,
        /// Told that a worker is about to post its hop, before the gate.
        hop_requested: Mutex<mpsc::Sender<()>>,
        /// Told once the hop sits in the queue, unpumped.
        hop_queued: Mutex<mpsc::Sender<()>>,
        /// When set, the next hop waits for this before it posts.
        hop_gate: Mutex<Option<mpsc::Receiver<()>>>,
    }

    impl crate::host::ui_thread::UiThread for PostedShellHost {
        fn is_ui_thread(&self) -> bool {
            thread::current().id() == self.ui_thread
        }

        fn run_on_ui_thread(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), crate::host::ui_thread::UiThreadError> {
            let _ = self.hop_requested.lock().expect("hop_requested").send(());
            let gate = self.hop_gate.lock().expect("hop_gate").take();
            if let Some(gate) = gate {
                gate.recv_timeout(Duration::from_secs(5))
                    .map_err(|_| "the gate was never opened".to_string())?;
            }
            self.posted.post_and_wait(task, || {
                let _ = self.hop_queued.lock().expect("hop_queued").send(());
                Ok(())
            })
        }

        fn run_posted_releases(&self) {
            self.posted.drain_releases();
        }
    }

    impl PluginWindowHost for PostedShellHost {
        fn window_exists(&self, _label: &str) -> bool {
            false
        }

        fn create_editor_window(
            &self,
            _label: &str,
            _title: &str,
            _instance_id: &str,
        ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError>
        {
            Err("test host creates no windows".to_string().into())
        }

        fn destroy_window(&self, _label: &str) {}

        fn hide_window(&self, _label: &str) {}

        fn show_window(&self, _label: &str) {}
    }

    struct PostedShell {
        host: PostedShellHost,
        hop_requested: mpsc::Receiver<()>,
        hop_queued: mpsc::Receiver<()>,
    }

    /// The shell's UI thread is the calling thread; a worker's hop waits up to a
    /// deadline well past the cascade's waiting budget, so an unpumped hop shows
    /// as an abandoned runtime rather than as a worker that gave up.
    fn posted_shell() -> PostedShell {
        let (requested, hop_requested) = mpsc::channel();
        let (queued, hop_queued) = mpsc::channel();
        PostedShell {
            host: PostedShellHost {
                ui_thread: thread::current().id(),
                posted: PostedUiThread::new(Duration::from_secs(3)),
                hop_requested: Mutex::new(requested),
                hop_queued: Mutex::new(queued),
                hop_gate: Mutex::new(None),
            },
            hop_requested,
            hop_queued,
        }
    }

    /// A retired runtime, held by nothing but the retirement vec, that records
    /// the thread its teardown ran on.
    fn retire_runtime_recording_teardown_thread(
        state: &AppState,
    ) -> Arc<Mutex<Vec<thread::ThreadId>>> {
        let torn_down_on = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&torn_down_on);
        let mut wrapper = daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
            "Retired Fixture",
            Vec::new(),
            false,
        );
        wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
            log.lock()
                .expect("teardown log")
                .push(thread::current().id());
        }));
        state.retain_retired_engine_plugin(Arc::new(SharedHostedPlugin::new(wrapper.into())));
        torn_down_on
    }

    /// A worker sweep has posted its teardown hop, and the shell's loop has not
    /// pumped it when the quit begins. The cascade holds the UI thread, so it
    /// is the only thing that can run the hop, and it has to: otherwise the
    /// vec reads empty and the process exits with that plugin never torn down.
    #[test]
    fn a_teardown_hop_posted_before_the_quit_is_run_by_the_cascade() {
        let state = AppState::default();
        let shell = posted_shell();
        let torn_down_on = retire_runtime_recording_teardown_thread(&state);
        let ui_thread = thread::current().id();

        let report = thread::scope(|scope| {
            let worker = scope.spawn(|| state.sweep_retired_engine_plugins(&shell.host));
            shell
                .hop_queued
                .recv_timeout(Duration::from_secs(5))
                .expect("the worker must post its teardown hop");

            let report = shutdown_with_wait(
                &CollabState::default(),
                &MidiState::default(),
                &state,
                Some(&shell.host),
                sleep_one_poll,
            );
            worker.join().expect("the sweeping worker must not panic");
            report
        });

        let torn_down = torn_down_on.lock().expect("teardown log").clone();
        assert_eq!(
            torn_down,
            [ui_thread],
            "the posted teardown must have run, on the UI thread, before the cascade returned"
        );
        assert!(report.abandoned_instances.is_empty());
        assert_eq!(report.unreclaimed_retirements, 0);
    }

    /// The cascade runs releases and nothing else. Any other posted task is an
    /// editor call a worker made under its control claim; running it during the
    /// quit would open an editor after the close pass, or hold the cascade on a
    /// plugin call it cannot bound. It stays queued for the pump.
    #[test]
    fn the_cascade_runs_a_posted_release_and_leaves_a_posted_editor_call_queued() {
        let state = AppState::default();
        let shell = posted_shell();
        let torn_down_on = retire_runtime_recording_teardown_thread(&state);
        let ui_thread = thread::current().id();
        let call_ran = Arc::new(std::sync::atomic::AtomicBool::new(false));

        thread::scope(|scope| {
            let ran = Arc::clone(&call_ran);
            let call = scope.spawn(|| {
                crate::host::ui_thread::call_on_ui_thread(&shell.host, move || {
                    ran.store(true, Ordering::SeqCst);
                })
            });
            shell
                .hop_queued
                .recv_timeout(Duration::from_secs(5))
                .expect("the worker must post its editor call");
            let sweep = scope.spawn(|| state.sweep_retired_engine_plugins(&shell.host));
            shell
                .hop_queued
                .recv_timeout(Duration::from_secs(5))
                .expect("the worker must post its release");

            let report = shutdown_with_wait(
                &CollabState::default(),
                &MidiState::default(),
                &state,
                Some(&shell.host),
                sleep_one_poll,
            );

            let torn_down = torn_down_on.lock().expect("teardown log").clone();
            let call_ran_during_quit = call_ran.load(Ordering::SeqCst);
            assert_eq!(torn_down, [ui_thread], "the release must run");
            assert!(
                !call_ran_during_quit,
                "an editor call posted before the quit must not run inside the cascade"
            );
            assert!(report.abandoned_instances.is_empty());

            // Still queued: the pump, once the cascade returns, runs it.
            shell.host.posted.drain();
            sweep.join().expect("the sweeping worker must not panic");
            call.join()
                .expect("the calling worker must not panic")
                .expect("the pump ran the call it was left");
            assert!(call_ran.load(Ordering::SeqCst));
        });
    }

    /// The window before the hop is even posted: the worker has taken the
    /// runtime out of the vec and not yet reached the UI thread's queue, so the
    /// runtime is in neither place. The cascade has to count it and wait.
    #[test]
    fn a_runtime_a_sweep_has_taken_but_not_yet_posted_is_waited_for() {
        let state = AppState::default();
        let shell = posted_shell();
        let (open_gate, gate) = mpsc::channel();
        *shell.host.hop_gate.lock().expect("hop_gate") = Some(gate);
        let torn_down_on = retire_runtime_recording_teardown_thread(&state);
        let ui_thread = thread::current().id();
        let mut waits = 0;

        let report = thread::scope(|scope| {
            let worker = scope.spawn(|| state.sweep_retired_engine_plugins(&shell.host));
            shell
                .hop_requested
                .recv_timeout(Duration::from_secs(5))
                .expect("the worker must take the runtime and ask for the UI thread");

            let report = shutdown_with_wait(
                &CollabState::default(),
                &MidiState::default(),
                &state,
                Some(&shell.host),
                |poll| {
                    waits += 1;
                    // The worker reaches the queue only once the cascade is
                    // already waiting on it.
                    let _ = open_gate.send(());
                    sleep_one_poll(poll)
                },
            );
            worker.join().expect("the sweeping worker must not panic");
            report
        });

        assert!(waits > 0, "the cascade must wait for the in-flight release");
        let torn_down = torn_down_on.lock().expect("teardown log").clone();
        assert_eq!(torn_down, [ui_thread]);
        assert!(report.abandoned_instances.is_empty());
        assert_eq!(report.unreclaimed_retirements, 0);
    }

    /// The name an input enumeration lists for the virtual source the cascade test opens: ALSA
    /// prefixes the owning client's name, CoreMIDI lists the endpoint's own.
    #[cfg(target_os = "linux")]
    const CASCADE_SOURCE_LISTED_NAME: &str = "sourdaw-shutdown-fixture:sourdaw-cascade-open-input";
    #[cfg(all(unix, not(target_os = "linux")))]
    const CASCADE_SOURCE_LISTED_NAME: &str = "sourdaw-cascade-open-input";

    /// The MIDI step is the one place the open input device is ever released
    /// on the quit path, so removing it must be observable: with a connection
    /// held, the report has to say the step ran and the slot has to come out
    /// empty. The connection is opened against a virtual port, so no physical
    /// device is needed — the stand-in for a hardware source is a virtual
    /// output port, the only kind an input enumeration ever lists. Unix-only:
    /// creating one requires `create_virtual`.
    #[cfg(unix)]
    #[test]
    fn the_cascade_releases_the_open_midi_input() {
        use midir::os::unix::VirtualOutput;

        let midi_out = midir::MidiOutput::new("sourdaw-shutdown-fixture").expect("test MidiOutput");
        let _virtual_source = midi_out
            .create_virtual("sourdaw-cascade-open-input")
            .expect("virtual source port");

        let midi_in =
            midir::MidiInput::new("sourdaw-shutdown-fixture-input").expect("test MidiInput");
        let port = midi_in
            .ports()
            .into_iter()
            .find(|port| {
                midi_in.port_name(port).is_ok_and(|name| {
                    crate::commands::midi::stable_port_name(&port.id(), &name)
                        == CASCADE_SOURCE_LISTED_NAME
                })
            })
            .expect("the virtual source port must be visible to an input enumeration");
        let connection = midi_in
            .connect(&port, "sourdaw-shutdown-fixture", |_, _, _| {}, ())
            .expect("opening the virtual source must succeed");
        let midi = crate::commands::midi::MidiState::with_connection_for_test(connection);

        let report = shutdown(
            &CollabState::default(),
            &midi,
            &AppState::default(),
            Some(&NoWindowHost),
        );

        assert!(
            report.closed_midi_input,
            "the cascade must report releasing the open device"
        );
        assert!(
            !midi.close_open_input(),
            "nothing may be left open for a second pass to find"
        );
    }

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

    /// The complement, runnable everywhere: a session that never opened an
    /// input reports no MIDI step, rather than a fabricated close.
    #[test]
    fn the_cascade_reports_no_midi_step_when_no_input_was_open() {
        let report = shutdown(
            &CollabState::default(),
            &MidiState::default(),
            &AppState::default(),
            Some(&NoWindowHost),
        );

        assert!(!report.closed_midi_input);
    }
}
