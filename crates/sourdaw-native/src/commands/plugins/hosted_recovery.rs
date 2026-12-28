use super::admission::{activation_refusal_reason, read_load_tail};
use super::gates::{hold_plugin_runtime_gate, lock_plugin_lifecycle};
use super::plugin_error::PluginCommandError;
use super::plugin_types::PluginInstance;
use super::registry::VettedRegistryEntry;
use crate::host::dormant_attach_wake::RuntimeClone;
use crate::host::hosted_reload::hosted_document_cut;
use crate::host::hosted_reload::HostedPluginDocument;
use crate::host::hosted_reload::HostedReloadReceipt;
use crate::host::hosted_reload::HostedReloadRequest;
use crate::host::hosted_reload::HostedVst3Stream;
use crate::host::hosted_reload::Vst3Baseline;
use crate::host::native_bridge::merge_parameter_text;
use crate::host::native_bridge::with_unchanged_text_carried;
use crate::host::native_bridge::ControlVisit;
use crate::host::native_bridge::PluginControlError;
use crate::host::native_bridge::PluginControlRefusal;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::native_bridge::PARAMETER_TEXT_BUDGET;
use crate::host::plugin_host_requests::{
    is_registered_ui_thread, registered_ui_thread, ui_registration_revision,
};
use crate::host::plugin_window::PluginWindowHost;
use crate::host::ui_thread::LentRef;
use crate::host::ui_thread::UiThread;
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
    let mut runtime = runtime;
    let scoped = receipt.as_ref().and_then(|receipt| {
        receipt.lock().ok().and_then(|receipt| {
            receipt.vst3_stream.as_ref().map(|stream| {
                let fence = Arc::clone(&stream.write_fence);
                let endpoint = Arc::new(daw_plugin_host::vst3_wrapper::Vst3ReplayEndpoint::new(
                    Arc::clone(&fence),
                    Arc::clone(&stream.queue),
                    Arc::clone(&stream.document_revision),
                    crate::host::plugin_host_requests::ui_registration_witness(),
                ));
                (fence, endpoint)
            })
        })
    });
    let (fence, endpoint) = match scoped {
        Some((fence, endpoint)) => {
            let installed = runtime.install_vst3_replay_endpoint(Some(Arc::clone(&endpoint)));
            (Some(fence), installed.then_some(endpoint))
        }
        None => {
            runtime.install_vst3_replay_endpoint(None);
            (None, None)
        }
    };
    let mut wrapper = SharedHostedPlugin::new(runtime);
    wrapper.vst3_replay_endpoint = endpoint;
    wrapper.vst3_write_fence = fence;
    let transfer_fence = wrapper.vst3_write_fence.clone();
    let _transfer = transfer_fence
        .as_ref()
        .and_then(|fence| fence.transfer.enter());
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
        let Some(adoption) = receipt.adoption.as_ref() else {
            return Ok(None);
        };
        if receipt.owner.window_id != document.window_id
            || receipt.owner.document_id == document.document_id
            || adoption.project_id != project_id
            || adoption.device_id != request.device_id
            || adoption.plugin_id != plugin_id.0
            || adoption.accepted_state_sha256.as_ref() != Some(saved_state_sha256)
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
        let registered_ui = if self.controller_reads_on_ui_thread {
            registered_ui_thread()
                .filter(|ui| std::ptr::addr_eq(windows_host as &dyn UiThread, Arc::as_ptr(ui)))
        } else {
            None
        };
        let original_stream = if self.controller_reads_on_ui_thread {
            runtime.reload_receipt.as_ref().and_then(|receipt| {
                receipt.lock().ok().and_then(|receipt| {
                    (receipt.owner == self.original_owner)
                        .then(|| receipt.vst3_stream.clone())
                        .flatten()
                })
            })
        } else {
            None
        };
        let document_revision = Arc::clone(&state.hosted_document_revision);
        let document_cut = hosted_document_cut(&document_revision);
        let (mut instance, read_live_parameters, baseline) = if self.controller_reads_on_ui_thread {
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
                    let cuts = original_stream.as_ref().and_then(|stream| {
                        let prior = stream.starting_baseline()?;
                        let document_cut = document_cut?;
                        let lifecycle_cut = stream.write_fence.lifecycle.quiescent_cut()?;
                        if prior.lifecycle_cut != lifecycle_cut {
                            return None;
                        }
                        let ui_revision = ui_registration_revision()?;
                        let source = stream.queue.vst3_quiescent_cut()?;
                        let roster = stream.queue.vst3_roster_revision()?;
                        let report_witness = plugin.vst3_controller_report_witness()?;
                        let report_cut = report_witness.cut()?;
                        if !prior.report_witness.same_queue(&report_witness) {
                            return None;
                        }
                        let write = stream.write_fence.quiescent_cut()?;
                        let same_fence = read_runtime
                            .vst3_write_fence
                            .as_ref()
                            .is_some_and(|fence| Arc::ptr_eq(fence, &stream.write_fence));
                        let ui = registered_ui.as_ref()?;
                        (same_fence
                            && is_registered_ui_thread(ui) == Ok(true)
                            && ui_registration_revision() == Some(ui_revision)
                            && hosted_document_cut(&document_revision) == Some(document_cut)
                            && stream.write_fence.lifecycle.quiescent_cut() == Some(lifecycle_cut)
                            && !read_runtime.has_pending_parameter_writes()
                            && !plugin.has_pending_vst3_controller_updates()
                            && !plugin.has_pending_vst3_controller_refresh())
                        .then_some((
                            prior,
                            source,
                            write,
                            roster,
                            report_witness,
                            report_cut,
                            ui_revision,
                            document_cut,
                            lifecycle_cut,
                        ))
                    });
                    let (instance, read_live) = inspect_retained_runtime(
                        plugin,
                        &read_runtime,
                        engine_plugin_id,
                        &read_plugin_id,
                        &read_instance_id,
                    )?;
                    let baseline = match (cuts, original_stream.as_ref(), registered_ui.as_ref()) {
                        (
                            Some((
                                prior,
                                source_cut,
                                write_cut,
                                roster_revision,
                                report_witness,
                                report_cut,
                                ui_revision,
                                document_cut,
                                lifecycle_cut,
                            )),
                            Some(stream),
                            Some(ui),
                        ) if read_live
                            && is_registered_ui_thread(ui) == Ok(true)
                            && ui_registration_revision() == Some(ui_revision)
                            && hosted_document_cut(&document_revision) == Some(document_cut)
                            && stream.write_fence.lifecycle.quiescent_cut()
                                == Some(lifecycle_cut)
                            && !read_runtime.has_pending_parameter_writes()
                            && !plugin.has_pending_vst3_controller_updates()
                            && !plugin.has_pending_vst3_controller_refresh()
                            && report_witness.cut() == Some(report_cut)
                            && stream.queue.vst3_roster_revision() == Some(roster_revision)
                            && stream.queue.vst3_quiescent_cut() == Some(source_cut)
                            && stream.write_fence.quiescent_cut() == Some(write_cut)
                            && instance
                                .parameters
                                .iter()
                                .all(|parameter| parameter.value.is_finite()) =>
                        {
                            Some((
                                stream.id.clone(),
                                prior,
                                Vst3Baseline {
                                    parameters: instance.parameters.clone(),
                                    source_cut,
                                    write_cut,
                                    lifecycle_cut,
                                    document_revision: Arc::clone(&document_revision),
                                    document_cut,
                                    roster_revision,
                                    report_cut,
                                    report_witness,
                                    ui_registration: Arc::downgrade(ui),
                                    ui_revision,
                                },
                            ))
                        }
                        _ => None,
                    };
                    Ok((instance, read_live, baseline))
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
                })
                .map(|(instance, read_live)| (instance, read_live, None))?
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
        instance.vst3_stream_id = self
            .claim(
                state,
                document,
                instance_id,
                &mut instance.parameters,
                read_live_parameters.then_some(cached_values_before_read.as_slice()),
                baseline,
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
        baseline: Option<(String, Arc<Vst3Baseline>, Vst3Baseline)>,
    ) -> Result<Option<String>, PluginCommandError> {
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
            || receipt
                .adoption
                .as_ref()
                .and_then(|identity| identity.accepted_state_sha256.as_ref())
                != Some(&accepted_state_sha256)
        {
            return Err(PluginCommandError::InstanceAlreadyExists {
                instance_id: instance_id.0.clone(),
            });
        }
        let successor_stream = if receipt.is_vst3 {
            Some(
                receipt
                    .vst3_stream
                    .as_ref()
                    .and_then(HostedVst3Stream::successor)
                    .ok_or_else(|| {
                        PluginCommandError::Recorded(
                            "VST3 parameter stream owner could not be transferred".into(),
                        )
                    })?,
            )
        } else {
            None
        };
        let mut live_read_accepted = engine_plugin_id.is_none();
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
                live_read_accepted = true;
                resident.parameters = with_unchanged_text_carried(&resident.parameters, parameters);
            }
            merge_parameter_text(&mut resident.parameters, parameters);
            parameters.clone_from(&resident.parameters);
        }
        let baseline = baseline.filter(|(stream_id, prior, baseline)| {
            let Some(stream) = &receipt.vst3_stream else {
                return false;
            };
            live_read_accepted
                && stream.id == *stream_id
                && stream
                    .starting_baseline()
                    .is_some_and(|current| Arc::ptr_eq(&current, prior))
                && runtime
                    .vst3_write_fence
                    .as_ref()
                    .is_some_and(|fence| Arc::ptr_eq(fence, &stream.write_fence))
                && !runtime.has_pending_parameter_writes()
                && stream.queue.vst3_quiescent_cut() == Some(baseline.source_cut)
                && stream.write_fence.quiescent_cut() == Some(baseline.write_cut)
        });
        let transfer_fence = receipt
            .vst3_stream
            .as_ref()
            .map(|stream| Arc::clone(&stream.write_fence));
        let _transfer = transfer_fence
            .as_ref()
            .and_then(|fence| fence.transfer.enter());
        receipt.vst3_stream = successor_stream;
        receipt.owner = document.clone();
        if let (Some(stream), Some((_, _, baseline))) = (&mut receipt.vst3_stream, baseline) {
            stream.install_baseline(baseline);
        }
        Ok(receipt.vst3_stream.as_ref().map(|stream| stream.id.clone()))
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
        vst3_stream_id: None,
    };
    Ok((instance, read_live_parameters))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::hosted_reload::HostedReloadIdentity;
    use crate::state::EnginePluginInstanceData;
    use daw_engine::timeline::DeviceKind;
    use daw_plugin_host::vst3_host::Vst3HostState;
    use daw_plugin_host::ClapWrapper;
    use uuid::Uuid;

    fn parameter(value: f64) -> PluginParameter {
        PluginParameter {
            id: 4,
            name: "Parameter".into(),
            value,
            default_value: 0.0,
            min_value: 0.0,
            max_value: 1.0,
            unit: None,
            is_automatable: true,
            display_text: None,
            step_count: 0,
            is_list: false,
            is_read_only: false,
        }
    }

    #[test]
    fn unscoped_rewrap_discards_old_vst3_endpoint_and_keeps_ordinary_processing() {
        use crate::host::native_bridge::HostedPluginSlot;
        use crate::host::plugin_host_requests::{
            registered_ui_thread_guard, ui_registration_revision,
        };
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;
        use crate::host::ui_thread::{UiThread, UiThreadTask};
        use daw_engine::plugin_slot::NativePlugin;
        use daw_plugin_host::vst3_wrapper::{
            native_vst3_command_fixture, Vst3ReplayCuts, Vst3ReplayRequest,
        };
        use daw_plugin_host::AudioPlugin;
        use std::sync::mpsc;

        let ui = Arc::new(DedicatedUiWindowHost::start());
        let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
        let (send, receive) = mpsc::channel();
        ui.run_on_ui_thread(&UiThreadTask::new(move || {
            let (wrapper, fixture) = native_vst3_command_fixture(0.2);
            let parameter = wrapper.get_parameters()[0].id;
            send.send((wrapper, fixture, parameter)).unwrap();
        }))
        .unwrap();
        let (wrapper, fixture, parameter) = receive.recv().unwrap();
        let state = AppState::default();
        let document = HostedPluginDocument {
            window_id: "window".into(),
            document_id: "document".into(),
        };
        state
            .set_hosted_plugin_document(Some(document.clone()))
            .unwrap();
        let queue = wrapper.parameter_event_queue();
        let stream = HostedVst3Stream::new(
            Arc::clone(&queue),
            Arc::clone(&state.hosted_document_revision),
        )
        .unwrap();
        let fence = Arc::clone(&stream.write_fence);
        let receipt = Arc::new(Mutex::new(HostedReloadReceipt {
            owner: document,
            adoption: None,
            is_vst3: true,
            vst3_stream: Some(stream),
        }));
        let scoped = wrap_hosted_runtime(wrapper.into(), Some(receipt));
        let old_endpoint = Arc::clone(scoped.vst3_replay_endpoint.as_ref().unwrap());
        let ticket = old_endpoint
            .submit(Vst3ReplayRequest {
                parameter,
                value: 0.8,
                cuts: Vst3ReplayCuts {
                    source: queue.vst3_quiescent_cut().unwrap(),
                    write: fence.quiescent_cut().unwrap(),
                    lifecycle: fence.lifecycle.quiescent_cut().unwrap(),
                    transfer: fence.transfer.quiescent_cut().unwrap(),
                    document: hosted_document_cut(&state.hosted_document_revision).unwrap(),
                    ui: ui_registration_revision().unwrap(),
                    roster: queue.vst3_roster_revision().unwrap(),
                    report_issued: 0,
                    report_dropped: 0,
                },
            })
            .unwrap();
        let unscoped = wrap_hosted_runtime(scoped.into_inner(), None);
        assert!(unscoped.vst3_replay_endpoint.is_none());
        let mut slot = HostedPluginSlot::new(Arc::new(unscoped));
        assert!(slot.apply_parameter_on_audio_thread(parameter, 0.4, 0));
        let mut left = [1.0_f32; 16];
        let mut right = [1.0_f32; 16];
        slot.process_audio(&mut left, &mut right, 16);
        assert!(left.iter().all(|sample| (*sample - 0.4).abs() < 1e-6));
        assert_eq!(old_endpoint.outcome(ticket), None);
        assert!(old_endpoint.cancel(ticket));
        assert!(old_endpoint.release(ticket));
        ui.run_on_ui_thread(&UiThreadTask::new_release(move || {
            drop(slot);
            drop(fixture);
        }))
        .unwrap();
    }

    #[test]
    fn terminal_stream_refuses_claim_before_owner_or_cache_changes() {
        let state = AppState::default();
        let host = Vst3HostState::default();
        let queue = host.parameter_event_queue();
        let old = HostedPluginDocument {
            window_id: "window".into(),
            document_id: "old".into(),
        };
        let current = HostedPluginDocument {
            window_id: "window".into(),
            document_id: "current".into(),
        };
        let next = HostedPluginDocument {
            window_id: "window".into(),
            document_id: "next".into(),
        };
        let receipt = Arc::new(Mutex::new(HostedReloadReceipt {
            owner: old.clone(),
            adoption: Some(HostedReloadIdentity {
                project_id: Uuid::parse_str("aaaa4050-9999-4368-851f-c754297c6180").unwrap(),
                device_id: "device".into(),
                plugin_id: "plugin".into(),
                accepted_state_sha256: Some("accepted".into()),
            }),
            is_vst3: true,
            vst3_stream: HostedVst3Stream::new(
                Arc::clone(&queue),
                Arc::clone(&state.hosted_document_revision),
            ),
        }));
        let wrapper = ClapWrapper::new_engine_owned_command_fixture("inert", Vec::new(), false);
        let mut runtime = SharedHostedPlugin::new(wrapper.into());
        runtime.reload_receipt = Some(Arc::clone(&receipt));
        let runtime = Arc::new(runtime);
        let vetted = VettedRegistryEntry::fixture();
        state.engine_plugins.lock().unwrap().insert(
            "instance".into(),
            EnginePluginInstanceData {
                engine_plugin_id: 11,
                runtime: Arc::clone(&runtime),
                name: "inert".into(),
                parameters: vec![parameter(0.35)],
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: Some(Arc::clone(&queue)),
                load_resolution: vetted.clone(),
            },
        );
        let identity = receipt.lock().unwrap().adoption.take();
        let request = HostedReloadRequest {
            project_id: "aaaa4050-9999-4368-851f-c754297c6180".into(),
            device_id: "device".into(),
            saved_state_sha256: Some("accepted".into()),
        };
        assert!(prepare_hosted_recovery(
            &state,
            &current,
            &request,
            &PluginId("plugin".into()),
            &PluginInstanceId("instance".into()),
            &vetted,
        )
        .unwrap()
        .is_none());
        receipt.lock().unwrap().adoption = identity;
        state
            .set_hosted_plugin_document(Some(current.clone()))
            .unwrap();
        let mut values = vec![parameter(0.75)];
        let positive = HostedRecovery {
            runtime: RuntimeClone::engine_owned(&runtime),
            engine_plugin_id: Some(11),
            original_owner: old,
            accepted_state_sha256: "accepted".into(),
            controller_reads_on_ui_thread: false,
        };
        let id = PluginInstanceId("instance".into());
        let stream_id = crate::block_on_test(positive.claim(
            &state,
            &current,
            &id,
            &mut values,
            Some(&[(4, 0.35_f64.to_bits())]),
            None,
        ))
        .unwrap()
        .unwrap();
        assert_eq!(receipt.lock().unwrap().owner, current);
        assert_eq!(
            state.engine_plugins.lock().unwrap()["instance"].parameters[0].value,
            0.75
        );
        queue.exhaust_vst3_clock_for_fixture();
        state
            .set_hosted_plugin_document(Some(next.clone()))
            .unwrap();
        let mut attempted = vec![parameter(0.99)];
        let refused = HostedRecovery {
            runtime: RuntimeClone::engine_owned(&runtime),
            engine_plugin_id: Some(11),
            original_owner: current.clone(),
            accepted_state_sha256: "accepted".into(),
            controller_reads_on_ui_thread: false,
        };
        assert!(crate::block_on_test(refused.claim(
            &state,
            &next,
            &id,
            &mut attempted,
            Some(&[(4, 0.75_f64.to_bits())]),
            None,
        ))
        .is_err());
        let receipt = receipt.lock().unwrap();
        assert_eq!(receipt.owner, current);
        assert_eq!(receipt.vst3_stream.as_ref().unwrap().id, stream_id);
        drop(receipt);
        assert_eq!(
            state.engine_plugins.lock().unwrap()["instance"].parameters[0].value,
            0.75
        );
        assert_eq!(attempted[0].value, 0.99);
    }
}
