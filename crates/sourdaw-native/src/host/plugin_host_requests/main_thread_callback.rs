use super::registered_ui::{registered_ui_thread, try_read_ui_thread};
use super::{EnginePlugins, DRAIN_CONTROL_TIMEOUT};
use crate::host::native_bridge::{PluginControlError, SharedHostedPlugin};
use crate::host::ui_thread::{UiThread, UiThreadError};
use crate::host::{all_engine_runtimes, retry_unreached_instance};
use daw_plugin_host::{signal_pending_main_thread_callback, HostedPluginRuntime};
use std::sync::Arc;
use std::time::Instant;

/// Carry pending CLAP callbacks to the registered UI thread. Requests share a
/// hint because they can arrive on the audio thread without allocating an id.
pub(super) fn service_pending_main_thread_callbacks(engine_plugins: &EnginePlugins) {
    let Some(ui) = registered_ui_thread() else {
        signal_pending_main_thread_callback();
        return;
    };

    for (instance_id, runtime) in all_engine_runtimes(engine_plugins, "main-thread callback") {
        match visit_main_thread_callback(&runtime, instance_id.clone(), engine_plugins, &ui) {
            Ok(true) => signal_pending_main_thread_callback(),
            Ok(false) => {}
            Err(error) => retry_unreached_instance(
                &runtime,
                &instance_id,
                "main-thread callback",
                &error,
                signal_pending_main_thread_callback,
            ),
        }
    }
}

pub(super) fn visit_main_thread_callback(
    runtime: &Arc<SharedHostedPlugin>,
    instance_id: String,
    engine_plugins: &EnginePlugins,
    ui: &Arc<dyn UiThread>,
) -> Result<bool, PluginControlError<UiThreadError>> {
    let deadline = Instant::now() + DRAIN_CONTROL_TIMEOUT;
    let visit = runtime.try_control_visit()?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    let pending = visit.with_seam(remaining, |plugin| {
        Ok::<_, UiThreadError>(plugin.has_pending_main_thread_callback())
    })?;
    if !pending {
        return Ok(false);
    }

    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Ok(true);
    }

    let expected_ui = Arc::clone(ui);
    let owner = Arc::clone(runtime);
    let instances = Arc::clone(engine_plugins);
    visit.on_ui_thread_within(ui.as_ref(), remaining, remaining, move |plugin| {
        let callback = {
            let Some(registered) = try_read_ui_thread() else {
                return true;
            };
            if !registered
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &expected_ui))
            {
                return true;
            }
            let Ok(instances) = instances.try_lock() else {
                return true;
            };
            match instances.get(&instance_id) {
                Some(entry) if Arc::ptr_eq(&entry.runtime, &owner) => {}
                Some(_) => return true,
                None => return false,
            }
            if owner.ensure_public_control_allowed().is_err() {
                return false;
            }
            // Unload withdraws the owner under this same registry lock.
            plugin.claim_main_thread_callback()
        };
        if let Some(callback) = callback {
            callback();
        }
        false
    })
}
