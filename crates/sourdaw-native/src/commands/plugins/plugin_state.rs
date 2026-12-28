use super::gates::{hold_plugin_runtime_gate, lock_plugin_lifecycle};
use super::hosted_recovery::require_current_hosted_document;
use super::plugin_error::PluginCommandError;
use super::unload::dormant_plugin_runtime;
use crate::host::dormant_attach_wake::RuntimeClone;
use crate::host::hosted_reload::state_digest;
use crate::host::hosted_reload::{hosted_document_cut, HostedPluginDocument, Vst3Baseline};
use crate::host::native_bridge::merge_parameter_text;
use crate::host::native_bridge::with_unchanged_text_carried;
use crate::host::native_bridge::PluginControlError;
use crate::host::native_bridge::PluginControlRefusal;
use crate::host::native_bridge::PluginStateError;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::native_bridge::PARAMETER_TEXT_BUDGET;
use crate::host::plugin_host_requests::{
    is_registered_ui_thread, registered_ui_thread, ui_registration_revision,
};
use crate::host::ui_thread::LentRef;
use crate::state::AppState;
use daw_core::PluginInstanceId;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::PluginParameter;
use std::sync::Arc;
use std::time::Duration;

/// The plugin's text for one value, without waiting for the control gate.
///
/// A reader issued per inspector row is not worth a runtime worker parked
/// behind whatever holds the gate (an editor opening, a state restore), so a
/// busy gate answers no text and the row keeps its plain number. Every other
/// refusal is still reported.
pub(crate) fn try_parameter_text(
    runtime: &SharedHostedPlugin,
    param_id: u32,
    value: f64,
) -> Result<Option<String>, PluginCommandError> {
    let text = runtime.try_with_control(std::time::Duration::from_secs(2), |plugin| {
        Ok(plugin.parameter_value_text(param_id, value))
    });
    match text {
        Ok(text) => Ok(text),
        Err(PluginControlError::Refused(PluginControlRefusal::GateBusy { .. })) => Ok(None),
        Err(error) => Err(PluginCommandError::Control(error.into_refusal())),
    }
}

/// Read a loaded plugin instance's opaque state chunk.
///
/// Shared by the command layer so the transport can change without the lookup
/// order (command-owned instances first, then engine-owned runtimes) changing
/// with it. The instance lookup is the authorization gate: plugin state is keyed
/// by instance id, not addressed by path, so no filesystem allowlist applies.
pub(crate) fn read_plugin_state_chunk(
    instance_id: &str,
    state: &AppState,
) -> Result<Vec<u8>, PluginCommandError> {
    if let Some(runtime) = dormant_plugin_runtime(state, instance_id)? {
        return runtime
            .with_control(std::time::Duration::from_secs(2), |plugin| {
                plugin.get_state().map_err(PluginStateError::Plugin)
            })
            .map_err(PluginCommandError::StateRead);
    }

    let runtime = {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        engine_plugins
            .get(instance_id)
            .map(|instance| Arc::clone(&instance.runtime))
    };
    if let Some(runtime) = runtime {
        return runtime
            .get_state_after_pending_parameters_drain(std::time::Duration::from_secs(2))
            .map_err(PluginCommandError::StateRead);
    }

    Err(PluginCommandError::NoInstance {
        instance_id: instance_id.to_string(),
    })
}

pub(crate) struct RestoreApplication {
    pub ordinary_parameters: Option<Vec<PluginParameter>>,
    pub baseline: Option<Vst3BaselineCandidate>,
}

pub(crate) struct Vst3BaselineCandidate {
    stream_id: String,
    pub baseline: Vst3Baseline,
}

pub(crate) struct PluginStateRestore {
    pub(crate) runtime: RuntimeClone,
    pub(crate) engine_owned: bool,
    pub(crate) ticket: u64,
    document_revision: Arc<std::sync::atomic::AtomicUsize>,
    document_cut: Option<usize>,
    lifecycle_cut: Option<usize>,
}

impl PluginStateRestore {
    /// Pin the exact runtime and invalidate its previous accepted bytes
    /// before a vendor call can be admitted. The caller holds the lifecycle
    /// turn, which is released before the vendor call.
    pub(crate) fn begin(
        state: &AppState,
        instance_id: &str,
        document: &HostedPluginDocument,
    ) -> Result<Self, PluginCommandError> {
        let _current_document = document
            .guard_current(state)
            .ok_or(PluginCommandError::HostedDocumentChanged)?;
        let document_revision = Arc::clone(&state.hosted_document_revision);
        let document_cut = hosted_document_cut(&document_revision);
        let (runtime, engine_owned) =
            if let Some(runtime) = dormant_plugin_runtime(state, instance_id)? {
                (runtime, false)
            } else {
                let engine_plugins = state
                    .engine_plugins
                    .lock()
                    .map_err(PluginCommandError::lock("engine_plugins"))?;
                let instance = engine_plugins.get(instance_id).ok_or_else(|| {
                    PluginCommandError::NoInstance {
                        instance_id: instance_id.to_string(),
                    }
                })?;
                (RuntimeClone::engine_owned(&instance.runtime), true)
            };

        if let Some(receipt) = &runtime.reload_receipt {
            let mut receipt = receipt
                .lock()
                .map_err(PluginCommandError::lock("hosted reload receipt"))?;
            if receipt.owner != *document {
                return Err(PluginCommandError::HostedDocumentChanged);
            }
            if let Some(adoption) = &mut receipt.adoption {
                adoption.accepted_state_sha256 = None;
            }
            if let Some(stream) = &mut receipt.vst3_stream {
                stream.clear_baseline();
            }
        }
        let ticket = runtime.begin_state_restore();
        let lifecycle_cut = runtime
            .vst3_write_fence
            .as_ref()
            .and_then(|fence| fence.lifecycle.quiescent_cut());
        Ok(Self {
            runtime,
            engine_owned,
            ticket,
            document_revision,
            document_cut,
            lifecycle_cut,
        })
    }

    /// Use the instance's own control gate, with no global or lifecycle lease
    /// held. The pinned runtime outlives a teardown that overtakes this call.
    pub(crate) fn apply(
        &self,
        state: &AppState,
        plugin_state: &[u8],
        document: &HostedPluginDocument,
    ) -> Result<RestoreApplication, PluginCommandError> {
        let admit =
            || self.runtime.state_restore_is_current(self.ticket) && document.is_current(state);
        let timeout = Duration::from_secs(2);
        let stream = self.runtime.reload_receipt.as_ref().and_then(|receipt| {
            receipt.lock().ok().and_then(|receipt| {
                if receipt.owner == *document {
                    receipt.vst3_stream.clone()
                } else {
                    None
                }
            })
        });
        let Some(stream) = stream else {
            if self.engine_owned {
                if let Some(parameters) = self
                    .runtime
                    .set_state_invalidating_pending_parameters(timeout, plugin_state, admit)
                    .map_err(PluginCommandError::StateWrite)?
                {
                    return Ok(RestoreApplication {
                        ordinary_parameters: Some(parameters),
                        baseline: None,
                    });
                }
            } else {
                let restored = self
                    .runtime
                    .with_control(timeout, |plugin| {
                        if !admit() {
                            return Ok(false);
                        }
                        plugin.set_state(plugin_state)?;
                        Ok(true)
                    })
                    .map_err(PluginCommandError::StateWrite)?;
                if restored {
                    return Ok(RestoreApplication {
                        ordinary_parameters: None,
                        baseline: None,
                    });
                }
            }
            require_current_hosted_document(document, state)?;
            return Err(PluginCommandError::HostedRestoreSuperseded);
        };

        let fence_matches = self
            .runtime
            .vst3_write_fence
            .as_ref()
            .is_some_and(|fence| Arc::ptr_eq(fence, &stream.write_fence));
        let source_cut = stream.queue.vst3_quiescent_cut();
        let roster_revision = stream.queue.vst3_roster_revision();
        let write_cut = fence_matches
            .then(|| stream.write_fence.quiescent_cut())
            .flatten();
        let visit = self
            .runtime
            .control_visit()
            .map_err(|error| PluginCommandError::StateWrite(PluginControlError::Refused(error)))?;
        let applied = visit
            .restore_vst3_state(timeout, plugin_state, self.engine_owned, admit)
            .map_err(PluginCommandError::StateWrite)?;
        let Some((ordinary_parameters, controller_accepted)) = applied else {
            require_current_hosted_document(document, state)?;
            return Err(PluginCommandError::HostedRestoreSuperseded);
        };
        let mut baseline = None;
        if let (
            Some(true),
            Some(source_cut),
            Some(write_cut),
            Some(roster_revision),
            Some(ui),
            Some(document_cut),
            Some(lifecycle_cut),
        ) = (
            controller_accepted,
            source_cut,
            write_cut,
            roster_revision,
            registered_ui_thread(),
            self.document_cut,
            self.lifecycle_cut,
        ) {
            let ui_registration = Arc::downgrade(&ui);
            let registered = Arc::clone(&ui);
            let read_document = document.clone();
            let state_before = LentRef::new(state);
            let state_after = LentRef::new(state);
            let runtime = Arc::clone(&self.runtime);
            let document_revision = Arc::clone(&self.document_revision);
            let same_document_revision =
                Arc::ptr_eq(&document_revision, &state.hosted_document_revision);
            let read_document_revision = Arc::clone(&document_revision);
            let ticket = self.ticket;
            let read_stream = stream.clone();
            let read = visit.on_ui_thread_within(ui.as_ref(), timeout, timeout, move |plugin| {
                let ui_revision = ui_registration_revision()?;
                let report_witness = plugin.vst3_controller_report_witness()?;
                let report_cut = report_witness.cut()?;
                // SAFETY: the synchronous UI hop finishes or withdraws before state is released.
                let current_before =
                    unsafe { state_before.with(|state| read_document.is_current(state)) };
                if is_registered_ui_thread(&registered) != Ok(true)
                    || ui_registration_revision() != Some(ui_revision)
                    || !same_document_revision
                    || hosted_document_cut(&read_document_revision) != Some(document_cut)
                    || read_stream.write_fence.lifecycle.quiescent_cut() != Some(lifecycle_cut)
                    || !current_before
                    || !runtime.state_restore_is_current(ticket)
                    || runtime.has_pending_parameter_writes()
                    || plugin.has_pending_vst3_controller_updates()
                    || plugin.has_pending_vst3_controller_refresh()
                    || report_witness.cut() != Some(report_cut)
                    || read_stream.queue.vst3_roster_revision() != Some(roster_revision)
                    || read_stream.queue.vst3_quiescent_cut() != Some(source_cut)
                    || read_stream.write_fence.quiescent_cut() != Some(write_cut)
                {
                    return None;
                }
                let parameters = plugin.get_parameters();
                // SAFETY: the same synchronous hop still holds the state borrow.
                let current_after =
                    unsafe { state_after.with(|state| read_document.is_current(state)) };
                if is_registered_ui_thread(&registered) != Ok(true)
                    || ui_registration_revision() != Some(ui_revision)
                    || !same_document_revision
                    || hosted_document_cut(&read_document_revision) != Some(document_cut)
                    || read_stream.write_fence.lifecycle.quiescent_cut() != Some(lifecycle_cut)
                    || !current_after
                    || !runtime.state_restore_is_current(ticket)
                    || runtime.has_pending_parameter_writes()
                    || plugin.has_pending_vst3_controller_updates()
                    || plugin.has_pending_vst3_controller_refresh()
                    || report_witness.cut() != Some(report_cut)
                    || read_stream.queue.vst3_roster_revision() != Some(roster_revision)
                    || read_stream.queue.vst3_quiescent_cut() != Some(source_cut)
                    || read_stream.write_fence.quiescent_cut() != Some(write_cut)
                    || parameters
                        .iter()
                        .any(|parameter| !parameter.value.is_finite())
                {
                    return None;
                }
                Some((parameters, report_witness, report_cut, ui_revision))
            });
            if let Ok(Some((parameters, report_witness, report_cut, ui_revision))) = read {
                baseline = Some(Vst3BaselineCandidate {
                    stream_id: stream.id,
                    baseline: Vst3Baseline {
                        parameters,
                        source_cut,
                        write_cut,
                        lifecycle_cut,
                        document_revision,
                        document_cut,
                        roster_revision,
                        report_cut,
                        report_witness,
                        ui_registration,
                        ui_revision,
                    },
                });
            }
        }
        Ok(RestoreApplication {
            ordinary_parameters,
            baseline,
        })
    }

    pub(crate) fn publish(
        &self,
        state: &AppState,
        instance_id: &str,
        document: &HostedPluginDocument,
        digest: Option<String>,
        parameters: Option<&[PluginParameter]>,
        baseline: Option<Vst3BaselineCandidate>,
    ) -> Result<(), PluginCommandError> {
        let _current_document = document
            .guard_current(state)
            .ok_or(PluginCommandError::HostedDocumentChanged)?;
        if !self.runtime.state_restore_is_current(self.ticket) {
            return Err(PluginCommandError::HostedRestoreSuperseded);
        }
        if let Some(parameters) = parameters {
            let mut engine_plugins = state
                .engine_plugins
                .lock()
                .map_err(PluginCommandError::lock("engine_plugins"))?;
            if let Some(instance) = engine_plugins
                .get_mut(instance_id)
                .filter(|instance| Arc::ptr_eq(&instance.runtime, &self.runtime))
            {
                self.record_accepted_state(digest)?;
                instance.parameters = with_unchanged_text_carried(&instance.parameters, parameters);
                self.publish_vst3_baseline(baseline);
                return Ok(());
            }
        } else {
            let plugins = state
                .plugins
                .lock()
                .map_err(PluginCommandError::lock("plugins"))?;
            if plugins
                .get(instance_id)
                .is_some_and(|instance| Arc::ptr_eq(&instance.plugin, &self.runtime))
            {
                self.record_accepted_state(digest)?;
                self.publish_vst3_baseline(baseline);
                return Ok(());
            }
        }
        Err(PluginCommandError::HostedRestoreSuperseded)
    }

    fn publish_vst3_baseline(&self, candidate: Option<Vst3BaselineCandidate>) {
        let Some(candidate) = candidate else {
            return;
        };
        let Some(receipt) = &self.runtime.reload_receipt else {
            return;
        };
        let Ok(mut receipt) = receipt.lock() else {
            return;
        };
        let Some(stream) = &mut receipt.vst3_stream else {
            return;
        };
        let baseline = candidate.baseline;
        let fence_matches = self
            .runtime
            .vst3_write_fence
            .as_ref()
            .is_some_and(|fence| Arc::ptr_eq(fence, &stream.write_fence));
        if stream.id == candidate.stream_id
            && fence_matches
            && !self.runtime.has_pending_parameter_writes()
            && stream.queue.vst3_quiescent_cut() == Some(baseline.source_cut)
            && stream.write_fence.quiescent_cut() == Some(baseline.write_cut)
            && baseline
                .parameters
                .iter()
                .all(|parameter| parameter.value.is_finite())
        {
            stream.install_baseline(baseline);
        }
    }

    pub(crate) fn publish_parameter_text(
        &self,
        state: &AppState,
        instance_id: &str,
        document: &HostedPluginDocument,
        parameters: &[PluginParameter],
    ) -> Result<(), PluginCommandError> {
        let Some(_current_document) = document.guard_current(state) else {
            return Ok(());
        };
        if !self.runtime.state_restore_is_current(self.ticket) {
            return Ok(());
        }
        let mut engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        if let Some(instance) = engine_plugins
            .get_mut(instance_id)
            .filter(|instance| Arc::ptr_eq(&instance.runtime, &self.runtime))
        {
            merge_parameter_text(&mut instance.parameters, parameters);
        }
        Ok(())
    }

    pub(crate) fn record_accepted_state(
        &self,
        digest: Option<String>,
    ) -> Result<(), PluginCommandError> {
        if let Some(receipt) = &self.runtime.reload_receipt {
            let mut receipt = receipt
                .lock()
                .map_err(PluginCommandError::lock("hosted reload receipt"))?;
            if let Some(adoption) = &mut receipt.adoption {
                adoption.accepted_state_sha256 = digest;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) fn write_plugin_state_chunk(
    instance_id: &str,
    plugin_state: &[u8],
    state: &AppState,
) -> Result<(), PluginCommandError> {
    let document = HostedPluginDocument {
        window_id: "fixture-window".into(),
        document_id: "fixture-document".into(),
    };
    state
        .set_hosted_plugin_document(Some(document.clone()))
        .map_err(PluginCommandError::Recorded)?;
    crate::block_on_test(set_plugin_state_for_document(
        instance_id,
        plugin_state,
        &document,
        state,
    ))
}

/// Read a plugin instance's opaque state chunk as raw bytes.
///
/// The shell carries the result verbatim rather than as a JSON array of decimal
/// numbers — the latter costs ~3.57x the raw length for the high-entropy bytes
/// real plugin state is made of (OE-5 / WB-5 / M-109).
///
/// Only the *response* needs to be binary here: the request carries nothing but
/// the instance id, so it stays an ordinary argument exactly as
/// `read_file_bytes` keeps its path.
pub async fn get_plugin_state_bytes(
    instance_id: PluginInstanceId,
    state: &AppState,
) -> Result<Vec<u8>, String> {
    read_plugin_state_chunk(&instance_id.0, state).map_err(|error| error.to_string())
}

/// Restore a plugin instance's opaque state chunk from raw bytes.
///
/// The chunk arrives as bytes rather than as a JSON number array, so it crosses
/// at exactly its byte length; the instance id travels beside it because the
/// byte channel carries the payload and nothing else. How the shell addresses
/// the payload is its own business.
pub async fn set_plugin_state_bytes(
    instance_id: String,
    plugin_state: &[u8],
    document: HostedPluginDocument,
    state: &AppState,
) -> Result<(), String> {
    set_plugin_state_for_document(&instance_id, plugin_state, &document, state)
        .await
        .map_err(|error| error.to_string())
}

pub(crate) async fn set_plugin_state_for_document(
    instance_id: &str,
    plugin_state: &[u8],
    document: &HostedPluginDocument,
    state: &AppState,
) -> Result<(), PluginCommandError> {
    let restore = {
        let _runtime_guard = hold_plugin_runtime_gate().await;
        let _lifecycle_guard = lock_plugin_lifecycle(instance_id).await;
        PluginStateRestore::begin(state, instance_id, document)?
    };
    let applied = restore.apply(state, plugin_state, document)?;
    let mut parameters = applied.ordinary_parameters;
    let has_adoption = match &restore.runtime.reload_receipt {
        Some(receipt) => receipt
            .lock()
            .map_err(PluginCommandError::lock("hosted reload receipt"))?
            .adoption
            .is_some(),
        None => false,
    };
    let digest = has_adoption.then(|| state_digest(plugin_state));
    {
        let _runtime_guard = hold_plugin_runtime_gate().await;
        let _lifecycle_guard = lock_plugin_lifecycle(instance_id).await;
        restore.publish(
            state,
            instance_id,
            document,
            digest,
            parameters.as_deref(),
            applied.baseline,
        )?;
    }
    if let Some(mut parameters) = parameters.take() {
        // The restore is already accepted. Text is optional and may wait on a
        // vendor, so leave the lifecycle turn free and merge only current text.
        restore
            .runtime
            .fill_parameter_text(&mut parameters, PARAMETER_TEXT_BUDGET);
        let _runtime_guard = hold_plugin_runtime_gate().await;
        let _lifecycle_guard = lock_plugin_lifecycle(instance_id).await;
        restore.publish_parameter_text(state, instance_id, document, &parameters)?;
    }
    Ok(())
}
