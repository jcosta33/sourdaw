use super::super::device::{
    DetectorEndpointPort, DetectorTarget, HostedBindingLaw, HostedInstances,
};
use super::super::registry::{AdmittedDetectorRoute, DeviceOrigin, GraphRegistry};
use super::super::wire::{
    ClapDetectorTargetPayload, DetectorChannelPayload, GraphCommandPayload,
    Vst3DetectorTargetPayload,
};
use super::routing::route_target_for;
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{DetectorRoute, DetectorSourceChannel};

pub(in crate::commands::graph) fn is_detector_edit(command: &GraphCommandPayload) -> bool {
    matches!(
        command,
        GraphCommandPayload::ConnectClapDetector { .. }
            | GraphCommandPayload::DisconnectClapDetector { .. }
            | GraphCommandPayload::ConnectVst3Detector { .. }
            | GraphCommandPayload::DisconnectVst3Detector { .. }
    )
}

pub(in crate::commands::graph) fn connect_detector(
    source_strip_id: &str,
    source_channel: DetectorChannelPayload,
    target: DetectorTarget,
    registry: &mut GraphRegistry,
    hosted: &HostedInstances,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    if registry.detector_route.is_some() {
        return Err(GraphRefusal::DetectorDuplicate);
    }
    let source = registry
        .strips
        .get(source_strip_id)
        .ok_or(GraphRefusal::DetectorEndpoint)?;
    let device = registry
        .devices
        .get(&target.device_id)
        .ok_or(GraphRefusal::DetectorEndpoint)?;
    if device.origin != DeviceOrigin::Hosted || device.native_effect_id != target.engine_plugin_id {
        return Err(GraphRefusal::DetectorStale);
    }
    let destination = registry
        .strips
        .get(&device.strip_id)
        .ok_or(GraphRefusal::DetectorEndpoint)?;
    let destination_route = destination.route_target();
    if registry.would_cycle(source, destination_route) {
        return Err(GraphRefusal::ClosesCycle {
            command: match target.port {
                DetectorEndpointPort::Clap(_) => "connect-clap-detector",
                DetectorEndpointPort::Vst3(_) => "connect-vst3-detector",
            },
            strip_id: source_strip_id.to_owned(),
        });
    }
    let port = hosted.map_detector(&target)?;
    let source_route = source.route_target();
    registry.detector_route = Some(AdmittedDetectorRoute {
        source_strip_id: source_strip_id.to_owned(),
        target: target.clone(),
    });
    if let Err(reason) = registry.validate_detector_arrival() {
        registry.detector_route = None;
        return Err(reason);
    }
    ops.push(GraphCommand::SetDetectorRoute(Some(DetectorRoute {
        source: route_target_for(source_route),
        source_channel: match source_channel {
            DetectorChannelPayload::Left => DetectorSourceChannel::Left,
            DetectorChannelPayload::Right => DetectorSourceChannel::Right,
        },
        target: route_target_for(destination_route),
        effect_id: target.engine_plugin_id,
        port,
    })));
    Ok(())
}

pub(in crate::commands::graph) fn disconnect_detector(
    target: DetectorTarget,
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    if !registry
        .detector_route
        .as_ref()
        .is_some_and(|route| route.target == target)
    {
        return Err(GraphRefusal::DetectorStale);
    }
    registry.detector_route = None;
    ops.push(GraphCommand::SetDetectorRoute(None));
    Ok(())
}

pub(in crate::commands::graph) fn connect_clap_detector(
    registry: &mut GraphRegistry,
    hosted: &mut HostedInstances,
    ops: &mut Vec<GraphCommand>,
    source_strip_id: &String,
    source_channel: &DetectorChannelPayload,
    target: &ClapDetectorTargetPayload,
) -> Result<(), GraphRefusal> {
    connect_detector(
        source_strip_id,
        *source_channel,
        target.into(),
        registry,
        hosted,
        ops,
    )
}

pub(in crate::commands::graph) fn connect_vst3_detector(
    registry: &mut GraphRegistry,
    hosted: &mut HostedInstances,
    ops: &mut Vec<GraphCommand>,
    source_strip_id: &String,
    source_channel: &DetectorChannelPayload,
    target: &Vst3DetectorTargetPayload,
) -> Result<(), GraphRefusal> {
    if hosted.law == HostedBindingLaw::Offline {
        return Err(GraphRefusal::DetectorOfflineVst3);
    }
    connect_detector(
        source_strip_id,
        *source_channel,
        target.into(),
        registry,
        hosted,
        ops,
    )
}

pub(in crate::commands::graph) fn disconnect_clap_detector(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    target: &ClapDetectorTargetPayload,
) -> Result<(), GraphRefusal> {
    disconnect_detector(target.into(), registry, ops)
}

pub(in crate::commands::graph) fn disconnect_vst3_detector(
    registry: &mut GraphRegistry,
    hosted: &mut HostedInstances,
    ops: &mut Vec<GraphCommand>,
    target: &Vst3DetectorTargetPayload,
) -> Result<(), GraphRefusal> {
    if hosted.law == HostedBindingLaw::Offline {
        return Err(GraphRefusal::DetectorOfflineVst3);
    }
    disconnect_detector(target.into(), registry, ops)
}
