use super::plugin_error::PluginCommandError;
use super::tails::engine_plugin_id_for_instance;
use crate::state::AppState;

/// Bypass or un-bypass a natively hosted plugin on the audio thread.
///
/// Keyed by `instance_id`: the engine plugin id is reserved inside the audio
/// engine and the frontend has no reliable way to learn it.
///
/// Bypass is not unloading. The instance, its parameters and its editor stay
/// exactly as they were — the professional convention — and only its processing
/// stops, so re-enabling it is instant rather than a reload.
pub async fn set_plugin_bypass(
    instance_id: String,
    bypassed: bool,
    state: &AppState,
) -> Result<(), String> {
    bypass_engine_plugin(&instance_id, bypassed, state).map_err(|error| error.to_string())
}

pub(crate) fn bypass_engine_plugin(
    instance_id: &str,
    bypassed: bool,
    state: &AppState,
) -> Result<(), PluginCommandError> {
    let engine_plugin_id = engine_plugin_id_for_instance(instance_id, state)?;

    let mut engine_guard = state
        .engine
        .lock()
        .map_err(PluginCommandError::lock("engine"))?;
    let engine = engine_guard
        .as_mut()
        .ok_or(PluginCommandError::EngineNotRunning)?;

    engine
        .set_bypass(engine_plugin_id, bypassed)
        .map_err(PluginCommandError::Engine)
}
