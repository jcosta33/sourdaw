use super::super::device::{
    admit_grinder_preset_parameters, bacteria_mod_assignment_route_refusal, builtin_parameter,
    grinder_preset_parameter_phase, immediate_device_parameters, insert_device_op, map_device,
    normalized_builtin_parameter_value, proof_parameter_writes, strip_device_capacity,
    HostedBindingLaw, HostedInstances, MapEnv, MAX_BACTERIA_MOD_ASSIGNMENTS,
};
use super::super::ledger::QueueBudgets;
use super::super::registry::{remove_device_op, touch, DeviceEntry, DeviceOrigin, GraphRegistry};
use super::super::wire::{
    DeviceParameterTargetPayload, DeviceParameterWritePayload, DevicePayload, ModAssignmentPayload,
};
use super::units::{finite, seconds_to_frames};
use super::MappingContext;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::hosted_parameter_touch::HostedTouchPayload;
use daw_dsp::grinder::nam::native_admission::{next_native_nam_request, NativeGrinderModelRequest};
use daw_dsp::proof::parameter_registry::{self as proof_parameters};
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, GrinderModelUpdate};
use daw_engine::timeline::{ChainEntry, DeviceParamTarget};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;

/// Read a hosted plugin's own parameter id off the wire.
///
/// The producer carries the plugin's `u32` id as a string, because a lane id is
/// a string everywhere above this boundary. Nothing here can check that the
/// plugin actually exposes that id — only the plugin resolves its own
/// parameters — so this refuses exactly what is not an id at all: a built-in's
/// name, or a number past `u32`. A stamp built from either would reach the
/// audio thread only to be counted as an unmapped call, and refusing whole is
/// this module's law.
pub(in crate::commands::graph) fn hosted_parameter_id(
    parameter_id: &str,
) -> Result<u32, GraphRefusal> {
    parameter_id
        .parse()
        .map_err(|_| GraphRefusal::NotHostedParameterId {
            parameter_id: parameter_id.to_string(),
        })
}

pub(in crate::commands::graph) fn insert_device(
    ctx: MappingContext<'_>,
    track_id: &str,
    device: &DevicePayload,
    index: &u32,
) -> Result<(), GraphRefusal> {
    let MappingContext {
        registry,
        sample_rate,
        hosted,
        attached_crumbs,
        levain_banks,
        ops,
        touched,
        ..
    } = ctx;
    let strip = registry
        .strip(track_id)
        .ok_or_else(|| GraphRefusal::UnknownStrip {
            command: "insert-device",
            strip_id: track_id.to_owned(),
        })?
        .clone();
    if strip.device_ids().len() == strip_device_capacity(strip.kind()) {
        return Err(GraphRefusal::ChainAtCapacity {
            track_id: track_id.to_owned(),
        });
    }
    // Touched before the degradation branch: a device that cannot
    // build on a non-contributing strip is omitted from the chain,
    // and the strip's report is exactly how that omission is
    // observable — the command never succeeds silently.
    touch(touched, track_id);
    let Some(mapped) = map_device(
        device,
        registry,
        strip.contributes_audio(),
        MapEnv {
            sample_rate,
            hosted: &mut *hosted,
            attached_crumbs: &mut *attached_crumbs,
            levain_banks: &mut *levain_banks,
            ops: &mut *ops,
        },
    )?
    else {
        return Ok(());
    };
    let insert_at = (*index as usize).min(strip.device_ids().len());
    ops.push(insert_device_op(
        strip.kind(),
        strip.native_id(),
        ChainEntry {
            effect_id: mapped.effect_id,
            kind: mapped.chain_kind,
        },
        insert_at,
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
    if !registry.insert_strip_device(track_id, insert_at, &device.id) {
        return Err(GraphRefusal::UnknownStrip {
            command: "insert-device",
            strip_id: track_id.to_owned(),
        });
    }
    Ok(())
}

pub(in crate::commands::graph) fn remove_device(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    budgets: &mut QueueBudgets,
    touched: &mut Vec<String>,
    track_id: &str,
    device_id: &str,
) -> Result<(), GraphRefusal> {
    let strip = registry
        .strip(track_id)
        .ok_or_else(|| GraphRefusal::UnknownStrip {
            command: "remove-device",
            strip_id: track_id.to_owned(),
        })?
        .clone();
    // Touched before the device is even looked up, because the strip
    // report is what the caller resyncs its chain from and it is owed
    // whether or not an entry leaves here.
    touch(touched, track_id);
    let Some(device) = registry.device(device_id).cloned() else {
        // Already absent, which is this command's desired state rather
        // than a fault. Two producers race for the same entry — the
        // live mirror's `remove-device` and the release
        // `unload_plugin` performs before it retires an instance — and
        // whichever arrives second must find the entry gone and still
        // succeed, or an ordinary plugin delete refuses a whole batch.
        return Ok(());
    };
    if device.strip_id() != track_id {
        // A wrong-strip command, not an already-satisfied one: the
        // device exists and this batch is addressing it on a chain it
        // is not on.
        return Err(GraphRefusal::DeviceNotOnStrip {
            command: "remove-device",
            device_id: device_id.to_owned(),
            strip_id: track_id.to_owned(),
        });
    }
    ops.push(remove_device_op(strip.kind(), strip.native_id(), &device));
    registry.remove_device(device_id);
    registry.clear_detector_for_effect(device.native_effect_id());
    registry.clear_clap_aux_return_for_effect(device.native_effect_id());
    // A retirement takes the device's `DeviceParamQueue` with it,
    // pending changes and all, and graph effect ids are never reused
    // (the allocator is monotonic) — so the ledger's window for this
    // effect is exactly gone, not guessed gone. That holds whichever
    // kind of body the device was: a hosted plugin's stamps are charged
    // against the same per-effect window and leave with the same
    // retirement.
    budgets.device_params.remove(&device.native_effect_id());
    if !registry.remove_strip_device(track_id, device_id) {
        return Err(GraphRefusal::UnknownStrip {
            command: "remove-device",
            strip_id: track_id.to_owned(),
        });
    }
    Ok(())
}

pub(in crate::commands::graph) fn hosted_parameter_touch(
    registry: &GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    hosted: &HostedInstances,
    target: &DeviceParameterTargetPayload,
    touch: &HostedTouchPayload,
) -> Result<(), GraphRefusal> {
    let DeviceParameterTargetPayload::DeviceParameter {
        track_id,
        device_id,
        parameter_id,
    } = target;
    let device = registry
        .device(device_id)
        .ok_or_else(|| GraphRefusal::UnknownDevice {
            command: "hosted-parameter-touch",
            device_id: device_id.clone(),
        })?;
    let instance =
        hosted
            .instances
            .get(&touch.instance_id)
            .ok_or(GraphRefusal::HostedTouchUnavailable(
                "The hosted Touch instance is unavailable",
            ))?;
    let parameter_id = hosted_parameter_id(parameter_id)?;
    if hosted.law != HostedBindingLaw::Engine
        || device.origin() != DeviceOrigin::Hosted
        || device.strip_id() != track_id.as_str()
        || device.native_effect_id() != instance.device.engine_plugin_id
        || instance.touch_generation.is_none()
        || (!touch.is_release()
            && (instance.touch_generation != Some(touch.generation)
                || !instance.touch_parameters.contains(&parameter_id)))
    {
        return Err(GraphRefusal::HostedTouchUnavailable(
            "The hosted Touch activation or parameter is stale",
        ));
    }
    ops.push(touch.command(device.native_effect_id(), parameter_id)?);
    Ok(())
}

pub(in crate::commands::graph) fn write_device_parameter(
    registry: &mut GraphRegistry,
    sample_rate: f32,
    ops: &mut Vec<GraphCommand>,
    budgets: &mut QueueBudgets,
    target: &DeviceParameterTargetPayload,
    write: &DeviceParameterWritePayload,
) -> Result<(), GraphRefusal> {
    let DeviceParameterTargetPayload::DeviceParameter {
        track_id,
        device_id,
        parameter_id,
    } = target;
    let device = registry
        .device(device_id)
        .ok_or_else(|| GraphRefusal::UnknownDevice {
            command: "write-device-parameter",
            device_id: device_id.clone(),
        })?;
    if device.strip_id() != track_id.as_str() {
        return Err(GraphRefusal::DeviceNotOnStrip {
            command: "write-device-parameter",
            device_id: device_id.clone(),
            strip_id: track_id.clone(),
        });
    }
    let normalized_proof_step = if device.builtin() == Some(BuiltinEffectType::Proof) {
        let time = match write {
            DeviceParameterWritePayload::Step { time, .. }
            | DeviceParameterWritePayload::Hold { time } => time,
        };
        seconds_to_frames(*time, sample_rate, "write-device-parameter time")?;
        match write {
            DeviceParameterWritePayload::Step { value, time } => {
                let values = HashMap::from([(parameter_id.clone(), *value)]);
                let writes = proof_parameter_writes(&values, false, device_id)?;
                let Some((_, value)) = writes.first() else {
                    return Ok(());
                };
                Some(DeviceParameterWritePayload::Step {
                    value: f64::from(*value),
                    time: *time,
                })
            }
            DeviceParameterWritePayload::Hold { .. } => {
                // Hold has no value to normalize. Metadata and graph bypass
                // have no DSP queue; every other canonical name shares the
                // typed target and cancellation route below.
                if proof_parameters::is_project_metadata(parameter_id) || parameter_id == "bypass" {
                    return Ok(());
                }
                None
            }
        }
    } else {
        None
    };
    let write = normalized_proof_step.as_ref().unwrap_or(write);
    // The address a stamp carries is decided by what the device is, not
    // by the name it was written under: a built-in's parameters are the
    // vocabulary its own body answers to, a spliced Crumbs sampler maps its
    // descriptor parameter names to the slot's numeric parameter ids, and a
    // hosted plugin's are the plugin's own numeric ids, which only the plugin
    // can resolve.
    let param = match device.origin() {
        DeviceOrigin::Hosted => DeviceParamTarget::Hosted {
            id: hosted_parameter_id(parameter_id)?,
        },
        DeviceOrigin::Crumbs => {
            let crumbs_param = daw_dsp::crumbs::types::parse_crumbs_param(parameter_id)
                .ok_or_else(|| GraphRefusal::NoNativeAddress {
                    parameter_id: parameter_id.clone(),
                })?;
            DeviceParamTarget::Hosted {
                id: crate::host::native_bridge::crumbs_param_to_id(crumbs_param),
            }
        }
        DeviceOrigin::Builtin(BuiltinEffectType::StockFilter) if parameter_id == "filter_type" => {
            return Err(GraphRefusal::NoNativeAddress {
                parameter_id: parameter_id.clone(),
            });
        }
        DeviceOrigin::Builtin(builtin) => DeviceParamTarget::Builtin(
            builtin_parameter(builtin, parameter_id, device_id).map_err(|_| {
                GraphRefusal::NoNativeAddress {
                    parameter_id: parameter_id.clone(),
                }
            })?,
        ),
    };
    let effect_id = device.native_effect_id();
    match write {
        DeviceParameterWritePayload::Hold { time } => {
            let at_frame = seconds_to_frames(*time, sample_rate, "write-device-parameter time")?;
            budgets.hold_device_param(effect_id, param, at_frame);
            ops.push(GraphCommand::HoldDeviceParam {
                effect_id,
                param,
                at_frame,
            });
        }
        DeviceParameterWritePayload::Step { value, time } => {
            let at_frame = seconds_to_frames(*time, sample_rate, "write-device-parameter time")?;
            let value = finite(*value, "write-device-parameter value")?;
            let value = normalized_builtin_parameter_value(
                device.builtin(),
                parameter_id,
                device_id,
                value,
            )?;
            budgets
                .charge_device_param(effect_id, param, at_frame)
                .map_err(|reason| GraphRefusal::with_command("write-device-parameter", reason))?;
            ops.push(GraphCommand::AutomateDeviceParam {
                effect_id,
                param,
                value,
                at_frame,
            });
        }
    }
    Ok(())
}

pub(in crate::commands::graph) fn set_grinder_model(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    budgets: &mut QueueBudgets,
    track_id: &str,
    device_id: &str,
    values: &HashMap<String, f64>,
    reset_parameter_ids: &Option<Vec<String>>,
) -> Result<(), GraphRefusal> {
    let device = registry
        .device(device_id)
        .ok_or(GraphRefusal::GrinderModelUnknownDevice)?;
    if device.strip_id() != track_id || device.builtin() != Some(BuiltinEffectType::Grinder) {
        return Err(GraphRefusal::GrinderModelTargetMismatch);
    }
    let effect_id = device.native_effect_id();
    let resets = match reset_parameter_ids {
        Some(ids) => admit_grinder_preset_parameters(values, ids, device_id, budgets)?,
        None => {
            budgets
                .charge_immediate_device_parameters(values.len())
                .map_err(|reason| GraphRefusal::with_command("set-device-parameters", reason))?;
            Box::default()
        }
    };
    let mut parameters =
        immediate_device_parameters(BuiltinEffectType::Grinder, values, device_id)?;
    if reset_parameter_ids.is_some() {
        // Profile controls follow the base neural tier and precede the source selector.
        parameters.sort_by_key(|(param, _)| grinder_preset_parameter_phase(param));
    }
    let request = next_native_nam_request()?;
    ops.push(GraphCommand::SetGrinderModel {
        effect_id,
        update: Box::new(GrinderModelUpdate {
            admission: NativeGrinderModelRequest {
                model: None,
                authority: Arc::new(AtomicU64::new(request)),
                request,
                applied: Arc::new(AtomicBool::new(false)),
            },
            parameters: parameters.into_boxed_slice(),
            reset_parameter_ids: resets,
        }),
    });
    Ok(())
}

pub(in crate::commands::graph) fn set_device_parameters(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    budgets: &mut QueueBudgets,
    track_id: &str,
    device_id: &str,
    values: &HashMap<String, f64>,
) -> Result<(), GraphRefusal> {
    let device = registry
        .device(device_id)
        .ok_or_else(|| GraphRefusal::UnknownDevice {
            command: "set-device-parameters",
            device_id: device_id.to_owned(),
        })?;
    if device.strip_id() != track_id {
        return Err(GraphRefusal::DeviceNotOnStrip {
            command: "set-device-parameters",
            device_id: device_id.to_owned(),
            strip_id: track_id.to_owned(),
        });
    }
    let Some(builtin) = device.builtin() else {
        return Err(GraphRefusal::HostedParametersElsewhere {
            device_id: device_id.to_owned(),
        });
    };
    // Charged against both the per-record ceiling and the running
    // batch total before any key is resolved: a batch admits many
    // such records, and the per-record ceiling alone does not bound
    // how many of them one batch may carry (see
    // `MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH`).
    budgets
        .charge_immediate_device_parameters(values.len())
        .map_err(|reason| GraphRefusal::with_command("set-device-parameters", reason))?;
    let effect_id = device.native_effect_id();
    // No queue charge, unlike the stamped write above: these land on
    // the next drain rather than waiting in the device's
    // `DeviceParamQueue`, so there is no pending window for the ledger
    // to hold open and nothing for the progress echo to release. The
    // command ring is the only capacity they spend, and
    // `EngineHandle::send_graph_batch_with_headroom` sizes it to the
    // batch it is handed, one `SetParam` op per entry up to the
    // ceilings charged above.
    for (param, value) in immediate_device_parameters(builtin, values, device_id)? {
        ops.push(GraphCommand::SetParam(effect_id, param, value));
    }
    Ok(())
}

pub(in crate::commands::graph) fn set_device_bypass(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    track_id: &str,
    device_id: &str,
    bypassed: &bool,
) -> Result<(), GraphRefusal> {
    let device = registry
        .device(device_id)
        .ok_or_else(|| GraphRefusal::UnknownDevice {
            command: "set-device-bypass",
            device_id: device_id.to_owned(),
        })?;
    if device.strip_id() != track_id {
        return Err(GraphRefusal::DeviceNotOnStrip {
            command: "set-device-bypass",
            device_id: device_id.to_owned(),
            strip_id: track_id.to_owned(),
        });
    }
    // The chain-level bypass belongs to the graph for every device
    // whose bypass no other writer owns: the built-ins this registry
    // built, and the Crumbs samplers it splices — `set_crumbs_param`
    // carries a sampler's parameters and nothing else, so the chain is
    // the only writer of its bypass. A hosted plugin's own bypass state
    // is written by the plugin host's ordered control path, and a
    // second live writer here would race that order.
    if device.origin() == DeviceOrigin::Hosted {
        return Err(GraphRefusal::HostedBypassElsewhere {
            device_id: device_id.to_owned(),
        });
    }
    // No budget charge, unlike the stamped write above: a bypass lands
    // on the next drain and waits in no queue, so there is no pending
    // window for the ledger to hold open. Its only capacity is the
    // command ring, which `EngineHandle::send_graph_batch_with_headroom`
    // sizes to the batch it is handed, this arm's one op included.
    ops.push(GraphCommand::SetBypass(
        device.native_effect_id(),
        *bypassed,
    ));
    Ok(())
}

pub(in crate::commands::graph) fn set_device_mod_assignments(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    budgets: &mut QueueBudgets,
    track_id: &str,
    device_id: &str,
    assignments: &[ModAssignmentPayload],
) -> Result<(), GraphRefusal> {
    let device = registry
        .device(device_id)
        .ok_or_else(|| GraphRefusal::UnknownDevice {
            command: "set-device-mod-assignments",
            device_id: device_id.to_owned(),
        })?;
    if device.strip_id() != track_id {
        return Err(GraphRefusal::DeviceNotOnStrip {
            command: "set-device-mod-assignments",
            device_id: device_id.to_owned(),
            strip_id: track_id.to_owned(),
        });
    }
    if device.builtin() != Some(BuiltinEffectType::Bacteria) {
        return Err(GraphRefusal::NotBacteria {
            device_id: device_id.to_owned(),
        });
    }
    if assignments.len() > MAX_BACTERIA_MOD_ASSIGNMENTS {
        return Err(GraphRefusal::ModAssignmentRowCeiling {
            rows: assignments.len(),
        });
    }
    // Validated whole before any op is pushed, the same law
    // `map_device`'s construction-time check enforces: an out-of-range
    // row here would otherwise reach `BacteriaEngine::add_mod_assignment`,
    // which drops it with a bare `return`, leaving the engine holding a
    // partial table under an admitted batch.
    for row in assignments {
        if let Some(reason) = bacteria_mod_assignment_route_refusal(row.source_id, row.target_param)
        {
            return Err(GraphRefusal::with_command(
                "set-device-mod-assignments",
                GraphRefusal::for_device(device_id, reason),
            ));
        }
    }
    // Charged the same way a `SetDeviceParameters` record's keys are:
    // one unit per row plus one for the clear this always issues,
    // before any row is resolved.
    budgets
        .charge_immediate_device_parameters(assignments.len() + 1)
        .map_err(|reason| GraphRefusal::with_command("set-device-mod-assignments", reason))?;
    let effect_id = device.native_effect_id();
    ops.push(GraphCommand::ClearModAssignments(effect_id));
    for row in assignments {
        let amount = finite(row.amount as f64, "set-device-mod-assignments amount")? as f32;
        ops.push(GraphCommand::AddModAssignment {
            effect_id,
            source_id: row.source_id,
            target_param: row.target_param,
            amount,
        });
    }
    Ok(())
}
