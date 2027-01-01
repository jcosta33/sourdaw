use super::close::remove_recorded_editor_window;
use super::control::owning_runtime;
use super::control::ATTACH_TRANSIT_WAIT;
use super::control::EDITOR_CONTROL_TIMEOUT;
use super::errors::PluginGuiError;
use super::types::PluginGuiCloseReport;
use crate::commands::plugins::lock_plugin_lifecycle;
use crate::commands::plugins::try_lock_plugin_lifecycle;
use crate::commands::plugins::PluginLifecycleLease;
use crate::host::dormant_attach_wake::note_hold_released;
use crate::host::dormant_attach_wake::AttachHold;
use crate::host::dormant_attach_wake::DormantRuntimeRelease;
use crate::host::dormant_attach_wake::RuntimeClone;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::NoWindowHost;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::HostedRuntime;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::MutexGuard;
use std::sync::TryLockError;

/// Record one plugin instance's close attempt into the closed/failed report.
///
/// A close of *all* editors is a convergence operation across independent
/// instances: one that is mid-unload, or that holds its control lock past the
/// 2 s timeout, says nothing about the others. Propagating its error abandoned
/// every remaining instance AND the window destruction that follows, so a
/// single slow plugin left native windows on screen with no owner and no way to
/// close them. Each outcome is recorded and the pass continues; reached
/// instances have their windows destroyed, while unreached instances keep their
/// window record and native window.
fn record_plugin_gui_close_outcome(
    report: &mut PluginGuiCloseReport,
    instance_id: &str,
    close_result: Result<(), PluginGuiError>,
) {
    match close_result {
        Ok(()) => report.closed_instance_ids.push(instance_id.to_string()),
        Err(error) => report.errors.push(format!("{}: {}", instance_id, error)),
    }
}

/// Close every open plugin editor window.
///
/// Registered as a command for the webview, and called on the app-exit path so
/// a session's editors get their CLAP `gui.destroy` before the process goes
/// away.
///
/// The report speaks only about editors: an instance with no recorded editor
/// window has nothing to close and appears in neither list. Returns the
/// instances whose editors closed and, per failing instance, the reason. On a
/// worker, an instance missing from both stores waits up to
/// [`ATTACH_TRANSIT_WAIT`] for an attach's lifecycle lease before deciding it
/// is absent. Native windows are destroyed for reached instances (including
/// ones whose plugin refused `close_gui`) and for genuinely absent orphan
/// records; an unreached instance keeps its recorded window and is named in
/// `errors`.
pub async fn close_all_plugin_guis(
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<PluginGuiCloseReport, String> {
    close_every_plugin_gui_async(Some(windows_host), state)
        .await
        .map_err(|error| error.to_string())
}

/// Take the command-owned instances, without parking the shell's UI thread on a
/// worker that may be waiting for that very thread.
///
/// `None` means the store was busy and this pass must skip it. Only the UI
/// thread refuses: every other caller is a worker, and a worker waiting here
/// closes no cycle — it is the side the UI thread is never waiting on.
///
/// A poisoned store is still an error rather than a refusal: nothing is holding
/// it, so nothing is going to release it, and a caller that treated it as
/// contention would report a permanent condition as a transient one.
fn claim_command_owned_instances<'stores>(
    state: &'stores AppState,
    editor_thread: &dyn PluginWindowHost,
) -> Result<Option<MutexGuard<'stores, HashMap<String, PluginInstanceData>>>, PluginGuiError> {
    if !editor_thread.is_ui_thread() {
        return state
            .plugins
            .lock()
            .map(Some)
            .map_err(PluginGuiError::lock("plugins"));
    }

    match state.plugins.try_lock() {
        Ok(plugins) => Ok(Some(plugins)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Poisoned(error)) => Err(PluginGuiError::lock("plugins")(error)),
    }
}

/// A lease acquired via `try_lock_plugin_lifecycle` (which sets
/// `wakes_reattach: false` for the attach pass itself) wrapped so dropping it
/// releases the guard and then notifies the dormant re-attach wake.
struct WakingLifecycleLease(Option<PluginLifecycleLease>);

impl WakingLifecycleLease {
    fn new(lease: PluginLifecycleLease) -> Self {
        Self(Some(lease))
    }
}

impl Drop for WakingLifecycleLease {
    fn drop(&mut self) {
        drop(self.0.take());
        note_hold_released(AttachHold::LifecycleLease);
    }
}

/// Close one plugin runtime's editor, without parking the shell's UI thread on
/// the instance's control gate.
///
/// The gate's wait is far longer than the editor hop's, which is the whole
/// ordering that keeps a quit survivable: a worker holding this gate may be
/// waiting for the UI thread, so the UI thread claiming it would close the
/// cycle. It refuses instead, and the refusal is reported rather than swallowed
/// — an editor that did not get its `gui.destroy` is exactly what the exit
/// report exists to name.
fn close_runtime_editor(
    runtime: &SharedHostedPlugin,
    editor_thread: &dyn PluginWindowHost,
) -> Result<(), PluginGuiError> {
    let close = |plugin: &mut HostedRuntime| plugin.close_gui();

    if editor_thread.is_ui_thread() {
        return runtime
            .try_with_control_on_ui_thread(EDITOR_CONTROL_TIMEOUT, editor_thread, close)
            .map_err(PluginGuiError::from);
    }
    runtime
        .with_control_on_ui_thread(EDITOR_CONTROL_TIMEOUT, editor_thread, close)
        .map_err(PluginGuiError::from)
}

struct CloseAllPass {
    recorded_windows: HashMap<String, String>,
    unreached: std::collections::BTreeSet<String>,
    command_owned_busy: bool,
    command_store_kept_window: bool,
    keep_windows: std::collections::HashSet<String>,
    report: PluginGuiCloseReport,
}

enum NonBlockingLookup {
    Found(RuntimeClone),
    CommandStoreBusy,
    NotFound,
}

pub(super) enum UnreachedOutcome {
    Found(RuntimeClone),
    Absent,
    KeepWindowAlreadyReported,
    Unreachable(PluginGuiError),
}

fn begin_close_every_plugin_gui(
    editor_thread: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<CloseAllPass, PluginGuiError> {
    // Membership in `plugin_windows` is what "has an editor" means. Reporting an
    // instance with no editor as closed, or as failing to close, describes work
    // that was never owed — and on the exit path that noise is the only signal a
    // real failure has.
    let recorded_windows: HashMap<String, String> = {
        let windows = state
            .plugin_windows
            .lock()
            .map_err(PluginGuiError::lock("plugin_windows"))?;
        windows
            .instance_ids()
            .filter_map(|instance_id| {
                windows
                    .get(instance_id)
                    .map(|label| (instance_id.to_string(), label.clone()))
            })
            .collect()
    };
    let mut unreached: std::collections::BTreeSet<String> =
        recorded_windows.keys().cloned().collect();
    let mut command_owned_busy = false;
    let mut report = PluginGuiCloseReport::default();

    // Close all command-owned GUIs. The runtimes are cloned out and the store
    // released before any editor call, so a dormant instance that never returns
    // holds only its own gate.
    match claim_command_owned_instances(state, editor_thread)? {
        Some(plugins) => {
            let command_owned: Vec<(String, Arc<SharedHostedPlugin>)> = plugins
                .iter()
                .filter(|(instance_id, _)| unreached.contains(*instance_id))
                .map(|(instance_id, instance)| (instance_id.clone(), Arc::clone(&instance.plugin)))
                .collect();
            drop(plugins);
            for (instance_id, _) in &command_owned {
                unreached.remove(instance_id);
            }
            // Bound after the clones, so it drops after the loop has let each
            // of them go: the attach those clones refused is woken by it.
            let _dormant_release =
                DormantRuntimeRelease::watching(command_owned.iter().map(|(_, runtime)| runtime));
            for (instance_id, runtime) in command_owned {
                let close_result = close_runtime_editor(&runtime, editor_thread);
                record_plugin_gui_close_outcome(&mut report, &instance_id, close_result);
            }
        }
        None => {
            command_owned_busy = true;
        }
    }

    let engine_owned: Vec<(String, Arc<SharedHostedPlugin>)> = {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginGuiError::lock("engine_plugins"))?;
        engine_plugins
            .iter()
            .filter(|(instance_id, _)| unreached.contains(*instance_id))
            .map(|(instance_id, instance)| (instance_id.clone(), Arc::clone(&instance.runtime)))
            .collect()
    };
    for (instance_id, _) in &engine_owned {
        unreached.remove(instance_id);
    }
    for (instance_id, runtime) in engine_owned {
        let close_result = close_runtime_editor(&runtime, editor_thread);
        record_plugin_gui_close_outcome(&mut report, &instance_id, close_result);
    }

    Ok(CloseAllPass {
        recorded_windows,
        unreached,
        command_owned_busy,
        command_store_kept_window: false,
        keep_windows: std::collections::HashSet::new(),
        report,
    })
}

fn lookup_runtime_non_blocking(
    instance_id: &str,
    state: &AppState,
    editor_thread: &dyn PluginWindowHost,
) -> Result<NonBlockingLookup, PluginGuiError> {
    let command_store_busy = match claim_command_owned_instances(state, editor_thread)? {
        Some(plugins) => {
            if let Some(instance) = plugins.get(instance_id) {
                return Ok(NonBlockingLookup::Found(RuntimeClone::dormant(
                    &instance.plugin,
                )));
            }
            false
        }
        None => true,
    };

    let engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginGuiError::lock("engine_plugins"))?;
    if let Some(instance) = engine_plugins.get(instance_id) {
        return Ok(NonBlockingLookup::Found(RuntimeClone::engine_owned(
            &instance.runtime,
        )));
    }

    if command_store_busy {
        Ok(NonBlockingLookup::CommandStoreBusy)
    } else {
        Ok(NonBlockingLookup::NotFound)
    }
}

pub(super) fn resolve_unreached_without_waiting(
    instance_id: &str,
    state: &AppState,
    editor_thread: &dyn PluginWindowHost,
    command_owned_busy: bool,
) -> Result<UnreachedOutcome, PluginGuiError> {
    let lease = try_lock_plugin_lifecycle(instance_id).map(WakingLifecycleLease::new);
    let lease_was_acquired = lease.is_some();
    let lookup = lookup_runtime_non_blocking(instance_id, state, editor_thread)?;
    drop(lease);

    Ok(match lookup {
        NonBlockingLookup::Found(runtime) => UnreachedOutcome::Found(runtime),
        NonBlockingLookup::CommandStoreBusy if !lease_was_acquired => {
            UnreachedOutcome::Unreachable(PluginGuiError::LifecycleHeld)
        }
        NonBlockingLookup::CommandStoreBusy if command_owned_busy => {
            UnreachedOutcome::KeepWindowAlreadyReported
        }
        NonBlockingLookup::CommandStoreBusy => {
            UnreachedOutcome::Unreachable(PluginGuiError::CommandStoreBusy)
        }
        NonBlockingLookup::NotFound if lease_was_acquired => UnreachedOutcome::Absent,
        NonBlockingLookup::NotFound => UnreachedOutcome::Unreachable(PluginGuiError::LifecycleHeld),
    })
}

async fn resolve_unreached_after_attach_transit(
    instance_id: &str,
    state: &AppState,
) -> Result<UnreachedOutcome, PluginGuiError> {
    if let Some(runtime) = owning_runtime(state, instance_id)? {
        return Ok(UnreachedOutcome::Found(runtime));
    }

    let lease = tokio::time::timeout(ATTACH_TRANSIT_WAIT, lock_plugin_lifecycle(instance_id))
        .await
        .ok();
    let runtime = owning_runtime(state, instance_id)?;
    let lease_was_acquired = lease.is_some();
    drop(lease);

    Ok(match runtime {
        Some(runtime) => UnreachedOutcome::Found(runtime),
        None if lease_was_acquired => UnreachedOutcome::Absent,
        None => UnreachedOutcome::Unreachable(PluginGuiError::LifecycleHeld),
    })
}

fn apply_unreached_outcome(
    pass: &mut CloseAllPass,
    instance_id: String,
    outcome: UnreachedOutcome,
    editor_thread: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<(), PluginGuiError> {
    match outcome {
        UnreachedOutcome::Found(runtime) => {
            let expected_label = pass.recorded_windows.get(&instance_id).map(String::as_str);
            let still_matches = state
                .plugin_windows
                .lock()
                .map_err(PluginGuiError::lock("plugin_windows"))?
                .get(&instance_id)
                .map(String::as_str)
                == expected_label;
            if !still_matches {
                return Ok(());
            }
            let close_result = close_runtime_editor(&runtime, editor_thread);
            record_plugin_gui_close_outcome(&mut pass.report, &instance_id, close_result);
        }
        UnreachedOutcome::Absent => {}
        UnreachedOutcome::KeepWindowAlreadyReported => {
            pass.command_store_kept_window = true;
            pass.keep_windows.insert(instance_id);
        }
        UnreachedOutcome::Unreachable(error) => {
            pass.keep_windows.insert(instance_id.clone());
            record_plugin_gui_close_outcome(&mut pass.report, &instance_id, Err(error));
        }
    }

    Ok(())
}

/// Remove recorded windows for every instance except those that could not be
/// reached, then destroy them outside the `plugin_windows` lock.
///
/// Reached instances whose plugins refused `close_gui` and genuinely absent
/// orphan records are removed only when the record still carries the label this
/// pass snapshotted; an unreached instance keeps its record and window so a
/// later pass can still find and close it.
fn finish_close_every_plugin_gui(
    mut pass: CloseAllPass,
    windows_host: Option<&dyn PluginWindowHost>,
    state: &AppState,
) -> Result<PluginGuiCloseReport, PluginGuiError> {
    let labels: Vec<String> = {
        let mut windows = state
            .plugin_windows
            .lock()
            .map_err(PluginGuiError::lock("plugin_windows"))?;
        let mut labels = Vec::new();
        for (instance_id, label) in &pass.recorded_windows {
            if pass.keep_windows.contains(instance_id) {
                continue;
            }
            if remove_recorded_editor_window(&mut windows, instance_id, label) {
                labels.push(label.clone());
            }
        }
        labels
    };

    for label in labels {
        if let Some(windows_host) = windows_host {
            windows_host.destroy_window(&label);
        }
    }

    if pass.command_store_kept_window {
        pass.report.errors.push(
            "Command-owned plugin instances were busy; their editors were not closed".to_string(),
        );
    }

    Ok(pass.report)
}

async fn close_every_plugin_gui_async(
    windows_host: Option<&dyn PluginWindowHost>,
    state: &AppState,
) -> Result<PluginGuiCloseReport, PluginGuiError> {
    let editor_thread = windows_host.unwrap_or(&NoWindowHost);
    if editor_thread.is_ui_thread() {
        return close_every_plugin_gui(windows_host, state);
    }

    let mut pass = begin_close_every_plugin_gui(editor_thread, state)?;
    let unreached = std::mem::take(&mut pass.unreached);
    for instance_id in unreached {
        let outcome = resolve_unreached_after_attach_transit(&instance_id, state).await?;
        apply_unreached_outcome(&mut pass, instance_id, outcome, editor_thread, state)?;
    }
    finish_close_every_plugin_gui(pass, windows_host, state)
}

/// The window host is optional because the exit path may run after the shell's
/// windows are already gone: the CLAP `gui.destroy` still has to happen, and a
/// missing window server is not a reason to skip it.
///
/// Runs on the shell's UI thread at exit and on a worker when the webview asks
/// (through [`close_all_plugin_guis`]), and the difference matters: on the UI
/// thread nothing here may wait for a lock or lifecycle lease a worker holds,
/// because that worker may be waiting for this thread to run its editor call.
/// An instance that could not be reached keeps its window record and native
/// window and is named in `errors`.
pub(crate) fn close_every_plugin_gui(
    windows_host: Option<&dyn PluginWindowHost>,
    state: &AppState,
) -> Result<PluginGuiCloseReport, PluginGuiError> {
    // An exit that has already lost its windows has also lost the shell thread
    // they lived on, and `NoWindowHost` says so: the editor calls run here,
    // which is the only thread left to run them on.
    let editor_thread = windows_host.unwrap_or(&NoWindowHost);
    let mut pass = begin_close_every_plugin_gui(editor_thread, state)?;
    let unreached = std::mem::take(&mut pass.unreached);
    for instance_id in unreached {
        let outcome = resolve_unreached_without_waiting(
            &instance_id,
            state,
            editor_thread,
            pass.command_owned_busy,
        )?;
        apply_unreached_outcome(&mut pass, instance_id, outcome, editor_thread, state)?;
    }
    finish_close_every_plugin_gui(pass, windows_host, state)
}
