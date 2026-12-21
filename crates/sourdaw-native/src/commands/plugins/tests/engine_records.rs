use super::super::*;
use super::support::params::*;
use crate::host::native_bridge::ParameterWriteError;
use crate::host::native_bridge::PluginControlRefusal;
use daw_engine::CommandError;

#[test]
fn update_parameter_cache_after_enqueue_updates_only_after_success() {
    let mut parameters = vec![plugin_parameter(7, 0.25)];

    let result = update_parameter_cache_after_enqueue(&mut parameters, 7, 0.75, Ok(()));

    assert!(result.is_ok());
    assert_eq!(parameters[0].value, 0.75);
}

#[test]
fn update_parameter_cache_after_enqueue_drops_the_text_of_the_replaced_value() {
    let mut parameters = vec![plugin_parameter(7, 1.0)];
    parameters[0].display_text = Some("1.00 dB".to_string());

    let result = update_parameter_cache_after_enqueue(&mut parameters, 7, 0.5, Ok(()));

    assert!(result.is_ok());
    assert_eq!(parameters[0].value, 0.5);
    assert_eq!(parameters[0].display_text, None);
}

#[test]
fn update_parameter_cache_after_enqueue_preserves_cache_when_queue_is_full() {
    let mut parameters = vec![plugin_parameter(7, 0.25)];

    let result = update_parameter_cache_after_enqueue(
        &mut parameters,
        7,
        0.75,
        Err(PluginCommandError::ParameterWrite(
            ParameterWriteError::QueueFull {
                plugin: "test".to_string(),
            },
        )),
    );

    assert_eq!(
        result.map_err(|error| error.to_string()),
        Err("Pending parameter queue full for plugin 'test'".to_string())
    );
    assert_eq!(parameters[0].value, 0.25);
}

#[test]
fn update_parameter_cache_after_enqueue_preserves_cache_when_runtime_is_unavailable() {
    let mut parameters = vec![plugin_parameter(7, 0.25)];

    let result = update_parameter_cache_after_enqueue(
        &mut parameters,
        7,
        0.75,
        Err(PluginCommandError::ParameterWrite(
            ParameterWriteError::Refused(PluginControlRefusal::Retired {
                plugin: "test".to_string(),
            }),
        )),
    );

    assert_eq!(
        result.map_err(|error| error.to_string()),
        Err("Engine-owned plugin instance 'test' has been retired".to_string())
    );
    assert_eq!(parameters[0].value, 0.25);
}

#[test]
fn remove_engine_plugin_record_after_scheduler_removal_preserves_record_on_queue_failure() {
    let mut engine_plugins =
        std::collections::HashMap::from([("engine-owned-1".to_string(), 42_u32)]);

    let result = remove_engine_plugin_record_after_scheduler_removal(
        &mut engine_plugins,
        "engine-owned-1",
        Err(PluginCommandError::Engine(CommandError::QueueFull)),
    );

    assert_eq!(
        result.map_err(|error| error.to_string()),
        Err("Audio command queue full".to_string())
    );
    assert_eq!(engine_plugins.get("engine-owned-1"), Some(&42_u32));
}

#[test]
fn remove_engine_plugin_record_after_scheduler_removal_removes_record_after_acceptance() {
    let mut engine_plugins =
        std::collections::HashMap::from([("engine-owned-1".to_string(), 42_u32)]);

    let result = remove_engine_plugin_record_after_scheduler_removal(
        &mut engine_plugins,
        "engine-owned-1",
        Ok(()),
    );

    assert_eq!(result.map_err(|error| error.to_string()), Ok(Some(42_u32)));
    assert!(!engine_plugins.contains_key("engine-owned-1"));
}
