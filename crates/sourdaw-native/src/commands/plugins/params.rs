use super::plugin_error::PluginCommandError;
use super::plugin_state::try_parameter_text;
use super::unload::dormant_plugin_runtime;
use crate::host::native_bridge::{
    merge_parameter_text, with_unchanged_text_carried, PolledParameters, PARAMETER_TEXT_BUDGET,
};
use crate::state::AppState;
use daw_core::PluginInstanceId;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::PluginParameter;
use std::sync::Arc;

#[cfg(test)]
type AfterPollHook = Box<dyn FnOnce()>;

#[cfg(test)]
thread_local! {
    static AFTER_POLL_HOOK: std::cell::RefCell<Option<AfterPollHook>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) struct AfterPollHookGuard {
    previous: Option<AfterPollHook>,
}

#[cfg(test)]
impl AfterPollHookGuard {
    pub(crate) fn install(hook: impl FnOnce() + 'static) -> Self {
        let previous = AFTER_POLL_HOOK.with(|slot| slot.borrow_mut().replace(Box::new(hook)));
        Self { previous }
    }
}

#[cfg(test)]
impl Drop for AfterPollHookGuard {
    fn drop(&mut self) {
        let previous = self.previous.take();
        AFTER_POLL_HOOK.with(|slot| {
            *slot.borrow_mut() = previous;
        });
    }
}

pub(crate) fn update_parameter_cache_after_enqueue(
    parameters: &mut [PluginParameter],
    param_id: u32,
    value: f64,
    enqueue_result: Result<(), PluginCommandError>,
) -> Result<(), PluginCommandError> {
    enqueue_result?;

    if let Some(parameter) = parameters
        .iter_mut()
        .find(|parameter| parameter.id == param_id)
    {
        parameter.value = value;
        parameter.display_text = None;
    }

    Ok(())
}

pub async fn set_plugin_parameter(
    instance_id: PluginInstanceId,
    param_id: u32,
    value: f64,
    state: &AppState,
) -> Result<(), String> {
    write_plugin_parameter(instance_id, param_id, value, state).map_err(|error| error.to_string())
}

pub(crate) fn write_plugin_parameter(
    instance_id: PluginInstanceId,
    param_id: u32,
    value: f64,
    state: &AppState,
) -> Result<(), PluginCommandError> {
    if !value.is_finite() {
        return Err(PluginCommandError::NonFiniteValue { value });
    }
    if let Some(runtime) = dormant_plugin_runtime(state, &instance_id.0)? {
        return runtime
            .with_control(std::time::Duration::from_secs(2), |plugin| {
                plugin.set_parameter(param_id, value);
                Ok(())
            })
            .map_err(|error| PluginCommandError::Control(error.into_refusal()));
    }

    // Resolve the runtime under the map lock and release it before the write.
    // `enqueue_parameter` waits on the instance's control gate — up to the
    // gate's deadline behind a call that is still inside the plugin — so
    // holding the map lock across the write would park every other reader of
    // this map for that whole wait.
    let runtime = {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        match engine_plugins.get(&instance_id.0) {
            Some(instance) => Arc::clone(&instance.runtime),
            None => {
                return Err(PluginCommandError::NoInstance {
                    instance_id: instance_id.0,
                })
            }
        }
    };

    let enqueue_result = runtime
        .enqueue_parameter(param_id, value)
        .map_err(PluginCommandError::ParameterWrite);

    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginCommandError::lock("engine_plugins"))?;
    match engine_plugins.get_mut(&instance_id.0) {
        // An unload+reload during the write leaves a different runtime under
        // the same id. The value was written to the old one, so it is not this
        // instance's value and must not enter its cache.
        Some(instance) if Arc::ptr_eq(&instance.runtime, &runtime) => {
            update_parameter_cache_after_enqueue(
                &mut instance.parameters,
                param_id,
                value,
                enqueue_result,
            )
        }
        _ => enqueue_result,
    }
}

pub async fn get_plugin_parameters(
    instance_id: PluginInstanceId,
    state: &AppState,
) -> Result<Vec<PluginParameter>, String> {
    read_plugin_parameters(instance_id, state).map_err(|error| error.to_string())
}

pub(crate) fn read_plugin_parameters(
    instance_id: PluginInstanceId,
    state: &AppState,
) -> Result<Vec<PluginParameter>, PluginCommandError> {
    if let Some(runtime) = dormant_plugin_runtime(state, &instance_id.0)? {
        let mut parameters = runtime
            .with_control(std::time::Duration::from_secs(2), |plugin| {
                Ok(plugin.get_parameters())
            })
            .map_err(|error| PluginCommandError::Control(error.into_refusal()))?;
        runtime.fill_parameter_text(&mut parameters, PARAMETER_TEXT_BUDGET);
        return Ok(parameters);
    }

    let runtime = {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        match engine_plugins.get(&instance_id.0) {
            Some(instance) => {
                instance
                    .runtime
                    .ensure_public_control_allowed()
                    .map_err(PluginCommandError::Control)?;
                Arc::clone(&instance.runtime)
            }
            None => {
                return Err(PluginCommandError::NoInstance {
                    instance_id: instance_id.0,
                })
            }
        }
    };

    // Poll the plugin rather than answer from the cache. The cache only ever
    // recorded writes this host made, so a user turning a knob in the plugin's
    // own editor left it stale forever — and every reader of this command, UI
    // and automation alike, read the value from before the user touched it.
    //
    // The lock is released first: the poll runs on the control seam, which can
    // wait on the audio thread, and holding the instance map across that would
    // stall every other command for the same reason.
    let polled_parameters = runtime
        .poll_parameters_with_epoch(std::time::Duration::from_secs(2))
        .map_err(PluginCommandError::Control)?;

    #[cfg(test)]
    if let Some(hook) = AFTER_POLL_HOOK.with(|slot| slot.borrow_mut().take()) {
        hook();
    }

    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginCommandError::lock("engine_plugins"))?;
    let instance =
        engine_plugins
            .get_mut(&instance_id.0)
            .ok_or_else(|| PluginCommandError::NoInstance {
                instance_id: instance_id.0.clone(),
            })?;

    // An unload+reload during the poll leaves a different runtime under the same
    // id. The snapshot describes the runtime that is gone, so it neither
    // overwrites this record's cache nor is answered as this record's values.
    let is_same_runtime = Arc::ptr_eq(&instance.runtime, &runtime);

    let Some(PolledParameters {
        mut parameters,
        write_epoch,
    }) = polled_parameters
    else {
        return Ok(instance.parameters.clone());
    };
    // A write accepted between the poll and here is newer than the snapshot
    // and is already in the cache — even if the audio thread already drained
    // it before this lock acquisition. Storing the snapshot would revert it.
    let poll_still_current = is_same_runtime
        && !runtime.has_pending_parameter_writes()
        && runtime.parameter_write_epoch() == write_epoch;
    if !poll_still_current {
        return Ok(instance.parameters.clone());
    }
    instance.parameters = with_unchanged_text_carried(&instance.parameters, &parameters);
    drop(engine_plugins);

    // Text is read after the values are cached and the gate released, one short
    // visit per parameter, so a writer queued behind this read is never held
    // for the whole list. It is merged only where the value is unchanged.
    runtime.fill_parameter_text(&mut parameters, PARAMETER_TEXT_BUDGET);

    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginCommandError::lock("engine_plugins"))?;
    let instance =
        engine_plugins
            .get_mut(&instance_id.0)
            .ok_or_else(|| PluginCommandError::NoInstance {
                instance_id: instance_id.0.clone(),
            })?;
    if Arc::ptr_eq(&instance.runtime, &runtime) {
        merge_parameter_text(&mut instance.parameters, &parameters);
    }
    Ok(instance.parameters.clone())
}

/// The plugin's own text for `value` of one parameter of a loaded instance, or
/// `None` when the plugin offers none.
pub async fn format_plugin_parameter_value(
    instance_id: PluginInstanceId,
    param_id: u32,
    value: f64,
    state: &AppState,
) -> Result<Option<String>, String> {
    read_plugin_parameter_text(&instance_id.0, param_id, value, state)
        .map_err(|error| error.to_string())
}

pub(crate) fn read_plugin_parameter_text(
    instance_id: &str,
    param_id: u32,
    value: f64,
    state: &AppState,
) -> Result<Option<String>, PluginCommandError> {
    if !value.is_finite() {
        return Err(PluginCommandError::NonFiniteTextQuery { value });
    }
    if let Some(runtime) = dormant_plugin_runtime(state, instance_id)? {
        return try_parameter_text(&runtime, param_id, value);
    }

    // Resolve the runtime under the map lock and release it before the call:
    // the text call is plugin code run on the control seam, which can wait on
    // the audio thread.
    let runtime = {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        match engine_plugins.get(instance_id) {
            Some(instance) => {
                instance
                    .runtime
                    .ensure_public_control_allowed()
                    .map_err(PluginCommandError::Control)?;
                Arc::clone(&instance.runtime)
            }
            None => {
                return Err(PluginCommandError::NoInstance {
                    instance_id: instance_id.to_string(),
                })
            }
        }
    };

    try_parameter_text(&runtime, param_id, value)
}
