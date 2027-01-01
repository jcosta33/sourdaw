use super::errors::PluginGuiError;
use super::types::PluginEditorSize;
use crate::commands::plugins::lock_plugin_lifecycle;
use crate::host::dormant_attach_wake::RuntimeClone;
use crate::host::plugin_window::PluginWindowHost;
use crate::host::ui_thread::EDITOR_UI_THREAD_DEADLINE;
use crate::state::AppState;
use daw_plugin_host::AudioPlugin;

/// How long an editor call waits on the RT seam once it holds the control gate,
/// the budget every engine-owned editor call already has.
pub(super) const EDITOR_CONTROL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// The dormant instance's runtime, cloned out of the command-owned map so the
/// editor call that follows runs with the map released and under the
/// instance's own bounded control gate.
pub(super) fn command_owned_runtime(
    state: &AppState,
    instance_id: &str,
) -> Result<Option<RuntimeClone>, PluginGuiError> {
    let plugins = state
        .plugins
        .lock()
        .map_err(PluginGuiError::lock("plugins"))?;
    Ok(plugins
        .get(instance_id)
        .map(|instance| RuntimeClone::dormant(&instance.plugin)))
}

/// Make one call into an instance's plugin, through whichever map owns it and
/// on the shell's UI thread.
///
/// Both stores are reached the same way: the runtime owner is cloned out of
/// its map, the map is released, and the call claims the owner's control gate.
/// The thread rule is the module's: the gate is taken here, and only the call
/// crosses.
fn call_plugin_on_ui_thread<Answer: Send + 'static>(
    instance_id: &str,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
    call: impl FnOnce(&mut (dyn AudioPlugin + 'static)) -> Answer + Send + 'static,
) -> Result<Answer, PluginGuiError> {
    if let Some(runtime) = command_owned_runtime(state, instance_id)? {
        return runtime
            .with_control_on_ui_thread(EDITOR_CONTROL_TIMEOUT, windows_host, |plugin| call(plugin))
            .map_err(PluginGuiError::from);
    }

    let is_engine_owned = state
        .engine_plugins
        .lock()
        .map(|engine_plugins| engine_plugins.contains_key(instance_id))
        .map_err(PluginGuiError::lock("engine_plugins"))?;
    if !is_engine_owned {
        return Err(PluginGuiError::no_instance(instance_id));
    }

    state
        .with_engine_plugin_on_ui_thread(instance_id, windows_host, |plugin| call(plugin))
        .map_err(PluginGuiError::from)
}

/// Resize an open editor because the host's own window was resized.
///
/// MUST be async, like every other command that reaches a window: it waits on
/// the shell's UI thread, and a synchronous command that did so from the thread
/// it is waiting for would deadlock.
///
/// Reports the size the plugin granted, which is not always the one asked for —
/// both formats let a plugin quantise a host-chosen size, and the window has to
/// end up at what it answered rather than at what the user dragged to.
pub async fn resize_plugin_gui(
    instance_id: String,
    width: u32,
    height: u32,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<PluginEditorSize, String> {
    let (width, height) =
        call_plugin_on_ui_thread(&instance_id, windows_host, state, move |plugin| {
            plugin.request_editor_size(width, height)
        })
        .and_then(|granted| granted.map_err(PluginGuiError::Editor))
        .map_err(|error| error.to_string())?;

    Ok(PluginEditorSize { width, height })
}

/// State the display scale of an editor that is already open, because its
/// window moved to a display of a different density.
///
/// The size comes back for the same reason it does from a resize: the plugin
/// lays itself out again at the new scale, and what that came to is the plugin's
/// answer rather than the host's arithmetic.
pub async fn apply_plugin_gui_scale(
    instance_id: String,
    scale_factor: f64,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<PluginEditorSize, String> {
    let (width, height) =
        call_plugin_on_ui_thread(&instance_id, windows_host, state, move |plugin| {
            plugin.apply_editor_content_scale(scale_factor)
        })
        .and_then(|granted| granted.map_err(PluginGuiError::Editor))
        .map_err(|error| error.to_string())?;

    Ok(PluginEditorSize { width, height })
}

/// Query whether a loaded plugin instance supports a custom GUI.
pub async fn is_plugin_gui_supported(
    instance_id: String,
    state: &AppState,
) -> Result<bool, String> {
    plugin_gui_support(&instance_id, state).map_err(|error| error.to_string())
}

fn plugin_gui_support(instance_id: &str, state: &AppState) -> Result<bool, PluginGuiError> {
    {
        let plugins = state
            .plugins
            .lock()
            .map_err(PluginGuiError::lock("plugins"))?;

        if let Some(instance) = plugins.get(instance_id) {
            return Ok(instance.has_gui);
        }
    }

    let engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginGuiError::lock("engine_plugins"))?;
    if let Some(instance) = engine_plugins.get(instance_id) {
        instance
            .runtime
            .ensure_public_control_allowed()
            .map_err(PluginGuiError::from)?;
        return Ok(instance.has_gui);
    }

    Err(PluginGuiError::no_instance(instance_id))
}

/// How long a close looks for an instance that is in neither store.
pub(super) const ATTACH_TRANSIT_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// The shell's bound on one editor's detach, `DETACH_DEADLINE_MS`, mirrored here
/// because the shell destroys the window when it runs out: a close still
/// waiting by then un-parents the plugin's editor from a window that no longer
/// exists.
const SHELL_EDITOR_DETACH_DEADLINE: std::time::Duration = std::time::Duration::from_millis(5_000);

const fn max_millis(first: std::time::Duration, second: std::time::Duration) -> u128 {
    let (first, second) = (first.as_millis(), second.as_millis());
    if first > second {
        first
    } else {
        second
    }
}

const _: () = assert!(
    ATTACH_TRANSIT_WAIT.as_millis() + max_millis(EDITOR_UI_THREAD_DEADLINE, EDITOR_CONTROL_TIMEOUT)
        < SHELL_EDITOR_DETACH_DEADLINE.as_millis(),
    "a close's wait for an attach and its visit — the hop to the shell's thread, or the wait \
     for a busy audio seam across re-hops, whichever is longer — must fit inside the shell's \
     detach deadline"
);

/// The runtime behind an instance, from whichever store holds it: command-owned
/// first, then engine-owned. An instance lives in exactly one of them.
pub(super) fn owning_runtime(
    state: &AppState,
    instance_id: &str,
) -> Result<Option<RuntimeClone>, PluginGuiError> {
    if let Some(runtime) = command_owned_runtime(state, instance_id)? {
        return Ok(Some(runtime));
    }
    let engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginGuiError::lock("engine_plugins"))?;
    Ok(engine_plugins
        .get(instance_id)
        .map(|instance| RuntimeClone::engine_owned(&instance.runtime)))
}

/// The instance's runtime, waiting out an attach that is moving it between the
/// stores.
///
/// An attach holds the instance's lifecycle lease for the whole move, and in the
/// middle the instance is in neither store, so a close that looked then would
/// skip the plugin's `close_gui` and let the shell destroy the window over an
/// editor the plugin still holds. The wait is taken at the lookup's miss itself,
/// and the lookup repeated once after it: a presence check made before the
/// lookup leaves a gap in which an attach can begin and the lookup still miss.
/// Acquiring the lease means the move is done. A lease still held at the bound
/// is a load or unload, not an attach, which only try-locks and moves quickly;
/// the close then proceeds as an unloaded instance's does. The lease is never
/// held across the close itself.
pub(super) async fn owning_runtime_after_attach_transit(
    instance_id: &str,
    state: &AppState,
) -> Result<Option<RuntimeClone>, PluginGuiError> {
    #[cfg(test)]
    super::tests::support::reach_owner_lookup(instance_id);
    if let Some(runtime) = owning_runtime(state, instance_id)? {
        return Ok(Some(runtime));
    }
    let transit = tokio::time::timeout(ATTACH_TRANSIT_WAIT, lock_plugin_lifecycle(instance_id));
    drop(transit.await);
    owning_runtime(state, instance_id)
}
