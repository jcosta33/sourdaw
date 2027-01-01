use super::super::ledger::QueueBudgets;
use super::super::registry::{GraphRegistry, StripEntry, StripKind, VcaEntry};
use super::super::wire::{ParameterWritePayload, StripParameterTargetPayload};
use super::units::{
    fader_gain, finite, frames_u32, pan_position, push_automation, seconds_to_frames, send_level,
    vca_gain_value,
};
use crate::commands::graph_refusals::{GraphRefusal, ValueRefusal};
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{
    AutomationEvent, AutomationTarget, AutomationWrite, RampShape, TimelineVca, MAX_TIMELINE_VCAS,
};

pub(in crate::commands::graph) fn map_parameter_write(
    target: &StripParameterTargetPayload,
    write: &ParameterWritePayload,
    registry: &GraphRegistry,
    sample_rate: f32,
    budgets: &mut QueueBudgets,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    let strip_for = |strip_id: &String| {
        registry
            .strip(strip_id)
            .ok_or_else(|| GraphRefusal::UnknownStrip {
                command: "write-parameter",
                strip_id: strip_id.clone(),
            })
    };

    // The two gates are strip flags natively, not ramped parameters: only a
    // step is representable, and it lands at the block boundary the command
    // reaches. Anything else must refuse rather than glide a gate.
    let gate_step = |gate: &'static str| -> Result<bool, GraphRefusal> {
        match write {
            ParameterWritePayload::Step { value, .. } => Ok(finite(*value, gate)? < 0.5),
            _ => Err(GraphRefusal::GateWriteShapeUnsupported { gate }),
        }
    };

    type ValueLaw = fn(f64, &StripEntry) -> Result<f32, ValueRefusal>;
    let (strip, automation_target, value_law): (&StripEntry, AutomationTarget, ValueLaw) =
        match target {
            StripParameterTargetPayload::TrackMuteGate { track_id } => {
                let strip = strip_for(track_id)?;
                let closed = gate_step("track-mute-gate")?;
                match strip.kind() {
                    StripKind::Track => {
                        ops.push(GraphCommand::SetTrackMute(strip.native_id(), closed))
                    }
                    StripKind::Bus => ops.push(GraphCommand::SetBusMute(strip.native_id(), closed)),
                }
                return Ok(());
            }
            StripParameterTargetPayload::TrackSoloGate { track_id } => {
                let strip = strip_for(track_id)?;
                let closed = gate_step("track-solo-gate")?;
                match strip.kind() {
                    StripKind::Track => {
                        ops.push(GraphCommand::SetTrackSoloGate(strip.native_id(), closed))
                    }
                    StripKind::Bus => {
                        ops.push(GraphCommand::SetBusSoloGate(strip.native_id(), closed))
                    }
                }
                return Ok(());
            }
            StripParameterTargetPayload::TrackDirectOutputGate { track_id } => {
                let strip = strip_for(track_id)?;
                let closed = gate_step("track-direct-output-gate")?;
                match strip.kind() {
                    StripKind::Track => ops.push(GraphCommand::SetTrackDirectOutputMute(
                        strip.native_id(),
                        closed,
                    )),
                    StripKind::Bus => ops.push(GraphCommand::SetBusDirectOutputMute(
                        strip.native_id(),
                        closed,
                    )),
                }
                return Ok(());
            }
            StripParameterTargetPayload::TrackSendSoloGate { track_id, bus_id } => {
                let strip = strip_for(track_id)?;
                if !strip.send_bus_ids().iter().any(|id| id == bus_id) {
                    return Err(GraphRefusal::NoSend {
                        command: "write-parameter",
                        track_id: track_id.clone(),
                        bus_id: bus_id.clone(),
                    });
                }
                let destination =
                    registry
                        .strip(bus_id)
                        .ok_or_else(|| GraphRefusal::UnknownBus {
                            command: "write-parameter",
                            bus_id: bus_id.clone(),
                        })?;
                let closed = gate_step("track-send-solo-gate")?;
                match strip.kind() {
                    StripKind::Track => ops.push(GraphCommand::SetSendSoloGate {
                        track_id: strip.native_id(),
                        bus_id: destination.native_id(),
                        gated: closed,
                        settled: false,
                    }),
                    StripKind::Bus => ops.push(GraphCommand::SetBusSendSoloGate {
                        source_bus_id: strip.native_id(),
                        bus_id: destination.native_id(),
                        gated: closed,
                        settled: false,
                    }),
                }
                return Ok(());
            }
            StripParameterTargetPayload::TrackFader { track_id } => {
                let strip = strip_for(track_id)?;
                let target = match strip.kind() {
                    StripKind::Track => AutomationTarget::TrackGain(strip.native_id()),
                    StripKind::Bus => AutomationTarget::BusGain(strip.native_id()),
                };
                (strip, target, |value, strip| {
                    fader_gain(value, strip.vca_multiplier())
                })
            }
            StripParameterTargetPayload::TrackPan { track_id } => {
                let strip = strip_for(track_id)?;
                let target = match strip.kind() {
                    StripKind::Track => AutomationTarget::TrackPan(strip.native_id()),
                    StripKind::Bus => AutomationTarget::BusPan(strip.native_id()),
                };
                (strip, target, |value, _| pan_position(value))
            }
            StripParameterTargetPayload::TrackSendLevel { track_id, bus_id } => {
                let strip = strip_for(track_id)?;
                if !strip.send_bus_ids().iter().any(|id| id == bus_id) {
                    return Err(GraphRefusal::NoSend {
                        command: "write-parameter",
                        track_id: track_id.clone(),
                        bus_id: bus_id.clone(),
                    });
                }
                let destination =
                    registry
                        .strip(bus_id)
                        .ok_or_else(|| GraphRefusal::UnknownBus {
                            command: "write-parameter",
                            bus_id: bus_id.clone(),
                        })?;
                let target = match strip.kind() {
                    StripKind::Track => AutomationTarget::TrackSendLevel {
                        track_id: strip.native_id(),
                        bus_id: destination.native_id(),
                    },
                    StripKind::Bus => AutomationTarget::BusSendLevel {
                        source_bus_id: strip.native_id(),
                        bus_id: destination.native_id(),
                    },
                };
                (strip, target, |value, _| send_level(value))
            }
            StripParameterTargetPayload::VcaFader { vca_id } => {
                let vca = registry
                    .vca(vca_id)
                    .ok_or_else(|| GraphRefusal::UnknownVca {
                        command: "write-parameter",
                        vca_id: vca_id.clone(),
                    })?;
                let automation_write = match write {
                    ParameterWritePayload::RampTo {
                        value,
                        start_time,
                        land_time,
                    } => {
                        let start =
                            seconds_to_frames(*start_time, sample_rate, "ramp-to startTime")?;
                        let land = seconds_to_frames(*land_time, sample_rate, "ramp-to landTime")?;
                        if land < start {
                            return Err(GraphRefusal::RampLandsBeforeStart);
                        }
                        AutomationWrite::Replace(AutomationEvent {
                            at_frame: start,
                            duration_frames: frames_u32(land - start, "ramp-to span")?,
                            value: vca_gain_value(*value, "write-parameter")?,
                            shape: RampShape::Linear,
                        })
                    }
                    ParameterWritePayload::Smoothed { .. } => {
                        return Err(GraphRefusal::SmoothedWriteUnsupported);
                    }
                    ParameterWritePayload::Step { value, time } => {
                        AutomationWrite::Append(AutomationEvent {
                            at_frame: seconds_to_frames(*time, sample_rate, "step time")?,
                            duration_frames: 0,
                            value: vca_gain_value(*value, "write-parameter")?,
                            shape: RampShape::Step,
                        })
                    }
                    ParameterWritePayload::Hold { time } => AutomationWrite::Hold {
                        at_frame: seconds_to_frames(*time, sample_rate, "hold time")?,
                    },
                };
                return push_automation(
                    AutomationTarget::VcaGain(vca.native_id()),
                    automation_write,
                    budgets,
                    ops,
                )
                .map_err(|reason| GraphRefusal::with_command("write-parameter", reason));
            }
        };

    let automation_write = match write {
        ParameterWritePayload::RampTo {
            value,
            start_time,
            land_time,
        } => {
            let start = seconds_to_frames(*start_time, sample_rate, "ramp-to startTime")?;
            let land = seconds_to_frames(*land_time, sample_rate, "ramp-to landTime")?;
            if land < start {
                return Err(GraphRefusal::RampLandsBeforeStart);
            }
            AutomationWrite::Replace(AutomationEvent {
                at_frame: start,
                duration_frames: frames_u32(land - start, "ramp-to span")?,
                value: value_law(*value, strip)?,
                shape: RampShape::Linear,
            })
        }
        ParameterWritePayload::Smoothed { .. } => {
            return Err(GraphRefusal::SmoothedWriteUnsupported)
        }
        ParameterWritePayload::Step { value, time } => AutomationWrite::Append(AutomationEvent {
            at_frame: seconds_to_frames(*time, sample_rate, "step time")?,
            duration_frames: 0,
            value: value_law(*value, strip)?,
            shape: RampShape::Step,
        }),
        ParameterWritePayload::Hold { time } => AutomationWrite::Hold {
            at_frame: seconds_to_frames(*time, sample_rate, "hold time")?,
        },
    };

    push_automation(automation_target, automation_write, budgets, ops)
        .map_err(|reason| GraphRefusal::with_command("write-parameter", reason))
}

pub(in crate::commands::graph) fn set_strip_vca_multiplier(
    registry: &mut GraphRegistry,
    track_id: &str,
    multiplier: &f64,
) -> Result<(), GraphRefusal> {
    let value = finite(*multiplier, "set-strip-vca-multiplier multiplier")?;
    if value < 0.0 || value > f32::MAX as f64 {
        return Err(GraphRefusal::VcaMultiplierRange);
    }
    // The following raw fader replay maps through this working value.
    // No callback operation is needed until that replay is admitted.
    if !registry.set_strip_vca_multiplier(track_id, value as f32) {
        return Err(GraphRefusal::UnknownStrip {
            command: "set-strip-vca-multiplier",
            strip_id: track_id.to_owned(),
        });
    }
    Ok(())
}

pub(in crate::commands::graph) fn create_vca_track(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    vca_id: &str,
    gain: &Option<f64>,
    muted: &bool,
    soloed: &bool,
) -> Result<(), GraphRefusal> {
    if registry.has_vca(vca_id) {
        return Err(GraphRefusal::VcaExists {
            command: "create-vca-track",
            vca_id: vca_id.to_owned(),
        });
    }
    if registry.vca_count() == MAX_TIMELINE_VCAS {
        return Err(GraphRefusal::VcaCapacity);
    }
    let initial_gain = match gain {
        Some(value) => vca_gain_value(*value, "create-vca-track")?,
        None => 1.0,
    };
    let native_id = registry.allocate_node_id();
    ops.push(GraphCommand::AddVca(TimelineVca::with_state(
        native_id,
        initial_gain,
        *muted,
        *soloed,
    )));
    registry.insert_vca(vca_id.to_owned(), VcaEntry::new(native_id, *muted, *soloed));
    Ok(())
}

pub(in crate::commands::graph) fn remove_vca_track(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    budgets: &mut QueueBudgets,
    vca_id: &str,
) -> Result<(), GraphRefusal> {
    let Some(native_id) = registry.remove_vca_and_detach(vca_id) else {
        return Err(GraphRefusal::UnknownVca {
            command: "remove-vca-track",
            vca_id: vca_id.to_owned(),
        });
    };
    budgets
        .automation
        .remove(&AutomationTarget::VcaGain(native_id));
    ops.push(GraphCommand::RemoveVca(native_id));
    Ok(())
}

pub(in crate::commands::graph) fn set_vca_multiplier(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    budgets: &mut QueueBudgets,
    vca_id: &str,
    multiplier: &f64,
) -> Result<(), GraphRefusal> {
    let value = vca_gain_value(*multiplier, "set-vca-multiplier")?;
    let vca = registry
        .vca(vca_id)
        .ok_or_else(|| GraphRefusal::UnknownVca {
            command: "set-vca-multiplier",
            vca_id: vca_id.to_owned(),
        })?;
    budgets
        .automation
        .remove(&AutomationTarget::VcaGain(vca.native_id()));
    ops.push(GraphCommand::SetVcaGain(vca.native_id(), value));
    Ok(())
}

pub(in crate::commands::graph) fn set_vca_mute(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    vca_id: &str,
    muted: &bool,
) -> Result<(), GraphRefusal> {
    let Some(native_id) = registry.set_vca_mute(vca_id, *muted) else {
        return Err(GraphRefusal::UnknownVca {
            command: "set-vca-mute",
            vca_id: vca_id.to_owned(),
        });
    };
    ops.push(GraphCommand::SetVcaMute(native_id, *muted));
    Ok(())
}

pub(in crate::commands::graph) fn set_vca_solo(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    vca_id: &str,
    soloed: &bool,
) -> Result<(), GraphRefusal> {
    let Some(native_id) = registry.set_vca_solo(vca_id, *soloed) else {
        return Err(GraphRefusal::UnknownVca {
            command: "set-vca-solo",
            vca_id: vca_id.to_owned(),
        });
    };
    ops.push(GraphCommand::SetVcaSolo(native_id, *soloed));
    Ok(())
}

pub(in crate::commands::graph) fn set_strip_vca_assignment(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    vca_id: &Option<String>,
) -> Result<(), GraphRefusal> {
    let native_vca_id = match vca_id {
        Some(id) => Some(
            registry
                .vca(id)
                .ok_or_else(|| GraphRefusal::UnknownVca {
                    command: "set-strip-vca-assignment",
                    vca_id: id.clone(),
                })?
                .native_id(),
        ),
        None => None,
    };
    let Some((kind, native_id)) = registry.assign_strip_vca(track_id, vca_id.clone()) else {
        return Err(GraphRefusal::UnknownStrip {
            command: "set-strip-vca-assignment",
            strip_id: track_id.to_owned(),
        });
    };
    ops.push(match kind {
        StripKind::Track => GraphCommand::SetTrackVca(native_id, native_vca_id),
        StripKind::Bus => GraphCommand::SetBusVca(native_id, native_vca_id),
    });
    Ok(())
}

pub(in crate::commands::graph) fn set_strip_solo(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    soloed: &bool,
) -> Result<(), GraphRefusal> {
    let Some((kind, native_id)) = registry.set_strip_solo(track_id, *soloed) else {
        return Err(GraphRefusal::UnknownStrip {
            command: "set-strip-solo",
            strip_id: track_id.to_owned(),
        });
    };
    ops.push(match kind {
        StripKind::Track => GraphCommand::SetTrackSolo(native_id, *soloed),
        StripKind::Bus => GraphCommand::SetBusSolo(native_id, *soloed),
    });
    Ok(())
}

pub(in crate::commands::graph) fn set_strip_solo_safe(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    solo_safe: &bool,
) -> Result<(), GraphRefusal> {
    let Some((kind, native_id)) = registry.set_strip_solo_safe(track_id, *solo_safe) else {
        return Err(GraphRefusal::UnknownStrip {
            command: "set-strip-solo-safe",
            strip_id: track_id.to_owned(),
        });
    };
    ops.push(match kind {
        StripKind::Track => GraphCommand::SetTrackSoloSafe(native_id, *solo_safe),
        StripKind::Bus => GraphCommand::SetBusSoloSafe(native_id, *solo_safe),
    });
    Ok(())
}
