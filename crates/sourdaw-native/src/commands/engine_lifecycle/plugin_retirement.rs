use std::sync::Arc;
use std::time::Duration;

use daw_plugin_host::AudioPlugin;

use crate::commands::plugins::{editor_thread, remove_plugin_window};
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::{locked_or_poisoned, AppState, EnginePluginInstanceData, PluginInstanceData};

/// How long an editor close may hold the runtime's control seam, the same
/// budget the unload path gives its own close.
const EDITOR_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

/// Empty `engine_plugins`, withdrawing each record's intent to process before
/// the map's lock goes, and hand the records to the caller.
///
/// Emptying the map alone does not fence these records, because a control path
/// clones a runtime's `Arc` out of the map and then works on the clone with the
/// lock released — `open_plugin_gui` does exactly that, and rechecks
/// only the lifecycle before it opens an editor. A take that left the lifecycle
/// `Active` would let such a clone open an editor *after* the drain's own
/// `close_gui` found nothing to close, leaving a window record naming an
/// instance whose final drop then runs `gui.destroy` on the napi worker. So the
/// withdrawal happens here, inside the section that removed the record, the way
/// a keyed unload and the quit cascade both do it. It costs one atomic store
/// and one compare-exchange, and calls no plugin code, so nothing unbounded
/// enters the guarded section.
///
/// `retire` and the retention stay with the caller: those follow the editor
/// close, which is a plugin call and belongs outside every guard.
/// [`close_editor_before_retiring`] still reaches the editor through
/// `with_unload_control`, which asks the lifecycle for nothing.
pub(super) fn take_engine_owned_plugins(
    state: &AppState,
) -> Vec<(String, EnginePluginInstanceData)> {
    let mut engine_plugins = locked_or_poisoned(&state.engine_plugins);
    let drained: Vec<(String, EnginePluginInstanceData)> =
        std::mem::take(&mut *engine_plugins).into_iter().collect();
    for (_, instance) in &drained {
        instance.runtime.begin_unload();
    }
    drained
}

pub(super) fn take_dormant_plugins(state: &AppState) -> Vec<(String, PluginInstanceData)> {
    let mut plugins = locked_or_poisoned(&state.plugins);
    let drained: Vec<(String, PluginInstanceData)> =
        std::mem::take(&mut *plugins).into_iter().collect();
    for (_, instance) in &drained {
        instance.plugin.begin_unload();
    }
    drained
}

fn retire_plugin_runtimes(
    state: &AppState,
    runtimes: impl IntoIterator<Item = (String, Arc<SharedHostedPlugin>)>,
    windows_host: Option<&dyn PluginWindowHost>,
) -> Vec<String> {
    let mut retired_instance_ids = Vec::new();
    for (instance_id, runtime) in runtimes {
        close_editor_before_retiring(&instance_id, &runtime, windows_host, state);
        runtime.retire();
        state.retain_retired_engine_plugin(runtime);
        retired_instance_ids.push(instance_id);
    }
    retired_instance_ids.sort();
    retired_instance_ids
}

pub(super) fn retire_dormant_plugins(
    state: &AppState,
    instances: Vec<(String, PluginInstanceData)>,
    windows_host: &dyn PluginWindowHost,
) -> Vec<String> {
    let retired_instance_ids = retire_plugin_runtimes(
        state,
        instances
            .into_iter()
            .map(|(instance_id, instance)| (instance_id, instance.plugin)),
        Some(windows_host),
    );
    state.sweep_retired_engine_plugins(windows_host);
    retired_instance_ids
}

/// Close each drained instance's editor, then hand its runtime to the
/// retirement vec.
///
/// Runs on the records [`super::drain_the_lost_engine`] already took, with the
/// gate, the registry and every state lock released, because each call below
/// reaches third-party code behind a per-instance control wait that runs to its
/// gate deadline when a hung call holds the instance.
///
/// The editor close comes first, for the reason the process-exit cascade states
/// as its own step ordering: the final drop of a retired runtime runs the format's
/// teardown, and for an instance whose editor is still open that teardown
/// reaches CLAP `gui.destroy` and VST3 `removed` — thread-affine calls that
/// would then run on whichever worker happened to hold the last `Arc`, which
/// on this path is the napi worker rather than the shell's UI thread.
/// [`remove_plugin_window`] follows for the same reason it follows in
/// `unload_plugin_runtime`: a record left in `plugin_windows` names a window
/// for an instance the renderer has been told to reload.
///
/// Then `retire`, retain — the tail of the order the exit cascade keeps
/// (`take_live_plugin_instances`, `retire_for_reclamation`). Its head, the
/// withdrawal of the intent to process, already ran: `begin_unload` is part of
/// [`take_engine_owned_plugins`], under the lock that removed the record, so
/// that nothing reaching one of these runtimes through an `Arc` cloned before
/// the take can still be admitted as control while this loop makes its plugin
/// calls. The retention comes before this pass lets go of its own reference,
/// so a scheduler or watcher thread can never become the final owner and run
/// CLAP `destroy` on itself.
///
/// No `engine.remove_plugin`: the removal is a command onto a ring nothing
/// drains, so it would pop nothing. The scheduler's own `Arc` is released
/// when the owner thread drops the scheduler behind the handle instead.
///
/// Returns the drained records' UI instance ids, sorted ascending: the
/// renderer has no other way to learn which plugins it must reload.
pub(super) fn retire_engine_owned_plugins(
    state: &AppState,
    instances: Vec<(String, EnginePluginInstanceData)>,
    windows_host: Option<&dyn PluginWindowHost>,
) -> Vec<String> {
    retire_plugin_runtimes(
        state,
        instances
            .into_iter()
            .map(|(instance_id, instance)| (instance_id, instance.runtime)),
        windows_host,
    )
}

/// Give one retiring instance's editor its close on the shell's UI thread, and
/// forget the window that held it.
///
/// The same pair `unload_plugin_runtime` performs, reached through the same
/// helper rather than re-derived: `with_unload_control_on_ui_thread` takes the
/// runtime's control gate without asking the lifecycle for permission — the
/// instance is on its way out — and carries the call to the thread the format
/// binds it to, claiming the access seam only once it has landed there. A
/// refusal is logged and the retire carries
/// on, because a third-party editor must not be able to keep a dead engine in
/// its slot.
fn close_editor_before_retiring(
    instance_id: &str,
    runtime: &SharedHostedPlugin,
    windows_host: Option<&dyn PluginWindowHost>,
    state: &AppState,
) {
    if let Err(error) = runtime.with_unload_control_on_ui_thread(
        EDITOR_CLOSE_TIMEOUT,
        editor_thread(windows_host),
        |plugin| plugin.close_gui(),
    ) {
        eprintln!("[Plugin] GUI cleanup failed during engine retire: {error}");
    }

    remove_plugin_window(instance_id, windows_host, state);
}
