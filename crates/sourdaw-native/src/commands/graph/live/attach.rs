use super::super::device::{AttachedCrumbs, HostedBindingLaw, HostedInstances};
use super::super::registry::GraphRegistry;
use super::super::wire::{ClapDetectorTargetPayload, Vst3DetectorTargetPayload};
use crate::commands::crumbs::{self, CrumbsState};
use crate::commands::graph_refusals::GraphRefusal;
use crate::state::AppState;

/// Take the dormant Crumbs instances this batch may attach, with the existing
/// refusal-to-carry law: a crumbs refusal never refuses the batch.
pub(in crate::commands::graph) fn attach_crumbs(
    crumbs: &CrumbsState,
    registry: &mut GraphRegistry,
    state: &AppState,
    rolling_aux: bool,
) -> Vec<String> {
    if rolling_aux {
        return Vec::new();
    }
    match crumbs::attach_dormant_crumbs(crumbs, registry, &state.engine) {
        Ok(report) => {
            for (instance_id, reason) in report.refusals {
                eprintln!(
                    "[Crumbs] instance '{instance_id}' could not attach to the engine: {reason}"
                );
            }
            report.attached
        }
        Err(error) => {
            eprintln!("[Crumbs] dormant instances could not be attached: {error}");
            Vec::new()
        }
    }
}

/// How many plugin instances are dormant, read outside the engine lock in the
/// load path's order.
pub(in crate::commands::graph) fn dormant_plugin_count(
    state: &AppState,
    rolling_aux: bool,
) -> Result<usize, GraphRefusal> {
    if rolling_aux {
        return Ok(0);
    }
    Ok(state
        .plugins
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("plugins", &error))?
        .len())
}

/// The engine's live hosted instances, read under the engine-plugin lock. A
/// saved-route CLAP or VST3 target is checked against the attached instance and
/// load class before its expected effect is bound into the snapshot.
pub(in crate::commands::graph) fn hosted_snapshot(
    state: &AppState,
    registry: &GraphRegistry,
    project_clap_target: Option<&ClapDetectorTargetPayload>,
    project_vst3_target: Option<&Vst3DetectorTargetPayload>,
) -> Result<HostedInstances, GraphRefusal> {
    let instances = state
        .engine_plugins
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("engine plugins", &error))?;
    let mut hosted = HostedInstances::snapshot(
        HostedBindingLaw::Engine,
        registry.engine_incarnation(),
        &instances,
    );
    let check_project_target = |hosted: &mut HostedInstances,
                                instance_id: &str,
                                descriptor_id: &str,
                                format: &'static str|
     -> Result<(), GraphRefusal> {
        let Some(instance) = instances.get(instance_id) else {
            return Err(GraphRefusal::DetectorEndpoint);
        };
        let entry = &instance.load_resolution.entry;
        if entry.format != format
            || descriptor_id.is_empty()
            || entry.descriptor_id != descriptor_id
        {
            return Err(GraphRefusal::DetectorStale);
        }
        hosted.set_project_detector_effect(
            instance.engine_plugin_id,
            descriptor_id.to_owned(),
            format,
        );
        Ok(())
    };
    if let Some((target, endpoint)) = project_clap_target.and_then(|target| {
        target
            .project_endpoint
            .as_ref()
            .map(|endpoint| (target, endpoint))
    }) {
        check_project_target(
            &mut hosted,
            &target.instance_id,
            &endpoint.descriptor_id,
            "clap",
        )?;
    }
    if let Some((target, endpoint)) = project_vst3_target.and_then(|target| {
        target
            .project_endpoint
            .as_ref()
            .map(|endpoint| (target, endpoint))
    }) {
        check_project_target(
            &mut hosted,
            &target.instance_id,
            &endpoint.descriptor_id,
            "vst3",
        )?;
    }
    Ok(hosted)
}

/// The Crumbs instances a device may be spliced onto.
pub(in crate::commands::graph) fn attached_crumbs_view(crumbs: &CrumbsState) -> AttachedCrumbs {
    AttachedCrumbs::new(crumbs::attached_crumbs_instances(crumbs))
}
