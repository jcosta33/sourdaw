use super::{EnginePlugins, HostRequestError, CONTROL_TIMEOUT};
use crate::events::{EventSink, EventSinkExt};
use crate::host::native_bridge::{
    merge_parameter_text, PluginControlRefusal, SharedHostedPlugin, PARAMETER_TEXT_BUDGET,
};
use crate::host::plugin_editor_asks::EDITOR_DRAIN_HOP_DEADLINE;
use crate::host::runtime_for_instance;
use crate::host::ui_thread::UiThread;
use daw_plugin_host::{AudioPlugin, PluginFormat};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Wire event name. The TS listener mirrors this string verbatim — never rename.
pub const PLUGIN_PARAMETERS_RESCANNED_EVENT: &str = "plugin-parameters-rescanned";

/// Payload of `plugin-parameters-rescanned`. snake_case on the wire, matching
/// the other plugin DTOs.
///
/// It names the instance and nothing else, for the same reason the re-read
/// happens through the existing command: the parameter list has exactly one wire
/// shape, and a second copy carried on this event could disagree with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginParametersRescanned {
    pub instance_id: String,
}

/// Re-enumerate the plugin's parameters and tell the frontend its metadata moved.
///
/// The plugin calls `clap_host_params.rescan()` after it renames, rescales or
/// re-declares a control — a preset load is the usual cause — and the host's
/// cached list is what the automation menu and lane range resolution read. The
/// re-enumeration happens here, on the control path, because reading a
/// parameter contract is `[main-thread]` in CLAP and this is the only thread
/// that may.
///
/// The event names the instance and nothing else: the frontend re-reads the
/// list through the command it already has, so one parameter DTO stays on the
/// wire rather than two that can disagree.
pub(super) fn rescan_parameters(
    runtime: &Arc<SharedHostedPlugin>,
    instance_id: &str,
    engine_plugins: &EnginePlugins,
    events: &dyn EventSink,
    ui: &dyn UiThread,
) -> Result<(), HostRequestError> {
    let visit = runtime.control_visit()?;
    let owner = Arc::clone(runtime);
    let rescanned = visit
        .on_ui_thread_within(
            ui,
            EDITOR_DRAIN_HOP_DEADLINE,
            CONTROL_TIMEOUT,
            move |plugin| {
                if !plugin.take_parameters_rescan() {
                    return None;
                }
                let pending_ids = if plugin.format() == PluginFormat::Clap {
                    owner.pending_parameter_ids()
                } else {
                    HashSet::new()
                };
                Some((plugin.get_parameters(), pending_ids))
            },
        )
        .map_err(HostRequestError::from)?;

    if let Some((mut parameters, pending_ids)) = rescanned {
        // Audio may drain after enumeration; a newer host write must wait
        // until this snapshot's values have reached the cache.
        cache_parameters(
            engine_plugins,
            instance_id,
            runtime,
            &mut parameters,
            &pending_ids,
        );
        drop(visit);

        runtime.fill_parameter_text_on_ui_thread(&mut parameters, PARAMETER_TEXT_BUDGET, ui);
        cache_parameter_text(engine_plugins, instance_id, runtime, &parameters);
        let current = runtime_for_instance(engine_plugins, instance_id, "parameter rescan");
        if current
            .as_deref()
            .is_some_and(|current| std::ptr::eq(current, runtime.as_ref()))
        {
            events.emit(
                PLUGIN_PARAMETERS_RESCANNED_EVENT,
                PluginParametersRescanned {
                    instance_id: instance_id.to_string(),
                },
            );
        }
    }

    Ok(())
}

/// Decide what one rescan wake should publish and cache.
///
/// Split out from the follow-up so the rule is testable without a live plugin
/// or an event sink. Only a re-enumeration that actually happened publishes: a
/// wake whose flag another visit already consumed has nothing to report, and a
/// follow-up that never reached the plugin must not replace the cached contract
/// with one it could not read — the automation menu would then offer names and
/// ranges out of nowhere.
pub fn rescanned_parameters(
    instance_id: &str,
    rescanned: Result<Option<Vec<daw_plugin_host::PluginParameter>>, PluginControlRefusal>,
) -> Option<Vec<daw_plugin_host::PluginParameter>> {
    match rescanned {
        Ok(parameters) => parameters,
        Err(error) => {
            eprintln!(
                "[Plugin] parameter rescan failed for instance {}: {}",
                instance_id, error
            );
            None
        }
    }
}

/// Refresh the contract, retaining accepted writable values while CLAP still
/// owes their delivery to the processor.
///
/// A miss is ordinary — the instance unloaded between the re-enumeration and
/// this write — and a poisoned lock is reported once rather than panicking a
/// watcher every other instance still depends on.
fn cache_parameters(
    engine_plugins: &EnginePlugins,
    instance_id: &str,
    runtime: &SharedHostedPlugin,
    parameters: &mut [daw_plugin_host::PluginParameter],
    pending_ids: &HashSet<u32>,
) {
    let Ok(mut guard) = engine_plugins.lock() else {
        eprintln!(
            "[Plugin] parameter rescan failed to lock engine_plugins for instance {instance_id}"
        );
        return;
    };
    let Some(instance) = guard.get_mut(instance_id) else {
        return;
    };
    if !std::ptr::eq(&*instance.runtime, runtime) {
        return;
    }

    if !pending_ids.is_empty() {
        let writable_values: HashMap<_, _> = instance
            .parameters
            .iter()
            .filter(|parameter| !parameter.is_read_only && pending_ids.contains(&parameter.id))
            .map(|parameter| (parameter.id, parameter.value))
            .collect();

        for parameter in parameters.iter_mut() {
            if parameter.is_read_only {
                continue;
            }
            if let Some(value) = writable_values.get(&parameter.id) {
                parameter.value = *value;
                parameter.display_text = None;
            }
        }
    }

    instance.parameters = parameters.to_vec();
}

/// Merge the text a pass read into the cached list, where the cached value is
/// still the one the text was read for.
///
/// An unload+reload during the text pass leaves a different runtime under the
/// same id; text read from the runtime that is gone is not that record's text.
fn cache_parameter_text(
    engine_plugins: &EnginePlugins,
    instance_id: &str,
    runtime: &SharedHostedPlugin,
    texted: &[daw_plugin_host::PluginParameter],
) {
    let Ok(mut guard) = engine_plugins.lock() else {
        eprintln!(
            "[Plugin] parameter text failed to lock engine_plugins for instance {instance_id}"
        );
        return;
    };
    if let Some(instance) = guard.get_mut(instance_id) {
        if std::ptr::eq(&*instance.runtime, runtime) {
            merge_parameter_text(&mut instance.parameters, texted);
        }
    }
}
