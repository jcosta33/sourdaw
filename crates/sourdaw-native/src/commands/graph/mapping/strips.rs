use super::super::device::{insert_device_op, map_device, MapEnv};
use super::super::registry::{touch, DeviceEntry, GraphRegistry, StripEntry, StripKind};
use super::super::wire::{DevicePayload, StripStatePayload};
use super::units::{fader_gain, finite, immediate_write, pan_position, push_automation};
use super::MappingContext;
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{
    AutomationTarget, ChainEntry, InitialStripGates, TimelineBus, TimelineTrack, MAX_BUS_DEVICES,
    MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS, MAX_TRACK_DEVICES,
};

pub(in crate::commands::graph) fn create_track_strip(
    ctx: MappingContext<'_>,
    track_id: &str,
    state: &StripStatePayload,
    devices: &[DevicePayload],
    honor_muted: &bool,
    contributes_audio: &bool,
    bypass_pan_law: &bool,
) -> Result<(), GraphRefusal> {
    let MappingContext {
        registry,
        sample_rate,
        hosted,
        attached_crumbs,
        levain_banks,
        ops,
        budgets,
        touched,
        ..
    } = ctx;
    if registry.has_strip(track_id) {
        return Err(GraphRefusal::StripExists {
            command: "create-track-strip",
            strip_id: track_id.to_owned(),
        });
    }
    if registry.track_count() == MAX_TIMELINE_TRACKS {
        return Err(GraphRefusal::TrackCapacity);
    }
    let vca_native_id = match &state.vca_id {
        Some(vca_id) => Some(
            registry
                .vca(vca_id)
                .ok_or_else(|| GraphRefusal::UnknownVca {
                    command: "create-track-strip",
                    vca_id: vca_id.clone(),
                })?
                .native_id(),
        ),
        None => None,
    };
    let vca = finite(state.vca_multiplier, "vcaMultiplier")? as f32;
    if vca < 0.0 {
        return Err(GraphRefusal::NegativeVcaMultiplier {
            command: "create-track-strip",
        });
    }
    let gain = fader_gain(state.gain, vca)?;
    let pan = pan_position(state.pan)?;
    let native_id = registry.allocate_node_id();
    let initial_muted = *honor_muted && state.muted;

    ops.push(GraphCommand::AddTrack(
        TimelineTrack::new_with_initial_gates(
            native_id,
            InitialStripGates {
                muted: initial_muted,
                solo_gated: state.solo_gated,
                solo_gate_authoritative: state.solo_gate_authoritative,
                direct_output_muted: state.direct_output_muted,
            },
        ),
    ));
    if *bypass_pan_law {
        ops.push(GraphCommand::SetTrackPanLawBypass(native_id, true));
    }
    if let Some(vca_native_id) = vca_native_id {
        ops.push(GraphCommand::SetTrackVca(native_id, Some(vca_native_id)));
    }
    if state.soloed {
        ops.push(GraphCommand::SetTrackSolo(native_id, true));
    }
    if state.solo_safe {
        ops.push(GraphCommand::SetTrackSoloSafe(native_id, true));
    }
    push_automation(
        AutomationTarget::TrackGain(native_id),
        immediate_write(gain),
        budgets,
        ops,
    )?;
    if pan != 0.0 {
        push_automation(
            AutomationTarget::TrackPan(native_id),
            immediate_write(pan),
            budgets,
            ops,
        )?;
    }

    let mut built_device_ids = Vec::new();
    let mut chain_index = 0usize;
    for device in devices {
        let Some(mapped) = map_device(
            device,
            registry,
            *contributes_audio,
            MapEnv {
                sample_rate,
                hosted: &mut *hosted,
                attached_crumbs: &mut *attached_crumbs,
                levain_banks: &mut *levain_banks,
                ops: &mut *ops,
            },
        )?
        else {
            continue;
        };
        ops.push(insert_device_op(
            StripKind::Track,
            native_id,
            ChainEntry {
                effect_id: mapped.effect_id,
                kind: mapped.chain_kind,
            },
            chain_index,
        ));
        registry.insert_device(
            device.id.clone(),
            DeviceEntry::new(
                mapped.effect_id,
                track_id.to_owned(),
                mapped.origin,
                mapped.scoring_telemetry,
                mapped.fermenter_telemetry,
            ),
        );
        built_device_ids.push(device.id.clone());
        chain_index += 1;
    }
    if chain_index > MAX_TRACK_DEVICES {
        return Err(GraphRefusal::ChainExceeds {
            command: "create-track-strip",
            max: MAX_TRACK_DEVICES,
        });
    }

    registry.insert_strip(
        track_id.to_owned(),
        StripEntry::new(
            native_id,
            StripKind::Track,
            vca,
            state.soloed,
            state.solo_safe,
            state.vca_id.clone(),
            *contributes_audio,
        )
        .with_device_ids(built_device_ids),
    );
    touch(touched, track_id);
    Ok(())
}

pub(in crate::commands::graph) fn create_bus_strip(
    ctx: MappingContext<'_>,
    bus_id: &str,
    state: &StripStatePayload,
    devices: &[DevicePayload],
    honor_muted: &bool,
    contributes_audio: &bool,
) -> Result<(), GraphRefusal> {
    let MappingContext {
        registry,
        sample_rate,
        hosted,
        attached_crumbs,
        levain_banks,
        ops,
        budgets,
        touched,
        ..
    } = ctx;
    if registry.has_strip(bus_id) {
        return Err(GraphRefusal::StripExists {
            command: "create-bus-strip",
            strip_id: bus_id.to_owned(),
        });
    }
    if registry.bus_count() == MAX_TIMELINE_BUSES {
        return Err(GraphRefusal::BusCapacity);
    }
    let vca_native_id = match &state.vca_id {
        Some(vca_id) => Some(
            registry
                .vca(vca_id)
                .ok_or_else(|| GraphRefusal::UnknownVca {
                    command: "create-bus-strip",
                    vca_id: vca_id.clone(),
                })?
                .native_id(),
        ),
        None => None,
    };
    let vca = finite(state.vca_multiplier, "vcaMultiplier")? as f32;
    if vca < 0.0 {
        return Err(GraphRefusal::NegativeVcaMultiplier {
            command: "create-bus-strip",
        });
    }
    let gain = fader_gain(state.gain, vca)?;
    let pan = pan_position(state.pan)?;
    let native_id = registry.allocate_node_id();
    let initial_muted = *honor_muted && state.muted;

    ops.push(GraphCommand::AddBus(TimelineBus::new_with_initial_gates(
        native_id,
        InitialStripGates {
            muted: initial_muted,
            solo_gated: state.solo_gated,
            solo_gate_authoritative: state.solo_gate_authoritative,
            direct_output_muted: state.direct_output_muted,
        },
    )));
    if let Some(vca_native_id) = vca_native_id {
        ops.push(GraphCommand::SetBusVca(native_id, Some(vca_native_id)));
    }
    if state.soloed {
        ops.push(GraphCommand::SetBusSolo(native_id, true));
    }
    if state.solo_safe {
        ops.push(GraphCommand::SetBusSoloSafe(native_id, true));
    }
    push_automation(
        AutomationTarget::BusGain(native_id),
        immediate_write(gain),
        budgets,
        ops,
    )?;
    if pan != 0.0 {
        push_automation(
            AutomationTarget::BusPan(native_id),
            immediate_write(pan),
            budgets,
            ops,
        )?;
    }

    let mut built_device_ids = Vec::new();
    let mut chain_index = 0usize;
    for device in devices {
        let Some(mapped) = map_device(
            device,
            registry,
            *contributes_audio,
            MapEnv {
                sample_rate,
                hosted: &mut *hosted,
                attached_crumbs: &mut *attached_crumbs,
                levain_banks: &mut *levain_banks,
                ops: &mut *ops,
            },
        )?
        else {
            continue;
        };
        ops.push(insert_device_op(
            StripKind::Bus,
            native_id,
            ChainEntry {
                effect_id: mapped.effect_id,
                kind: mapped.chain_kind,
            },
            chain_index,
        ));
        registry.insert_device(
            device.id.clone(),
            DeviceEntry::new(
                mapped.effect_id,
                bus_id.to_owned(),
                mapped.origin,
                mapped.scoring_telemetry,
                mapped.fermenter_telemetry,
            ),
        );
        built_device_ids.push(device.id.clone());
        chain_index += 1;
    }
    if chain_index > MAX_BUS_DEVICES {
        return Err(GraphRefusal::ChainExceeds {
            command: "create-bus-strip",
            max: MAX_BUS_DEVICES,
        });
    }

    registry.insert_strip(
        bus_id.to_owned(),
        StripEntry::new(
            native_id,
            StripKind::Bus,
            vca,
            state.soloed,
            state.solo_safe,
            state.vca_id.clone(),
            *contributes_audio,
        )
        .with_device_ids(built_device_ids),
    );
    touch(touched, bus_id);
    Ok(())
}

pub(in crate::commands::graph) fn set_track_input_monitoring(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    enabled: &bool,
) -> Result<(), GraphRefusal> {
    if !enabled && !registry.has_strip(track_id) {
        return Ok(());
    }
    let strip = registry
        .strip(track_id)
        .filter(|strip| strip.kind() == StripKind::Track && (!enabled || strip.contributes_audio()))
        .ok_or_else(|| GraphRefusal::InputMonitorNeedsCarriedTrack {
            track_id: track_id.to_owned(),
        })?;
    let id = strip.native_id();
    registry.set_input_monitor(id, *enabled);
    ops.push(GraphCommand::SetTrackInputMonitoring(id, *enabled));
    Ok(())
}

pub(in crate::commands::graph) fn release_track_input_carrier(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
) -> Result<(), GraphRefusal> {
    if let Some(strip) = registry
        .strip(track_id)
        .filter(|strip| strip.kind() == StripKind::Track)
    {
        let native_id = strip.native_id();
        registry.set_input_monitor(native_id, false);
        ops.push(GraphCommand::ReleaseTrackInputCarrier(native_id));
        registry.set_track_contributes_audio(track_id, false);
    }
    Ok(())
}
