use super::super::device::detector_control_refusal;
use super::super::wire::Vst3DetectorTargetPayload;
use crate::commands::graph_refusals::GraphRefusal;
use crate::host::native_bridge::{ControlVisit, SharedHostedPlugin};
use crate::host::ui_thread::UiThread;
use daw_engine::timeline::DetectorPort;
use daw_plugin_host::traits::Vst3LiveAudioPortId;
use daw_plugin_host::vst3_wrapper::PreparedVst3Detector;
use daw_plugin_host::HostedRuntime;
use std::time::Duration;

/// A VST3 activation is provisional until its detector graph fence can be queued.
pub(in crate::commands::graph) struct Vst3DetectorAdmission<'a> {
    pub(in crate::commands::graph) runtime: &'a SharedHostedPlugin,
    pub(in crate::commands::graph) visit: ControlVisit<'a, HostedRuntime>,
    pub(in crate::commands::graph) ui: &'a dyn UiThread,
    pub(in crate::commands::graph) preparation: Option<PreparedVst3Detector>,
}

impl<'a> Vst3DetectorAdmission<'a> {
    pub(in crate::commands::graph) fn begin(
        runtime: &'a SharedHostedPlugin,
        ui: &'a dyn UiThread,
        identity: Vst3LiveAudioPortId,
    ) -> Result<Self, GraphRefusal> {
        let visit = runtime
            .try_control_visit()
            .map_err(|_| GraphRefusal::DetectorUnavailable)?;
        let preparation = visit
            .on_ui_thread_within(
                ui,
                Duration::from_secs(2),
                Duration::from_secs(2),
                move |plugin| plugin.prepare_vst3_detector_input(identity),
            )
            .map_err(|_| GraphRefusal::DetectorUnavailable)?
            .map_err(|error| GraphRefusal::DetectorVst3Setup(error.to_string()))?
            .ok_or(GraphRefusal::DetectorPort)?;
        Ok(Self {
            runtime,
            visit,
            ui,
            preparation: Some(preparation),
        })
    }

    pub(in crate::commands::graph) fn begin_project(
        runtime: &'a SharedHostedPlugin,
        ui: &'a dyn UiThread,
        descriptor_id: String,
        port_name: String,
    ) -> Result<Self, GraphRefusal> {
        let visit = runtime
            .try_control_visit()
            .map_err(|_| GraphRefusal::DetectorUnavailable)?;
        let preparation = visit
            .on_ui_thread_within(
                ui,
                Duration::from_secs(2),
                Duration::from_secs(2),
                move |plugin| {
                    if plugin.vst3_descriptor_id() != Some(descriptor_id.as_str()) {
                        return Err(GraphRefusal::DetectorStale);
                    }
                    let identity = plugin
                        .resolve_vst3_detector_input_by_name(&port_name)
                        .ok_or(GraphRefusal::DetectorPort)?;
                    plugin
                        .prepare_vst3_detector_input(identity)
                        .map_err(|error| GraphRefusal::DetectorVst3Setup(error.to_string()))?
                        .ok_or(GraphRefusal::DetectorPort)
                },
            )
            .map_err(|_| GraphRefusal::DetectorUnavailable)??;
        Ok(Self {
            runtime,
            visit,
            ui,
            preparation: Some(preparation),
        })
    }

    pub(in crate::commands::graph) fn binding(&self) -> Result<DetectorPort, GraphRefusal> {
        self.runtime
            .ensure_public_control_allowed()
            .map_err(|_| GraphRefusal::DetectorStale)?;
        let identity = self
            .preparation
            .as_ref()
            .ok_or(GraphRefusal::DetectorStale)?
            .identity();
        self.visit
            .with_seam(Duration::from_millis(20), |plugin| {
                if !plugin.has_vst3_detector_input(identity) {
                    return Err(GraphRefusal::DetectorStale);
                }
                Ok(DetectorPort::Vst3 {
                    token: identity.token(),
                })
            })
            .map_err(detector_control_refusal)
    }

    pub(in crate::commands::graph) fn accept(mut self) {
        self.preparation = None;
    }
}

impl Drop for Vst3DetectorAdmission<'_> {
    fn drop(&mut self) {
        let Some(preparation) = self.preparation.take() else {
            return;
        };
        let result = self.visit.on_ui_thread_within(
            self.ui,
            Duration::from_secs(2),
            Duration::from_secs(2),
            move |plugin| plugin.discard_vst3_detector_input(preparation),
        );
        match result {
            Ok(Ok(())) => {}
            Ok(Err(reason)) => eprintln!("[VST3] Could not restore programme after rejected detector setup: {reason}"),
            Err(reason) => eprintln!("[VST3] Could not reach the plugin to restore programme after rejected detector setup: {reason}"),
        }
    }
}

/// Begin the stopped VST3 detector admission on the live runtime.
pub(in crate::commands::graph) fn prepare_detector<'a>(
    runtime: &'a SharedHostedPlugin,
    ui: Option<&'a dyn UiThread>,
    target: &Vst3DetectorTargetPayload,
) -> Result<Vst3DetectorAdmission<'a>, GraphRefusal> {
    let ui = ui.ok_or(GraphRefusal::DetectorUnavailable)?;
    match (&target.project_endpoint, target.port_identity) {
        (Some(endpoint), None) => Vst3DetectorAdmission::begin_project(
            runtime,
            ui,
            endpoint.descriptor_id.clone(),
            endpoint.port_name.clone(),
        ),
        (None, Some(identity)) => Vst3DetectorAdmission::begin(runtime, ui, identity),
        _ => Err(GraphRefusal::DetectorStale),
    }
}
