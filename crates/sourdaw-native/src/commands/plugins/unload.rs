use super::gates::{
    lock_plugin_lifecycle, observe_gate_release,
    remove_engine_plugin_record_after_scheduler_removal, PLUGIN_RUNTIME_GATE,
};
use super::plugin_error::PluginCommandError;
use super::plugin_types::PluginUnloadReply;
use crate::commands::graph;
use crate::commands::graph::StripReportPayload;
use crate::host::dormant_attach_wake;
use crate::host::dormant_attach_wake::RuntimeClone;
use crate::host::plugin_window::NoWindowHost;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;
use daw_core::PluginInstanceId;
use daw_plugin_host::AudioPlugin;
use std::collections::BTreeSet;
use std::sync::Arc;

pub(crate) fn remove_plugin_window(
    instance_id: &str,
    windows_host: Option<&dyn PluginWindowHost>,
    state: &AppState,
) {
    let window_label = match state.plugin_windows.lock() {
        Ok(mut windows) => windows.remove(instance_id),
        Err(poisoned) => poisoned.into_inner().remove(instance_id),
    };
    if let (Some(windows_host), Some(label)) = (windows_host, window_label) {
        windows_host.destroy_window(&label);
    }
}

pub async fn unload_plugin(
    instance_id: Option<PluginInstanceId>,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<PluginUnloadReply, String> {
    match instance_id {
        Some(instance_id) => {
            let mut reply = PluginUnloadReply::default();
            {
                let _runtime_guard = observe_gate_release(PLUGIN_RUNTIME_GATE.read().await);
                match unload_plugin_runtime(&instance_id.0, Some(windows_host), state).await {
                    Ok(reports) => {
                        reply.unloaded_instance_ids.push(instance_id.0);
                        reply.reports = reports;
                    }
                    Err(error) => reply.errors.push(error.to_string()),
                }
            }
            // The read guard above ends with the block, not with this
            // function: `unload_plugin_runtime` no longer sweeps, so this is
            // the moment a retired runtime's teardown is safe to run. Run it
            // here rather than under the guard — `PLUGIN_RUNTIME_GATE` is
            // fair, so a queued `unload_all_plugin_runtimes` writer would
            // otherwise wait out third-party teardown of unbounded length.
            state.sweep_retired_engine_plugins(windows_host);
            Ok(reply)
        }
        None => unload_all_plugin_runtimes(Some(windows_host), state)
            .await
            .map_err(|error| error.to_string()),
    }
}

/// Fold per-instance strip reports from a cascade into one entry per strip,
/// keeping the last.
///
/// Each report is built from the registry as it stood right after its own
/// instance's release committed, so a strip two cascade instances shared
/// carries an earlier, incomplete chain in its first report and the final
/// one in its last — keeping the last is keeping the true final chain,
/// without a second pass over the registry once the cascade is done.
pub(crate) fn dedupe_strip_reports_keeping_last(
    reports: Vec<StripReportPayload>,
) -> Vec<StripReportPayload> {
    let mut deduped: Vec<StripReportPayload> = Vec::new();
    for report in reports {
        match deduped.iter_mut().find(|entry| entry.id == report.id) {
            Some(entry) => *entry = report,
            None => deduped.push(report),
        }
    }
    deduped
}

pub(crate) async fn unload_all_plugin_runtimes(
    windows_host: Option<&dyn PluginWindowHost>,
    state: &AppState,
) -> Result<PluginUnloadReply, PluginCommandError> {
    let mut reply = PluginUnloadReply::default();
    let mut reports = Vec::new();
    {
        // Declared before the guard so it drops after it, on every exit: the
        // writer is the one hold that refuses a whole attach pass.
        let _gate_release = dormant_attach_wake::RuntimeGateRelease;
        let _runtime_guard = observe_gate_release(PLUGIN_RUNTIME_GATE.write().await);
        let instance_ids = {
            let plugins = state
                .plugins
                .lock()
                .map_err(PluginCommandError::lock("plugins"))?;
            let engine_plugins = state
                .engine_plugins
                .lock()
                .map_err(PluginCommandError::lock("engine_plugins"))?;
            plugins
                .keys()
                .chain(engine_plugins.keys())
                .cloned()
                .collect::<BTreeSet<_>>()
        };
        for instance_id in instance_ids {
            match unload_plugin_runtime(&instance_id, windows_host, state).await {
                Ok(strip_reports) => {
                    reply.unloaded_instance_ids.push(instance_id);
                    reports.extend(strip_reports);
                }
                Err(error) => reply.errors.push(error.to_string()),
            }
        }
    }
    // One sweep for the whole cascade, after the write guard above is gone:
    // the gate has to be free either way, and a sweep per instance inside the
    // loop would only repeat the same wait under it once per instance.
    state.sweep_retired_engine_plugins(editor_thread(windows_host));
    reply.reports = dedupe_strip_reports_keeping_last(reports);
    Ok(reply)
}

/// The thread an instance's editor teardown must run on.
///
/// A teardown can run with no window host at all — a shell may lose its windows
/// before its last instance — and [`NoWindowHost`] says so: the editor calls then
/// run on this thread, which is the only one left to run them on.
pub(crate) fn editor_thread(windows_host: Option<&dyn PluginWindowHost>) -> &dyn PluginWindowHost {
    windows_host.unwrap_or(&NoWindowHost)
}

/// Take the instance's chain entries out of the live graph, then retire it.
///
/// Order is the whole point. A chain entry naming a retired effect is not
/// counted anywhere — `resolve_effect` returns `None` on a failed
/// effect-table lookup, and both `TrackDeviceChain::run_device` and
/// `run_generator` return without processing it, a hosted instance being
/// spliced as a generator — so it is a silent passthrough for as long as it
/// stands, and on a rolling engine no topology replacement ever arrives to
/// clear it. Retiring first would therefore open that hole for the rest of the
/// session; releasing first closes it before the hole can exist.
///
/// Both guards are held across the pair so the release ops and the retirement
/// reach the ring from one producer with nothing interleaved. They are taken
/// registry-then-engine, the order `apply_graph_commands` takes them in, which
/// is what keeps a concurrent batch from deadlocking against this one.
///
/// The removal is computed on a working clone and committed only once the ring
/// has taken the batch, the law `map_batch` follows: a batch the ring refused
/// is not a fence, and a registry that had already forgotten a chain entry the
/// engine still holds could never name it again — the caller's later
/// `remove-device` would find no device and do nothing.
///
/// Answers with the strip reports for every strip the release actually
/// touched, built from the committed clone after the ring has taken the
/// batch — never from the working clone before it, which could describe a
/// release the engine went on to refuse. A refused release, or one with
/// nothing to release, reports no strip.
pub(crate) fn release_then_retire_engine_plugin(
    engine_plugin_id: usize,
    state: &AppState,
) -> Result<Vec<StripReportPayload>, PluginCommandError> {
    let mut registry = state
        .graph
        .lock()
        .map_err(PluginCommandError::lock("graph registry"))?;
    let mut engine_guard = state
        .engine
        .lock()
        .map_err(PluginCommandError::lock("engine"))?;
    let Some(engine) = engine_guard.as_mut() else {
        return Err(PluginCommandError::EngineNotRunning);
    };

    let mut working = registry.clone();
    let release = working.release_engine_plugin(engine_plugin_id);
    let mut reports = Vec::new();
    if !release.ops.is_empty() {
        // Read before the send, so the step after it has nothing left to fail.
        let release_reports = graph::live_strip_reports(&working, &release.touched_strip_ids)
            .map_err(PluginCommandError::Graph)?;
        // The reserved slot is the `RemovePlugin` push below: the
        // retirement must not find the ring full behind the release.
        match engine.send_graph_batch_with_headroom(release.ops, 1) {
            Ok(()) => {
                working.record_fenced_batch();
                reports = release_reports;
                *registry = working;
            }
            Err(error) => {
                // Logged and carried on, with the clone discarded. The
                // retirement still goes: refusing here would abandon an unload
                // the caller has already begun, and the entry the registry
                // keeps is what lets a later batch unlink it. No report is
                // owed for a release the registry never committed.
                eprintln!(
                    "[Plugin] chain release before unload was refused: {:?}",
                    error
                );
            }
        }
    }

    engine
        .remove_plugin(engine_plugin_id)
        .map_err(PluginCommandError::Engine)?;
    // Scheduler retirement purges its detector edge even if the preceding
    // fenced chain release was refused.
    registry.clear_detector_for_effect(engine_plugin_id);
    registry.clear_clap_aux_return_for_effect(engine_plugin_id);
    Ok(reports)
}

/// Tear one instance's runtime out of the engine and the plugin maps.
///
/// Never sweeps the retirement vec: this always runs with the caller's
/// `PLUGIN_RUNTIME_GATE` guard held — `unload_plugin`'s read guard for a
/// keyed unload, `unload_all_plugin_runtimes`'s write guard for the quit
/// cascade — so a sweep in here would tear a retired plugin's runtime down
/// under that same fair gate. The caller sweeps once its own guard is gone.
pub(crate) async fn unload_plugin_runtime(
    instance_id: &str,
    windows_host: Option<&dyn PluginWindowHost>,
    state: &AppState,
) -> Result<Vec<StripReportPayload>, PluginCommandError> {
    let _lifecycle_guard = lock_plugin_lifecycle(instance_id).await;
    let command_plugin = {
        let mut plugins = state
            .plugins
            .lock()
            .map_err(PluginCommandError::lock("plugins"))?;
        plugins.remove(instance_id)
    };
    if let Some(instance) = command_plugin {
        // The engine path's order, without the scheduler: close the lifecycle
        // so a call that cloned the runtime before the removal is refused from
        // here on, and retain before this pass lets go of its own reference.
        // A dormant call still inside the plugin holds a clone, so the sweep
        // frees the runtime only once that call returns — never under it.
        let runtime = instance.plugin;
        runtime.begin_unload();
        state.retain_retired_engine_plugin(Arc::clone(&runtime));
        // Removing a device closes its editor, and closing an editor is the same
        // thread-affine lifecycle a GUI command runs: `close_gui` reaches VST3
        // `removed` and CLAP `gui.destroy`, and running them on this worker
        // un-parents an NSView off the main thread. Behind a hung call the
        // close waits out the gate's deadline and is skipped.
        if let Err(error) = runtime.with_unload_control_on_ui_thread(
            std::time::Duration::from_secs(2),
            editor_thread(windows_host),
            |plugin| plugin.close_gui(),
        ) {
            eprintln!("[Plugin] GUI cleanup failed during unload: {error}");
        }
        remove_plugin_window(instance_id, windows_host, state);
        runtime.retire();
        // A command-owned instance names no chain entry: it never bound to
        // a strip, so there is no strip to report.
        return Ok(Vec::new());
    }

    let engine_plugin = {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        let engine_plugin = engine_plugins.get(instance_id);
        if let Some(instance) = engine_plugin {
            instance.runtime.begin_unload();
        }
        engine_plugin.map(|instance| (instance.engine_plugin_id, Arc::clone(&instance.runtime)))
    };

    if let Some((engine_plugin_id, runtime)) = engine_plugin {
        let scheduler_removal_result = release_then_retire_engine_plugin(engine_plugin_id, state);
        let reports = match scheduler_removal_result {
            Ok(reports) => reports,
            Err(error) => {
                runtime.cancel_unload();
                // Asks recorded while the instance refused control lost their
                // wakes to that refusal; the instance is live again, so carry
                // them now.
                crate::host::plugin_host_requests::carry_standing_asks(instance_id);
                return Err(error);
            }
        };

        state.retain_retired_engine_plugin(Arc::clone(&runtime));

        if let Err(error) = runtime.with_unload_control_on_ui_thread(
            std::time::Duration::from_secs(2),
            editor_thread(windows_host),
            |plugin| plugin.close_gui(),
        ) {
            eprintln!("[Plugin] GUI cleanup failed during unload: {error}");
        }

        remove_plugin_window(instance_id, windows_host, state);

        match state.engine_plugins.lock() {
            Ok(mut engine_plugins) => {
                let _ = remove_engine_plugin_record_after_scheduler_removal(
                    &mut engine_plugins,
                    instance_id,
                    Ok(()),
                );
            }
            Err(poisoned) => {
                let mut engine_plugins = poisoned.into_inner();
                let _ = remove_engine_plugin_record_after_scheduler_removal(
                    &mut engine_plugins,
                    instance_id,
                    Ok(()),
                );
            }
        }
        runtime.retire();

        // This runtime is not a sweep candidate yet even once the caller's
        // guard is gone: `runtime` is still a live reference here and the
        // scheduler removal was only queued, so the caller's sweep frees the
        // previous generation, not this one.
        drop(runtime);
        return Ok(reports);
    }

    // A keyed unload is a convergence operation: the requested runtime being
    // absent already satisfies its postcondition. This also makes a retry safe
    // when the process stopped after native teardown but before its durable
    // command-batch checkpoint advanced. No runtime means no chain entry to
    // have released, so there is no strip to report either.
    Ok(Vec::new())
}

// ── Parameter commands ──────────────────────────────────────────────────

/// The runtime of the dormant instance `instance_id` names, cloned out of the
/// map so the caller reaches the plugin with the map released.
///
/// Every vendor call on a dormant instance goes through this: the call runs
/// under the instance's own bounded control gate, so one plugin that never
/// returns holds only itself, and every other command that reads the map —
/// loads, unloads, the engine attach, quit — proceeds.
pub(crate) fn dormant_plugin_runtime(
    state: &AppState,
    instance_id: &str,
) -> Result<Option<RuntimeClone>, PluginCommandError> {
    let plugins = state
        .plugins
        .lock()
        .map_err(PluginCommandError::lock("plugins"))?;
    Ok(plugins
        .get(instance_id)
        .map(|instance| RuntimeClone::dormant(&instance.plugin)))
}
