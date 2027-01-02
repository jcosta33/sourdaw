use super::super::device::{HostedBindingLaw, HostedInstances};
use super::super::registry::{
    AdmittedClapAuxReturn, AdmittedClapAuxReturns, DeviceOrigin, GraphRegistry, StripKind,
    StripOutput,
};
use super::super::wire::{
    ClapAuxSourcePayload, GraphCommandPayload, RouteTargetPayload, SendTapPayload,
    Vst3AuxSourcePayload,
};
use super::units::send_level;
use crate::commands::graph_refusals::GraphRefusal;
use crate::host::native_bridge::SharedHostedPlugin;
use daw_engine::plugin_slot::AuxOutputBinding;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{ClapAuxReturnRoute, DeviceKind, RouteTarget, MAX_TRACK_SENDS};
use daw_plugin_host::HostedRuntime;
use serde_json::Value;
use std::time::Duration;

pub(in crate::commands::graph) fn is_clap_aux_return_edit(command: &GraphCommandPayload) -> bool {
    matches!(
        command,
        GraphCommandPayload::ConnectClapAuxReturn { .. }
            | GraphCommandPayload::DisconnectClapAuxReturn { .. }
            | GraphCommandPayload::DisconnectLiveClapAuxReturn { .. }
            | GraphCommandPayload::ConnectVst3AuxReturn { .. }
            | GraphCommandPayload::DisconnectVst3AuxReturn { .. }
            | GraphCommandPayload::DisconnectLiveVst3AuxReturn { .. }
    )
}

pub(in crate::commands::graph) fn resolve_route_target(
    registry: &GraphRegistry,
    target: &RouteTargetPayload,
) -> Result<StripOutput, GraphRefusal> {
    let strip_id = match target {
        RouteTargetPayload::Master => return Ok(StripOutput::Master),
        RouteTargetPayload::Bus { bus_id } => bus_id,
        RouteTargetPayload::Track { track_id } => track_id,
    };
    // One strip id space: what matters is which registry entry holds the id,
    // not which kind the caller believed it was.
    let entry = registry
        .strip(strip_id)
        .ok_or_else(|| GraphRefusal::RouteTargetUnknown {
            strip_id: strip_id.clone(),
        })?;
    Ok(match entry.kind() {
        StripKind::Track => StripOutput::Track(entry.native_id()),
        StripKind::Bus => StripOutput::Bus(entry.native_id()),
    })
}

pub(in crate::commands::graph) const fn route_target_for(output: StripOutput) -> RouteTarget {
    match output {
        StripOutput::Master => RouteTarget::Master,
        StripOutput::Track(native_id) => RouteTarget::Track(native_id),
        StripOutput::Bus(native_id) => RouteTarget::Bus(native_id),
    }
}

struct AuxReturnEndpoint<'a> {
    command: &'static str,
    source_track_id: &'a str,
    bus_id: &'a str,
    device_id: &'a str,
    instance_id: &'a str,
}

fn admit_aux_return_route(
    endpoint: AuxReturnEndpoint<'_>,
    registry: &GraphRegistry,
    hosted: &HostedInstances,
    resolve: impl FnOnce(&HostedRuntime) -> Result<(u32, u64, AuxOutputBinding), GraphRefusal>,
) -> Result<AdmittedClapAuxReturns, GraphRefusal> {
    let track = registry
        .strip(endpoint.source_track_id)
        .filter(|track| track.kind() == StripKind::Track && track.contributes_audio())
        .ok_or(GraphRefusal::ClapAuxEndpoint)?;
    let bus = registry
        .strip(endpoint.bus_id)
        .filter(|bus| bus.kind() == StripKind::Bus)
        .ok_or(GraphRefusal::ClapAuxEndpoint)?;
    let device = registry
        .device(endpoint.device_id)
        .filter(|device| {
            device.strip_id() == endpoint.source_track_id && device.origin() == DeviceOrigin::Hosted
        })
        .ok_or(GraphRefusal::ClapAuxEndpoint)?;
    let instance = hosted
        .instances
        .get(endpoint.instance_id)
        .filter(|instance| {
            instance.device.engine_plugin_id == device.native_effect_id()
                && instance.device.chain_kind == DeviceKind::Generator
        })
        .ok_or(GraphRefusal::ClapAuxUnavailable)?;
    let runtime = instance
        .live_runtime
        .upgrade()
        .ok_or(GraphRefusal::ClapAuxUnavailable)?;
    let (port_id, layout, binding) = resolve_aux_with_control(&runtime, resolve)?;

    let candidate = ClapAuxReturnRoute {
        source_track_id: track.native_id(),
        source_effect_id: device.native_effect_id(),
        bus_id: bus.native_id(),
        port_id,
        layout,
        binding,
    };
    let mut routes = registry.clap_aux_returns();
    let destination = routes
        .iter()
        .position(|route| route.is_some_and(|edge| edge.route().bus_id == candidate.bus_id))
        .or_else(|| routes.iter().position(Option::is_none))
        .ok_or(GraphRefusal::ClapAuxCapacity)?;
    for route in routes
        .iter()
        .flatten()
        .map(|edge| edge.route())
        .filter(|route| route.bus_id != candidate.bus_id)
    {
        if !candidate.shares_instrument_with(route) {
            return Err(GraphRefusal::ClapAuxCommonInstrument);
        }
        if !candidate.has_distinct_destination_and_port(route) {
            return Err(GraphRefusal::ClapAuxDuplicatePort);
        }
    }
    if registry.would_cycle(track, bus.route_target()) {
        return Err(GraphRefusal::ClosesCycle {
            command: endpoint.command,
            strip_id: endpoint.source_track_id.to_owned(),
        });
    }
    routes[destination] = Some(AdmittedClapAuxReturn::new(
        candidate,
        registry.batches_sent() + 1,
    ));
    Ok(routes)
}

fn resolve_aux_with_control(
    runtime: &SharedHostedPlugin,
    resolve: impl FnOnce(&HostedRuntime) -> Result<(u32, u64, AuxOutputBinding), GraphRefusal>,
) -> Result<(u32, u64, AuxOutputBinding), GraphRefusal> {
    runtime
        .try_with_control(Duration::from_millis(20), |plugin| resolve(plugin))
        .map_err(|_| GraphRefusal::ClapAuxUnavailable)
}

pub(in crate::commands::graph) fn connect_clap_aux_return(
    source_track_id: &str,
    bus_id: &str,
    source: &ClapAuxSourcePayload,
    registry: &GraphRegistry,
    hosted: &HostedInstances,
) -> Result<AdmittedClapAuxReturns, GraphRefusal> {
    admit_aux_return_route(
        AuxReturnEndpoint {
            command: "connect-clap-aux-return",
            source_track_id,
            bus_id,
            device_id: &source.device_id,
            instance_id: &source.instance_id,
        },
        registry,
        hosted,
        |plugin| {
            let binding = plugin
                .resolve_clap_aux_output(source.port_id)
                .filter(|binding| binding.layout.to_string() == source.layout_witness)
                .ok_or(GraphRefusal::ClapAuxUnavailable)?;
            Ok((
                source.port_id,
                binding.layout,
                AuxOutputBinding::Clap {
                    layout: binding.layout,
                    channels: binding.channels,
                },
            ))
        },
    )
}

pub(in crate::commands::graph) fn connect_vst3_aux_return(
    source_track_id: &str,
    bus_id: &str,
    source: &Vst3AuxSourcePayload,
    registry: &GraphRegistry,
    hosted: &HostedInstances,
) -> Result<AdmittedClapAuxReturns, GraphRefusal> {
    admit_aux_return_route(
        AuxReturnEndpoint {
            command: "connect-vst3-aux-return",
            source_track_id,
            bus_id,
            device_id: &source.device_id,
            instance_id: &source.instance_id,
        },
        registry,
        hosted,
        |plugin| {
            let (row, channels, layout_generation) = plugin
                .resolve_vst3_aux_output_by_name(&source.port_name)
                .filter(|(_, _, layout_generation)| {
                    layout_generation.to_string() == source.layout_witness
                })
                .ok_or(GraphRefusal::ClapAuxUnavailable)?;
            Ok((
                row as u32,
                layout_generation,
                AuxOutputBinding::Vst3 {
                    token: 0,
                    channels,
                },
            ))
        },
    )
}

pub(in crate::commands::graph) fn set_clap_aux_returns(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    routes: AdmittedClapAuxReturns,
) {
    registry.replace_clap_aux_returns(routes);
    ops.push(GraphCommand::SetClapAuxReturns(
        routes.map(|slot| slot.map(|edge| edge.route())),
    ));
}

pub(in crate::commands::graph) fn resolve_live_clap_return(
    registry: &GraphRegistry,
    bus_id: &str,
    engine_incarnation: &str,
    connected_batch: u64,
) -> Result<(usize, usize), GraphRefusal> {
    if registry.engine_incarnation().as_deref() != Some(engine_incarnation) {
        return Err(GraphRefusal::ClapAuxUnavailable);
    }
    let bus = registry
        .bus_native_id(bus_id)
        .ok_or(GraphRefusal::ClapAuxUnavailable)?;
    let slot = registry
        .clap_aux_returns()
        .iter()
        .position(|slot| {
            slot.is_some_and(|edge| {
                edge.route().bus_id == bus && edge.connected_batch() == connected_batch
            })
        })
        .ok_or(GraphRefusal::ClapAuxUnavailable)?;
    Ok((slot, bus))
}

pub(in crate::commands::graph) fn connect_clap_aux_return_command(
    registry: &mut GraphRegistry,
    hosted: &mut HostedInstances,
    ops: &mut Vec<GraphCommand>,
    source_track_id: &str,
    bus_id: &str,
    source: &ClapAuxSourcePayload,
) -> Result<(), GraphRefusal> {
    if hosted.law == HostedBindingLaw::Offline {
        return Err(GraphRefusal::ClapAuxOffline);
    }
    let routes = connect_clap_aux_return(source_track_id, bus_id, source, registry, hosted)?;
    set_clap_aux_returns(registry, ops, routes);
    Ok(())
}

pub(in crate::commands::graph) fn connect_vst3_aux_return_command(
    registry: &mut GraphRegistry,
    hosted: &mut HostedInstances,
    ops: &mut Vec<GraphCommand>,
    source_track_id: &str,
    bus_id: &str,
    source: &Vst3AuxSourcePayload,
) -> Result<(), GraphRefusal> {
    if hosted.law == HostedBindingLaw::Offline {
        return Err(GraphRefusal::ClapAuxOffline);
    }
    let routes = connect_vst3_aux_return(source_track_id, bus_id, source, registry, hosted)?;
    set_clap_aux_returns(registry, ops, routes);
    Ok(())
}

pub(in crate::commands::graph) fn disconnect_clap_aux_return(
    registry: &mut GraphRegistry,
    hosted: &mut HostedInstances,
    ops: &mut Vec<GraphCommand>,
    bus_id: &Option<String>,
    engine_incarnation: &Option<String>,
) -> Result<(), GraphRefusal> {
    if hosted.law == HostedBindingLaw::Offline {
        return Err(GraphRefusal::ClapAuxOffline);
    }
    let mut routes = registry.clap_aux_returns();
    match (bus_id, engine_incarnation) {
        (Some(bus_id), Some(expected)) => {
            if registry.engine_incarnation().as_ref() != Some(expected) {
                return Err(GraphRefusal::ClapAuxUnavailable);
            }
            let Some(native_id) = registry.bus_native_id(bus_id) else {
                return Ok(());
            };
            for route in &mut routes {
                if route.is_some_and(|edge| edge.route().bus_id == native_id) {
                    *route = None;
                }
            }
        }
        (None, None) if routes.iter().flatten().count() <= 1 => routes = [None; 2],
        _ => return Err(GraphRefusal::ClapAuxDisconnectScope),
    }
    set_clap_aux_returns(registry, ops, routes);
    Ok(())
}

pub(in crate::commands::graph) fn disconnect_live_clap_aux_return(
    registry: &mut GraphRegistry,
    hosted: &mut HostedInstances,
    ops: &mut Vec<GraphCommand>,
    bus_id: &str,
    engine_incarnation: &str,
    connected_batch: &u64,
    extra: &serde_json::Map<String, Value>,
) -> Result<(), GraphRefusal> {
    if hosted.law == HostedBindingLaw::Offline {
        return Err(GraphRefusal::ClapAuxOffline);
    }
    if !extra.is_empty() {
        return Err(GraphRefusal::ClapAuxDisconnectScope);
    }
    let (slot, _) =
        resolve_live_clap_return(registry, bus_id, engine_incarnation, *connected_batch)?;
    let mut routes = registry.clap_aux_returns();
    routes[slot] = None;
    set_clap_aux_returns(registry, ops, routes);
    Ok(())
}

pub(in crate::commands::graph) fn set_track_output(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    target: &RouteTargetPayload,
) -> Result<(), GraphRefusal> {
    let output = resolve_route_target(registry, target)?;
    let strip = registry
        .strip(track_id)
        .ok_or_else(|| GraphRefusal::UnknownStrip {
            command: "set-track-output",
            strip_id: track_id.to_owned(),
        })?
        .clone();
    if registry.would_cycle(&strip, output) {
        return Err(GraphRefusal::ClosesCycle {
            command: "set-track-output",
            strip_id: track_id.to_owned(),
        });
    }
    let route = route_target_for(output);
    ops.push(match strip.kind() {
        StripKind::Track => GraphCommand::SetTrackOutput(strip.native_id(), route),
        StripKind::Bus => GraphCommand::SetBusOutput(strip.native_id(), route),
    });
    if !registry.set_strip_output(track_id, output) {
        return Err(GraphRefusal::UnknownStrip {
            command: "set-track-output",
            strip_id: track_id.to_owned(),
        });
    }
    Ok(())
}

pub(in crate::commands::graph) fn add_send(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    bus_id: &str,
    tap: &SendTapPayload,
    level: &f64,
    solo_gated: &bool,
) -> Result<(), GraphRefusal> {
    let source = registry
        .strip(track_id)
        .ok_or_else(|| GraphRefusal::UnknownStrip {
            command: "add-send",
            strip_id: track_id.to_owned(),
        })?;
    if source.send_bus_ids().iter().any(|id| id == bus_id) {
        return Err(GraphRefusal::AlreadySends {
            track_id: track_id.to_owned(),
            bus_id: bus_id.to_owned(),
        });
    }
    if source.send_bus_ids().len() == MAX_TRACK_SENDS {
        return Err(GraphRefusal::SendCapacity {
            track_id: track_id.to_owned(),
        });
    }
    let destination = registry
        .strip(bus_id)
        .ok_or_else(|| GraphRefusal::UnknownBus {
            command: "add-send",
            bus_id: bus_id.to_owned(),
        })?;
    if destination.kind() != StripKind::Bus {
        return Err(GraphRefusal::SendTargetIsTrack {
            bus_id: bus_id.to_owned(),
        });
    }
    if registry.would_cycle(source, StripOutput::Bus(destination.native_id())) {
        return Err(GraphRefusal::ClosesCycle {
            command: "add-send",
            strip_id: track_id.to_owned(),
        });
    }
    let source_kind = source.kind();
    let source_native = source.native_id();
    let bus_native = destination.native_id();
    let tap = match tap {
        SendTapPayload::PreFader => daw_engine::timeline::SendTap::PreFader,
        SendTapPayload::PostFader => daw_engine::timeline::SendTap::PostFader,
    };
    let level = send_level(*level)?;
    // Built here, on the control thread: the send's compensation ring
    // is heap, and the audio thread may not allocate it.
    let delay = Box::new(daw_engine::pdc::CompensationDelay::new(
        daw_engine::pdc::MAX_COMPENSATION_FRAMES,
    ));
    ops.push(match source_kind {
        StripKind::Track => GraphCommand::AddSend {
            track_id: source_native,
            bus_id: bus_native,
            tap,
            level,
            delay,
        },
        StripKind::Bus => GraphCommand::AddBusSend {
            source_bus_id: source_native,
            bus_id: bus_native,
            tap,
            level,
            delay,
        },
    });
    if *solo_gated {
        ops.push(match source_kind {
            StripKind::Track => GraphCommand::SetSendSoloGate {
                track_id: source_native,
                bus_id: bus_native,
                gated: true,
                settled: true,
            },
            StripKind::Bus => GraphCommand::SetBusSendSoloGate {
                source_bus_id: source_native,
                bus_id: bus_native,
                gated: true,
                settled: true,
            },
        });
    }
    if !registry.push_strip_send(track_id, bus_id.to_owned()) {
        return Err(GraphRefusal::UnknownStrip {
            command: "add-send",
            strip_id: track_id.to_owned(),
        });
    }
    Ok(())
}

pub(in crate::commands::graph) fn remove_send(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    bus_id: &str,
) -> Result<(), GraphRefusal> {
    let source = registry
        .strip(track_id)
        .ok_or_else(|| GraphRefusal::UnknownStrip {
            command: "remove-send",
            strip_id: track_id.to_owned(),
        })?;
    if !source.send_bus_ids().iter().any(|id| id == bus_id) {
        return Err(GraphRefusal::NoSend {
            command: "remove-send",
            track_id: track_id.to_owned(),
            bus_id: bus_id.to_owned(),
        });
    }
    let destination = registry
        .strip(bus_id)
        .ok_or_else(|| GraphRefusal::UnknownBus {
            command: "remove-send",
            bus_id: bus_id.to_owned(),
        })?;
    ops.push(match source.kind() {
        StripKind::Track => GraphCommand::RemoveSend {
            track_id: source.native_id(),
            bus_id: destination.native_id(),
        },
        StripKind::Bus => GraphCommand::RemoveBusSend {
            source_bus_id: source.native_id(),
            bus_id: destination.native_id(),
        },
    });
    if !registry.remove_strip_send(track_id, bus_id) {
        return Err(GraphRefusal::UnknownStrip {
            command: "remove-send",
            strip_id: track_id.to_owned(),
        });
    }
    Ok(())
}
