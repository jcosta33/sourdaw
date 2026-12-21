use super::gates::ObservedGateGuard;
use super::host_runtime::tear_down_runtime_on_ui_thread;
use super::plugin_error::PluginCommandError;
use crate::host::plugin_window::PluginWindowHost;
use crate::host::tail_watcher::next_tail_sequence;
use crate::state::AppState;
use daw_engine::scheduler::HOSTED_PLUGIN_RESERVE;
use daw_plugin_host::HostedPluginRuntime;
use daw_plugin_host::HostedRuntime;
use std::collections::HashMap;
use std::time::Duration;

/// The tail a freshly activated plugin reports, with its place in the host-wide
/// tail order taken at the same read. Runs on the load's control thread before
/// the instance is shared, so it takes an atomic counter step and nothing the
/// audio thread contends for.
pub(crate) fn read_load_tail<Runtime: HostedPluginRuntime>(runtime: &Runtime) -> (u32, u64) {
    (runtime.tail_samples(), next_tail_sequence())
}

pub(crate) fn ensure_plugin_instance_id_available(
    state: &AppState,
    instance_id: &str,
) -> Result<(), PluginCommandError> {
    let plugins = state
        .plugins
        .lock()
        .map_err(PluginCommandError::lock("plugins"))?;
    let engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginCommandError::lock("engine_plugins"))?;

    if plugins.contains_key(instance_id) || engine_plugins.contains_key(instance_id) {
        return Err(PluginCommandError::InstanceAlreadyExists {
            instance_id: instance_id.to_string(),
        });
    }
    Ok(())
}

/// Refuse when the session already holds its ceiling of engine-owned hosted
/// instances.
///
/// Nothing native enumerates hosted instances — the map is unbounded, keyed by
/// instance id — so the ceiling is stated by the engine
/// (`HOSTED_PLUGIN_RESERVE`) and enforced here, control-side, where the
/// refusal reaches the user. The effect table's hosted-plugin reserve is sized
/// to exactly this number, so
/// a load past it must never reach the audio thread: its refusal is a counter
/// the loader cannot read, and the plugin it refused would sit in the rack
/// passing dry audio forever.
///
/// Takes the map its caller holds: `load_plugin`'s early check wraps its own
/// brief acquisition (ergonomics — fail before the library is constructed),
/// while the insert section calls this under the guard it inserts against,
/// which is the ceiling that closes the count-then-act race.
pub(crate) fn ensure_hosted_plugin_session_headroom(
    engine_plugins: &HashMap<String, crate::state::EnginePluginInstanceData>,
) -> Result<(), PluginCommandError> {
    if engine_plugins.len() >= HOSTED_PLUGIN_RESERVE {
        return Err(PluginCommandError::SessionFull);
    }
    Ok(())
}

/// The insert section of `load_plugin`: the session ceiling re-decided in
/// the same critical section as the insert, and the one place a hosted
/// instance record is created.
///
/// The early check at the top of `load_plugin` is ergonomics — it fails a
/// hopeless load before the plugin library is even constructed — but it
/// reads the count under a lock it drops, and two concurrent loads with
/// distinct instance ids can both pass it. This is the ceiling: whatever
/// count this critical section sees, it also inserts against, so nothing
/// slips past `HOSTED_PLUGIN_RESERVE` between its early check and its
/// insert. A refusal here is clean: `load_plugin` reaches this section
/// having reserved only a monotonic plugin id (never reused, safe to burn) —
/// no engine command has been pushed and no record exists.
///
/// Standing alone, engine-free, on purpose: reaching `load_plugin`'s engine
/// section needs an activated plugin and a live engine handle, so this seam
/// is where the ceiling's atomicity with the insert is tested.
pub(crate) fn insert_engine_plugin_record(
    state: &AppState,
    instance_id: &str,
    record: crate::state::EnginePluginInstanceData,
) -> Result<(), PluginCommandError> {
    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginCommandError::lock("engine_plugins"))?;
    ensure_hosted_plugin_session_headroom(&engine_plugins)?;
    engine_plugins.insert(instance_id.to_string(), record);
    Ok(())
}

/// How long the registration waits for the RT seam to install the plugin's
/// host-request wake.
///
/// The same bound every other control visit uses. The wait is normally nothing
/// — the instance was registered a moment ago — and the deadline is there for
/// an audio thread already inside a block that never completes.
pub(crate) const HOST_REQUEST_WAKE_INSTALL_TIMEOUT: Duration = Duration::from_secs(2);

/// Why a plugin that would not activate is refused.
///
/// One wording for both the load's own check and the engine registration's
/// guard, because they are the same refusal reaching a caller by two routes and
/// a caller that matched on one of them would miss the other. The format is
/// behind both: `create_hosted_runtime` was the last step that knew one, so this
/// names the plugin rather than its backend.
pub(crate) fn activation_refusal_reason(name: &str) -> PluginCommandError {
    PluginCommandError::ActivationFailed {
        name: name.to_string(),
    }
}

/// Why a runtime activated at one rate is refused the engine running at
/// another.
///
/// One wording for both the load path and the dormant-attach path, both of
/// which reach [`register_runtime_with_engine`]'s single copy of this guard: a
/// plugin handed to an engine on another clock renders mistuned and reports a
/// latency off by the ratio, so it is parked and left dormant and degraded
/// rather than wrong.
pub(crate) fn activation_rate_refusal_reason(
    name: &str,
    runtime_rate: f64,
    engine_rate: f64,
) -> PluginCommandError {
    PluginCommandError::ActivationRateMismatch {
        name: name.to_string(),
        runtime_rate,
        engine_rate,
    }
}

/// Refuse a load that has already built its runtime, in the order a refusal has
/// to happen in.
///
/// The runtime gate is released first and the plugin's own teardown —
/// `deactivate`, `destroy`, `deinit_entry`, third-party code of unbounded
/// duration — runs after it. `PLUGIN_RUNTIME_GATE` is fair, so a quit-path
/// `unload_all_plugin_runtimes` queued for the write behind that teardown parks
/// every later load and unload behind itself, and each graph batch's `try_read`
/// attach fails outright for as long as it lasts.
///
/// The instance's lifecycle lease is deliberately **not** released here: it
/// stays with the caller until it returns. That lease holds off exactly one
/// thing — another operation on this same instance — and that is the operation
/// which must wait. A refusal reaches the renderer as a load error the musician
/// retries on the same device; released early, the retry takes the free lease,
/// passes [`ensure_plugin_instance_id_available`] because the refused instance
/// is in no map, and calls the plugin's entry point on the very bundle this
/// teardown is still running `deinit_entry` and `dlclose` on.
///
/// Takes the guard by value so that the release is this function's own
/// statement rather than a scope ending somewhere below. The runtime gate and
/// the lifecycle lease are function-scope in [`load_plugin_under_runtime_gate`],
/// so reverse declaration order is what each exit between the runtime's
/// construction and its handover would otherwise fall back on — which is the
/// teardown-under-the-gate this exists to prevent.
///
/// The teardown itself runs on the shell's UI thread
/// ([`tear_down_runtime_on_ui_thread`]), still inside the lease.
pub(crate) fn refuse_load(
    runtime: HostedRuntime,
    reason: PluginCommandError,
    gate: ObservedGateGuard<tokio::sync::RwLockReadGuard<'_, ()>>,
    ui: &dyn PluginWindowHost,
    state: &AppState,
) -> PluginCommandError {
    drop(gate);
    tear_down_runtime_on_ui_thread(ui, state, runtime);
    reason
}
