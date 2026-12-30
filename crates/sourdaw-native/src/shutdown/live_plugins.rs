use std::sync::{Arc, Weak};
use std::time::Duration;

use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::{locked_or_poisoned, AppState, EnginePluginInstanceData};

use super::reclamation::reclaim_until_waiting_budget_is_spent;
use super::ShutdownReport;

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
/// IPC admission before calling this cascade; anything already past that gate
/// when quit began is the only residual window.
///
/// It also takes no store the shell's UI thread would have to wait for. The
/// close pass ahead of it already refuses a busy store rather than parking, and
/// a pass that then parked on that same store would put the freeze back one
/// step later — with the editor hops behind it burning their own deadlines
/// against a pump only this thread can run.
pub(super) fn destroy_live_plugin_instances(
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
