use super::super::device::HostedInstances;
use super::super::registry::{AdmittedClapAuxReturn, GraphRegistry};
use super::super::values::MappedBatch;
use super::super::wire::{GraphApplyResultPayload, Vst3AuxSourcePayload};
use crate::commands::graph_refusals::GraphRefusal;
use crate::host::native_bridge::{ControlVisit, PluginControlError, SharedHostedPlugin};
use crate::host::ui_thread::UiThread;
use daw_engine::plugin_slot::AuxOutputBinding;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::vst3_wrapper::PreparedVst3AuxOutput;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;
use std::time::Duration;

/// A VST3 auxiliary output bus activation is provisional until its graph fence
/// is published onto the engine ring.
pub(in crate::commands::graph) struct Vst3AuxOutputAdmission<'a> {
    pub(in crate::commands::graph) runtime: &'a SharedHostedPlugin,
    pub(in crate::commands::graph) visit: ControlVisit<'a, HostedRuntime>,
    pub(in crate::commands::graph) ui: &'a dyn UiThread,
    pub(in crate::commands::graph) preparation: Option<PreparedVst3AuxOutput>,
    pub(in crate::commands::graph) layout_witness: String,
}

impl<'a> Vst3AuxOutputAdmission<'a> {
    pub(in crate::commands::graph) fn begin(
        runtime: &'a SharedHostedPlugin,
        ui: &'a dyn UiThread,
        source: &Vst3AuxSourcePayload,
        retain_rows: Vec<usize>,
    ) -> Result<Self, GraphRefusal> {
        let visit = runtime
            .try_control_visit()
            .map_err(|_| GraphRefusal::ClapAuxUnavailable)?;
        let port_name = source.port_name.clone();
        let witness = source.layout_witness.clone();
        let preparation = visit
            .on_ui_thread_within(
                ui,
                Duration::from_secs(2),
                Duration::from_secs(2),
                move |plugin| {
                    if plugin.vst3_aux_output_layout_generation().to_string() != witness {
                        return Err(GraphRefusal::ClapAuxUnavailable);
                    }
                    plugin
                        .prepare_vst3_aux_output_by_name(&port_name, &retain_rows)
                        .map_err(|error| GraphRefusal::Vst3AuxSetup(error.to_string()))?
                        .ok_or(GraphRefusal::ClapAuxUnavailable)
                },
            )
            .map_err(|_| GraphRefusal::ClapAuxUnavailable)??;
        Ok(Self {
            runtime,
            visit,
            ui,
            preparation: Some(preparation),
            layout_witness: source.layout_witness.clone(),
        })
    }

    pub(in crate::commands::graph) fn binding(&self) -> Result<AuxOutputBinding, GraphRefusal> {
        self.runtime
            .ensure_public_control_allowed()
            .map_err(|_| GraphRefusal::ClapAuxUnavailable)?;
        let preparation = self
            .preparation
            .as_ref()
            .ok_or(GraphRefusal::ClapAuxUnavailable)?;
        let binding = preparation.binding();
        let expected_witness = &self.layout_witness;
        self.visit
            .with_seam(Duration::from_millis(20), |plugin| {
                if !plugin.has_vst3_aux_output(binding.token)
                    || plugin.vst3_aux_output_layout_generation().to_string() != *expected_witness
                {
                    return Err(GraphRefusal::ClapAuxUnavailable);
                }
                Ok(AuxOutputBinding::Vst3 {
                    token: binding.token,
                    channels: binding.channels,
                })
            })
            .map_err(|error| match error {
                PluginControlError::Operation(reason) => reason,
                _ => GraphRefusal::ClapAuxUnavailable,
            })
    }

    pub(in crate::commands::graph) fn patch_route(
        &self,
        working: &mut GraphRegistry,
        ops: &mut [GraphCommand],
    ) -> Result<(), GraphRefusal> {
        let binding = self.binding()?;
        let preparation = self
            .preparation
            .as_ref()
            .ok_or(GraphRefusal::ClapAuxUnavailable)?;
        let expected_row = preparation.row() as u32;
        let expected_layout = preparation.layout_generation();

        let mut routes = working.clap_aux_returns();
        let mut patched = false;
        for slot in routes.iter_mut().flatten() {
            let mut route = slot.route();
            if route.port_id == expected_row
                && route.layout == expected_layout
                && matches!(route.binding, AuxOutputBinding::Vst3 { token: 0, .. })
            {
                route.binding = binding;
                *slot = AdmittedClapAuxReturn::new(route, slot.connected_batch());
                patched = true;
                break;
            }
        }
        if !patched {
            return Err(GraphRefusal::ClapAuxUnavailable);
        }
        working.replace_clap_aux_returns(routes);
        let committed = routes.map(|slot| slot.map(|edge| edge.route()));
        for op in ops.iter_mut().rev() {
            if let GraphCommand::SetClapAuxReturns(op_routes) = op {
                *op_routes = committed;
                break;
            }
        }
        Ok(())
    }

    pub(in crate::commands::graph) fn accept(mut self) {
        self.preparation = None;
    }
}

impl Drop for Vst3AuxOutputAdmission<'_> {
    fn drop(&mut self) {
        let Some(preparation) = self.preparation.take() else {
            return;
        };
        let result = self.visit.on_ui_thread_within(
            self.ui,
            Duration::from_secs(2),
            Duration::from_secs(2),
            move |plugin| plugin.discard_vst3_aux_output(preparation),
        );
        match result {
            Ok(Ok(())) => {}
            Ok(Err(reason)) => eprintln!(
                "[VST3] Could not restore layout after rejected auxiliary output setup: {reason}"
            ),
            Err(reason) => eprintln!(
                "[VST3] Could not reach the plugin to restore layout after rejected auxiliary output setup: {reason}"
            ),
        }
    }
}

pub(in crate::commands::graph) fn aux_runtime(
    hosted: &HostedInstances,
    source: &Vst3AuxSourcePayload,
) -> Result<Arc<SharedHostedPlugin>, GraphRefusal> {
    let instance = hosted
        .instances
        .get(&source.instance_id)
        .filter(|instance| instance.device.chain_kind == DeviceKind::Generator)
        .ok_or(GraphRefusal::ClapAuxUnavailable)?;
    instance
        .live_runtime
        .upgrade()
        .ok_or(GraphRefusal::ClapAuxUnavailable)
}

pub(in crate::commands::graph) fn rejected(
    reason: GraphRefusal,
    crumbs: Vec<String>,
) -> GraphApplyResultPayload {
    GraphApplyResultPayload::rejected(reason.to_string()).reporting_attached_crumbs(crumbs)
}

pub(in crate::commands::graph) fn prepare<'a>(
    runtime: &'a SharedHostedPlugin,
    ui: Option<&'a dyn UiThread>,
    source: &Vst3AuxSourcePayload,
    working: &GraphRegistry,
) -> Result<Vst3AuxOutputAdmission<'a>, GraphRefusal> {
    let ui = ui.ok_or(GraphRefusal::ClapAuxUnavailable)?;
    let retain_rows: Vec<usize> = working
        .clap_aux_returns()
        .iter()
        .flatten()
        .filter_map(|edge| match edge.route().binding {
            AuxOutputBinding::Vst3 { token, .. } if token != 0 => {
                Some(edge.route().port_id as usize)
            }
            _ => None,
        })
        .collect();
    Vst3AuxOutputAdmission::begin(runtime, ui, source, retain_rows)
}

pub(in crate::commands::graph) fn patch(
    engine: &mut daw_engine::EngineHandle,
    baseline_fence: u64,
    admission: &Vst3AuxOutputAdmission<'_>,
    working: &mut GraphRegistry,
    mapped: &mut MappedBatch,
) -> Result<(), GraphRefusal> {
    let position = engine.transport_position_snapshot();
    if position.playing || position.batches_applied != baseline_fence {
        return Err(GraphRefusal::ClapAuxRequiresStopped);
    }
    admission.patch_route(working, &mut mapped.ops)
}
