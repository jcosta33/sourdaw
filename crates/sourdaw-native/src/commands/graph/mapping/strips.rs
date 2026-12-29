use super::super::device::{insert_device_op, map_device, MapEnv};
use super::super::registry::{
    touch, DeviceEntry, GraphRegistry, StripEntry, StripKind, StripOutput,
};
use super::super::wire::{DevicePayload, StripStatePayload};
use super::units::{fader_gain, finite, immediate_write, pan_position, push_automation};
use super::MappingContext;
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{
    AutomationTarget, ChainEntry, InitialStripGates, TimelineBus, TimelineTrack, MAX_BUS_DEVICES,
    MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS, MAX_TRACK_DEVICES,
};
use std::sync::Arc;

pub(in crate::commands::graph) fn create_track_strip(
    ctx: MappingContext<'_>,
    track_id: &String,
    state: &StripStatePayload,
    devices: &Vec<DevicePayload>,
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
    if registry.strips.contains_key(track_id) {
        return Err(GraphRefusal::StripExists {
            command: "create-track-strip",
            strip_id: track_id.clone(),
        });
    }
    if registry.track_count == MAX_TIMELINE_TRACKS {
        return Err(GraphRefusal::TrackCapacity);
    }
    let vca_entry =
        match &state.vca_id {
            Some(vca_id) => Some(registry.vcas.get(vca_id).cloned().ok_or_else(|| {
                GraphRefusal::UnknownVca {
                    command: "create-track-strip",
                    vca_id: vca_id.clone(),
                }
            })?),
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
            },
        ),
    ));
    if let Some(vca_entry) = &vca_entry {
        ops.push(GraphCommand::SetTrackVca(
            native_id,
            Some(vca_entry.native_id),
        ));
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
        registry.devices.insert(
            device.id.clone(),
            DeviceEntry {
                native_effect_id: mapped.effect_id,
                strip_id: track_id.clone(),
                origin: mapped.origin,
                scoring_telemetry: mapped.scoring_telemetry,
                fermenter_telemetry: mapped.fermenter_telemetry,
            },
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

    registry.strips.insert(
        track_id.clone(),
        StripEntry {
            native_id,
            kind: StripKind::Track,
            vca_multiplier: vca,
            soloed: state.soloed,
            solo_safe: state.solo_safe,
            vca_id: state.vca_id.clone(),
            contributes_audio: *contributes_audio,
            device_ids: built_device_ids,
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    registry.track_count += 1;
    touch(touched, track_id);
    Ok(())
}

pub(in crate::commands::graph) fn create_bus_strip(
    ctx: MappingContext<'_>,
    bus_id: &String,
    state: &StripStatePayload,
    devices: &Vec<DevicePayload>,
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
    if registry.strips.contains_key(bus_id) {
        return Err(GraphRefusal::StripExists {
            command: "create-bus-strip",
            strip_id: bus_id.clone(),
        });
    }
    if registry.bus_count == MAX_TIMELINE_BUSES {
        return Err(GraphRefusal::BusCapacity);
    }
    let vca_entry =
        match &state.vca_id {
            Some(vca_id) => Some(registry.vcas.get(vca_id).cloned().ok_or_else(|| {
                GraphRefusal::UnknownVca {
                    command: "create-bus-strip",
                    vca_id: vca_id.clone(),
                }
            })?),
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
        },
    )));
    if let Some(vca_entry) = &vca_entry {
        ops.push(GraphCommand::SetBusVca(
            native_id,
            Some(vca_entry.native_id),
        ));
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
        registry.devices.insert(
            device.id.clone(),
            DeviceEntry {
                native_effect_id: mapped.effect_id,
                strip_id: bus_id.clone(),
                origin: mapped.origin,
                scoring_telemetry: mapped.scoring_telemetry,
                fermenter_telemetry: mapped.fermenter_telemetry,
            },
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

    registry.strips.insert(
        bus_id.clone(),
        StripEntry {
            native_id,
            kind: StripKind::Bus,
            vca_multiplier: vca,
            soloed: state.soloed,
            solo_safe: state.solo_safe,
            vca_id: state.vca_id.clone(),
            contributes_audio: *contributes_audio,
            device_ids: built_device_ids,
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    registry.bus_count += 1;
    touch(touched, bus_id);
    Ok(())
}

pub(in crate::commands::graph) fn set_track_input_monitoring(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &String,
    enabled: &bool,
) -> Result<(), GraphRefusal> {
    if !enabled && !registry.strips.contains_key(track_id) {
        return Ok(());
    }
    let strip = registry
        .strips
        .get(track_id)
        .filter(|strip| strip.kind == StripKind::Track && (!enabled || strip.contributes_audio))
        .ok_or_else(|| GraphRefusal::InputMonitorNeedsCarriedTrack {
            track_id: track_id.clone(),
        })?;
    let id = strip.native_id;
    if *enabled {
        registry.input_monitor_tracks.insert(id);
    } else {
        registry.input_monitor_tracks.remove(&id);
    }
    ops.push(GraphCommand::SetTrackInputMonitoring(id, *enabled));
    Ok(())
}

pub(in crate::commands::graph) fn release_track_input_carrier(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &String,
) -> Result<(), GraphRefusal> {
    if let Some(strip) = registry
        .strips
        .get_mut(track_id)
        .filter(|strip| strip.kind == StripKind::Track)
    {
        registry.input_monitor_tracks.remove(&strip.native_id);
        ops.push(GraphCommand::ReleaseTrackInputCarrier(strip.native_id));
        strip.contributes_audio = false;
    }
    Ok(())
}
