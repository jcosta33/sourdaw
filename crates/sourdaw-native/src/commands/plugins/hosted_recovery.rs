use super::admission::{activation_refusal_reason, read_load_tail};
use super::gates::{hold_plugin_runtime_gate, lock_plugin_lifecycle};
use super::plugin_error::PluginCommandError;
use super::plugin_types::PluginInstance;
use super::registry::VettedRegistryEntry;
use crate::host::dormant_attach_wake::RuntimeClone;
use crate::host::hosted_reload::HostedPluginDocument;
use crate::host::hosted_reload::HostedReloadReceipt;
use crate::host::hosted_reload::HostedReloadRequest;
use crate::host::native_bridge::merge_parameter_text;
use crate::host::native_bridge::with_unchanged_text_carried;
use crate::host::native_bridge::ControlVisit;
use crate::host::native_bridge::PluginControlError;
use crate::host::native_bridge::PluginControlRefusal;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::native_bridge::PARAMETER_TEXT_BUDGET;
use crate::host::plugin_window::PluginWindowHost;
use crate::host::ui_thread::LentRef;
use crate::state::AppState;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_plugin_host::HostedRuntime;
use daw_plugin_host::PluginParameter;
use daw_plugin_host::{AudioPlugin, HostedPluginRuntime};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::RwLockReadGuard;
use std::time::{Duration, Instant};

pub(crate) fn require_current_hosted_document(
    document: &HostedPluginDocument,
    state: &AppState,
) -> Result<(), PluginCommandError> {
    if document.is_current(state) {
        Ok(())
    } else {
        Err(PluginCommandError::HostedDocumentChanged)
    }
}

pub(crate) type CurrentHostedDocument<'state> =
    RwLockReadGuard<'state, Option<HostedPluginDocument>>;

pub(crate) fn guard_loading_document<'state>(
    document: Option<&HostedPluginDocument>,
    state: &'state AppState,
) -> Result<Option<CurrentHostedDocument<'state>>, PluginCommandError> {
    document
        .map(|document| {
            document
                .guard_current(state)
                .ok_or(PluginCommandError::HostedDocumentChanged)
        })
        .transpose()
}

pub(crate) fn wrap_hosted_runtime(
    runtime: HostedRuntime,
    receipt: Option<Arc<Mutex<HostedReloadReceipt>>>,
) -> SharedHostedPlugin {
    let mut wrapper = SharedHostedPlugin::new(runtime);
    wrapper.reload_receipt = receipt;
    wrapper
}

pub(crate) fn prepare_hosted_recovery(
    state: &AppState,
    document: &HostedPluginDocument,
    request: &HostedReloadRequest,
    plugin_id: &PluginId,
    instance_id: &PluginInstanceId,
    vetted: &VettedRegistryEntry,
) -> Result<Option<HostedRecovery>, PluginCommandError> {
    let (Some(project_id), Some(saved_state_sha256)) =
        (request.project_id(), request.saved_state_sha256.as_ref())
    else {
        return Ok(None);
    };
    let plugins = state
        .plugins
        .lock()
        .map_err(PluginCommandError::lock("plugins"))?;
    let engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginCommandError::lock("engine_plugins"))?;
    let (runtime, original, engine_plugin_id) = match (
        plugins.get(&instance_id.0),
        engine_plugins.get(&instance_id.0),
    ) {
        (None, Some(instance)) => (
            &instance.runtime,
            &instance.load_resolution,
            Some(instance.engine_plugin_id),
        ),
        (Some(instance), None) => (&instance.plugin, &instance.load_resolution, None),
        _ => return Ok(None),
    };
    if original.entry.format != vetted.entry.format
        || original.entry.descriptor_id != vetted.entry.descriptor_id
        || original.entry.path != vetted.entry.path
        || original.fingerprint != vetted.fingerprint
    {
        return Ok(None);
    }
    let controller_reads_on_ui_thread = original.entry.format == "vst3";
    let runtime = if engine_plugin_id.is_some() {
        RuntimeClone::engine_owned(runtime)
    } else {
        RuntimeClone::dormant(runtime)
    };
    drop(engine_plugins);
    drop(plugins);
    let Some(receipt) = &runtime.reload_receipt else {
        return Ok(None);
    };
    let original_owner = {
        let receipt = receipt
            .lock()
            .map_err(PluginCommandError::lock("hosted reload receipt"))?;
        if receipt.owner.window_id != document.window_id
            || receipt.owner.document_id == document.document_id
            || receipt.project_id != project_id
            || receipt.device_id != request.device_id
            || receipt.plugin_id != plugin_id.0
            || receipt.accepted_state_sha256.as_ref() != Some(saved_state_sha256)
        {
            return Ok(None);
        }
        receipt.owner.clone()
    };
    Ok(Some(HostedRecovery {
        runtime,
        engine_plugin_id,
        original_owner,
        accepted_state_sha256: saved_state_sha256.clone(),
        controller_reads_on_ui_thread,
    }))
}

pub(crate) struct HostedRecovery {
    pub(crate) runtime: RuntimeClone,
    pub(crate) engine_plugin_id: Option<usize>,
    pub(crate) original_owner: HostedPluginDocument,
    pub(crate) accepted_state_sha256: String,
    controller_reads_on_ui_thread: bool,
}

impl HostedRecovery {
    pub(crate) async fn complete(
        self,
        state: &AppState,
        document: &HostedPluginDocument,
        plugin_id: &PluginId,
        instance_id: &PluginInstanceId,
        windows_host: &dyn PluginWindowHost,
    ) -> Result<PluginInstance, PluginCommandError> {
        let runtime = &self.runtime;
        let engine_plugin_id = self.engine_plugin_id;
        let cached_values_before_read: Vec<_> = if engine_plugin_id.is_some() {
            let engine_plugins = state
                .engine_plugins
                .lock()
                .map_err(PluginCommandError::lock("engine_plugins"))?;
            engine_plugins
                .get(&instance_id.0)
                .filter(|resident| Arc::ptr_eq(&resident.runtime, runtime))
                .map(|resident| {
                    resident
                        .parameters
                        .iter()
                        .map(|parameter| (parameter.id, parameter.value.to_bits()))
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let (mut instance, read_live_parameters) = if self.controller_reads_on_ui_thread {
            let state_ref = LentRef::new(state);
            let read_document = document.clone();
            let read_instance_id = instance_id.clone();
            let read_plugin_id = plugin_id.clone();
            let read_runtime = Arc::clone(runtime);
            let visit = runtime
                .control_visit()
                .map_err(PluginCommandError::Control)?;
            read_on_ui_thread(
                &visit,
                windows_host,
                Duration::from_secs(2),
                move |plugin| {
                    // SAFETY: the synchronous UI hop runs or withdraws before complete releases state.
                    unsafe {
                        state_ref
                            .with(|state| require_current_hosted_document(&read_document, state))
                    }?;
                    inspect_retained_runtime(
                        plugin,
                        &read_runtime,
                        engine_plugin_id,
                        &read_plugin_id,
                        &read_instance_id,
                    )
                },
            )?
        } else {
            runtime
                .with_control(Duration::from_secs(2), |plugin| {
                    require_current_hosted_document(document, state)?;
                    inspect_retained_runtime(
                        plugin,
                        runtime,
                        engine_plugin_id,
                        plugin_id,
                        instance_id,
                    )
                })
                .map_err(|error| match error {
                    PluginControlError::Operation(reason) => reason,
                    PluginControlError::Refused(refusal) => PluginCommandError::Control(refusal),
                })?
        };
        if self.controller_reads_on_ui_thread {
            let deadline = Instant::now() + PARAMETER_TEXT_BUDGET;
            for parameter in &mut instance.parameters {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                let visit = match runtime.try_control_visit() {
                    Ok(visit) => visit,
                    Err(PluginControlRefusal::GateBusy { .. }) => break,
                    Err(refusal) => return Err(PluginCommandError::Control(refusal)),
                };
                let state_ref = LentRef::new(state);
                let read_document = document.clone();
                let id = parameter.id;
                let value = parameter.value;
                let text = read_on_ui_thread(&visit, windows_host, remaining, move |plugin| {
                    // SAFETY: this hop runs or withdraws before complete releases its state borrow.
                    unsafe {
                        state_ref
                            .with(|state| require_current_hosted_document(&read_document, state))
                    }?;
                    Ok(plugin.parameter_value_text(id, value))
                });
                match text {
                    Ok(text) => parameter.display_text = text,
                    Err(PluginCommandError::UiThread(_) | PluginCommandError::Control(_)) => break,
                    Err(reason) => return Err(reason),
                }
            }
        } else {
            runtime.fill_parameter_text(&mut instance.parameters, PARAMETER_TEXT_BUDGET);
        }
        self.claim(
            state,
            document,
            instance_id,
            &mut instance.parameters,
            read_live_parameters.then_some(cached_values_before_read.as_slice()),
        )
        .await?;
        Ok(instance)
    }

    pub(crate) async fn claim(
        self,
        state: &AppState,
        document: &HostedPluginDocument,
        instance_id: &PluginInstanceId,
        parameters: &mut Vec<PluginParameter>,
        cached_values_before_read: Option<&[(u32, u64)]>,
    ) -> Result<(), PluginCommandError> {
        let Self {
            runtime,
            engine_plugin_id,
            original_owner,
            accepted_state_sha256,
            controller_reads_on_ui_thread: _,
        } = self;
        let _runtime_guard = hold_plugin_runtime_gate().await;
        let _lifecycle_guard = lock_plugin_lifecycle(&instance_id.0).await;
        let _current_document = document
            .guard_current(state)
            .ok_or(PluginCommandError::HostedDocumentChanged)?;
        let plugins = state
            .plugins
            .lock()
            .map_err(PluginCommandError::lock("plugins"))?;
        let mut engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        let engine_resident = match (
            plugins.get(&instance_id.0),
            engine_plugins.get_mut(&instance_id.0),
        ) {
            (Some(resident), None)
                if engine_plugin_id.is_none() && Arc::ptr_eq(&resident.plugin, &runtime) =>
            {
                None
            }
            (None, Some(resident))
                if Some(resident.engine_plugin_id) == engine_plugin_id
                    && Arc::ptr_eq(&resident.runtime, &runtime) =>
            {
                Some(resident)
            }
            _ => {
                return Err(PluginCommandError::NoInstance {
                    instance_id: instance_id.0.clone(),
                });
            }
        };
        let Some(receipt) = runtime.reload_receipt.as_ref() else {
            return Err(PluginCommandError::NoInstance {
                instance_id: instance_id.0.clone(),
            });
        };
        let mut receipt = receipt
            .lock()
            .map_err(PluginCommandError::lock("hosted reload receipt"))?;
        // The owner can have transferred to another request while this one
        // read metadata. Only the admitted predecessor may transfer it.
        if receipt.owner != original_owner
            || receipt.accepted_state_sha256.as_ref() != Some(&accepted_state_sha256)
        {
            return Err(PluginCommandError::InstanceAlreadyExists {
                instance_id: instance_id.0.clone(),
            });
        }
        if let Some(resident) = engine_resident {
            // A host write can arrive and drain during the bounded text pass.
            // Keep the resident values if the poll lost authority.
            let cache_still_matches = cached_values_before_read.is_some_and(|before| {
                resident
                    .parameters
                    .iter()
                    .map(|parameter| (parameter.id, parameter.value.to_bits()))
                    .eq(before.iter().copied())
            });
            if cache_still_matches && !runtime.has_pending_parameter_writes() {
                resident.parameters = with_unchanged_text_carried(&resident.parameters, parameters);
            }
            merge_parameter_text(&mut resident.parameters, parameters);
            parameters.clone_from(&resident.parameters);
        }
        receipt.owner = document.clone();
        Ok(())
    }
}

fn read_on_ui_thread<Produced: Send + 'static>(
    visit: &ControlVisit<'_, HostedRuntime>,
    windows_host: &dyn PluginWindowHost,
    timeout: Duration,
    read: impl FnOnce(&mut HostedRuntime) -> Result<Produced, PluginCommandError> + Send + 'static,
) -> Result<Produced, PluginCommandError> {
    visit
        .on_ui_thread_within(windows_host, timeout, timeout, read)
        .map_err(|error| match error {
            PluginControlError::Operation(reason) => PluginCommandError::UiThread(reason),
            PluginControlError::Refused(refusal) => PluginCommandError::Control(refusal),
        })?
}

fn inspect_retained_runtime(
    plugin: &mut HostedRuntime,
    runtime: &SharedHostedPlugin,
    engine_plugin_id: Option<usize>,
    plugin_id: &PluginId,
    instance_id: &PluginInstanceId,
) -> Result<(PluginInstance, bool), PluginCommandError> {
    if !plugin.is_activated() {
        return Err(activation_refusal_reason(runtime.name()));
    }
    let processing = plugin.processing_gate();
    if plugin.has_passed_a_block_unprocessed()
        && processing.wants_processing()
        && !processing.is_processing()
    {
        return Err(PluginCommandError::Recorded(format!(
            "Plugin '{}' is out of service: it refused to start processing",
            runtime.name()
        )));
    }
    let (tail_samples, tail_sequence) = read_load_tail(plugin);
    let read_live_parameters =
        engine_plugin_id.is_none() || !runtime.has_pending_parameter_writes();
    let instance = PluginInstance {
        instance_id: instance_id.clone(),
        plugin_id: plugin_id.clone(),
        name: runtime.name().to_string(),
        parameters: if read_live_parameters {
            plugin.get_parameters()
        } else {
            Vec::new()
        },
        is_active: true,
        latency_samples: plugin.latency_samples(),
        latency_ms: plugin.latency_ms(),
        tail_samples,
        tail_sequence,
        engine_plugin_id,
        parameter_event_generation: runtime.parameter_event_generation(),
    };
    Ok((instance, read_live_parameters))
}
