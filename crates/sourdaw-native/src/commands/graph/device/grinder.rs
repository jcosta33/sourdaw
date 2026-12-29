use super::super::ledger::QueueBudgets;
use super::super::mapping::MappedBatch;
use super::super::registry::{GraphRegistry, GrinderModelReceipt, NativeGrinderEntry};
use super::super::wire::{
    DevicePayload, GraphBatchPayload, GraphCommandPayload, MAX_BATCH_COMMANDS,
};
use super::params::{addressed_parameter_name, builtin_named_parameter, name_ordered_keys};
use crate::commands::graph_refusals::{GraphRefusal, ValueRefusal};
use daw_dsp::grinder::nam::native_admission::{
    next_native_nam_request, NativeNamPlan, NativeNamReservation, NativeNamTarget,
    NativeNamTransaction, NativePreparedNam,
};
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use daw_engine::timeline::{BuiltinParamName, DeviceParam};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;

/// Includes the maximum thirty capture weights and every fixed Grinder control.
pub(in crate::commands) const MAX_GRINDER_PRESET_PARAMETERS: usize = 148;

pub(in crate::commands::graph) struct NativeGrinderInput<'a> {
    pub(in crate::commands::graph) strip: &'a str,
    pub(in crate::commands::graph) device: &'a str,
    pub(in crate::commands::graph) request: &'a str,
    pub(in crate::commands::graph) text: Option<&'a str>,
    pub(in crate::commands::graph) initial: bool,
}

pub(in crate::commands::graph) fn command_has_native_model(command: &GraphCommandPayload) -> bool {
    match command {
        GraphCommandPayload::SetGrinderModel { .. } => true,
        GraphCommandPayload::CreateTrackStrip { devices, .. }
        | GraphCommandPayload::CreateBusStrip { devices, .. } => {
            devices.iter().any(|d| d.grinder_model.is_some())
        }
        GraphCommandPayload::InsertDevice { device, .. } => device.grinder_model.is_some(),
        _ => false,
    }
}

pub(in crate::commands::graph) fn push_native_grinder_input<'a>(
    inputs: &mut Vec<NativeGrinderInput<'a>>,
    input: NativeGrinderInput<'a>,
) -> Result<(), GraphRefusal> {
    if input.request.is_empty()
        || input.request.len() > 128
        || input.device.is_empty()
        || input.device.len() > 128
        || input.strip.is_empty()
        || input.strip.len() > 128
        || input.text.is_some_and(|text| text.len() > 1_048_576)
    {
        return Err(GraphRefusal::NamPayloadLimit);
    }
    if inputs.len() >= 16 || inputs.iter().any(|old| old.device == input.device) {
        return Err(GraphRefusal::NamTooManyRequests);
    }
    inputs.push(input);
    Ok(())
}

pub(in crate::commands::graph) fn push_initial_grinder_input<'a>(
    inputs: &mut Vec<NativeGrinderInput<'a>>,
    strip: &'a str,
    device: &'a DevicePayload,
) -> Result<(), GraphRefusal> {
    let Some(model) = &device.grinder_model else {
        return Ok(());
    };
    if device.device_type != "grinder"
        || device.external_instance_id.is_some()
        || device.external_plugin_id.is_some()
    {
        return Err(GraphRefusal::NamRequiresPlainGrinder);
    }
    push_native_grinder_input(
        inputs,
        NativeGrinderInput {
            strip,
            device: &device.id,
            request: &model.request_id,
            text: Some(&model.model_json),
            initial: true,
        },
    )
}

pub(in crate::commands::graph) fn native_grinder_inputs(
    batch: &GraphBatchPayload,
) -> Result<Vec<NativeGrinderInput<'_>>, GraphRefusal> {
    if batch.commands.len() > MAX_BATCH_COMMANDS {
        return Err(GraphRefusal::BatchTooLarge {
            commands: batch.commands.len(),
        });
    }
    let mut inputs = Vec::with_capacity(16);
    for command in &batch.commands {
        match command {
            GraphCommandPayload::CreateTrackStrip {
                track_id: strip,
                devices,
                ..
            }
            | GraphCommandPayload::CreateBusStrip {
                bus_id: strip,
                devices,
                ..
            } => {
                for device in devices {
                    push_initial_grinder_input(&mut inputs, strip, device)?;
                }
            }
            GraphCommandPayload::InsertDevice {
                track_id, device, ..
            } => push_initial_grinder_input(&mut inputs, track_id, device)?,
            GraphCommandPayload::SetGrinderModel {
                track_id,
                device_id,
                request_id,
                model_json,
                ..
            } => push_native_grinder_input(
                &mut inputs,
                NativeGrinderInput {
                    strip: track_id,
                    device: device_id,
                    request: request_id,
                    text: model_json.as_deref(),
                    initial: false,
                },
            )?,
            _ => (),
        }
    }
    let bytes = inputs
        .iter()
        .try_fold(0usize, |sum, input| {
            sum.checked_add(input.text.map_or(0, str::len))
        })
        .ok_or(GraphRefusal::NamByteSumOverflow)?;
    if bytes > 8 * 1_048_576 {
        return Err(GraphRefusal::NamTransactionByteLimit);
    }
    Ok(inputs)
}

/// All network constructors and prewarm run here, after releasing every
/// registry/engine/sample/bank guard. The caller revalidates before any send.
pub(in crate::commands::graph) fn prepare_native_grinders(
    inputs: &[NativeGrinderInput<'_>],
    plans: &[Option<NativeNamPlan>],
    transaction: &NativeNamTransaction,
    mapped: &mut MappedBatch,
    working: &mut GraphRegistry,
    engine_id: u64,
    sample_rate: f32,
) -> Result<Vec<GrinderModelReceipt>, GraphRefusal> {
    let mut reservations = Vec::with_capacity(inputs.len());
    let mut metadata = Vec::with_capacity(inputs.len());
    for (input, plan) in inputs.iter().zip(plans) {
        let device = working
            .devices
            .get(input.device)
            .ok_or(GraphRefusal::NamTargetMissing)?;
        if device.strip_id != input.strip || device.builtin() != Some(BuiltinEffectType::Grinder) {
            return Err(GraphRefusal::NamTargetGenerationMismatch);
        }
        let (authority, request, applied) = if input.initial {
            let request = next_native_nam_request()?;
            (Arc::new(AtomicU64::new(request)), request, None)
        } else {
            let command = mapped
                .ops
                .iter()
                .find_map(|op| match op {
                    GraphCommand::SetGrinderModel { effect_id, update }
                        if *effect_id == device.native_effect_id =>
                    {
                        Some(&update.admission)
                    }
                    _ => None,
                })
                .ok_or(GraphRefusal::NamRequestCommandAbsent)?;
            (
                Arc::clone(&command.authority),
                command.request,
                Some(Arc::clone(&command.applied)),
            )
        };
        if let Some(plan) = plan {
            if plan.sample_rate() != sample_rate as u64 {
                return Err(GraphRefusal::NamSampleRateMismatch);
            }
            reservations.push(NativeNamReservation {
                plan: plan.clone(),
                target: NativeNamTarget {
                    engine: engine_id,
                    effect: device.native_effect_id,
                },
                authority: Arc::clone(&authority),
                request,
            });
        }
        metadata.push((device.native_effect_id, authority, request, applied));
    }
    // Reserve the whole atomic transaction before the first parser/constructor.
    let mut leases = transaction.reserve(&reservations)?.into_iter();
    let mut receipts = Vec::with_capacity(inputs.len());
    for ((input, plan), (effect, authority, request, applied)) in
        inputs.iter().zip(plans).zip(metadata)
    {
        let mut hash = [0u8; 32];
        let mut witness = None;
        let prepared = match (input.text, plan) {
            (Some(text), Some(plan)) => {
                hash.copy_from_slice(&Sha256::digest(text.as_bytes()));
                let lease = leases.next().ok_or(GraphRefusal::NamReservationAbsent)?;
                witness = Some(Arc::downgrade(&lease));
                Some(NativePreparedNam::build(text, plan, lease, hash)?)
            }
            (None, None) => None,
            _ => return Err(GraphRefusal::NamPlanAbsent),
        };
        if input.initial {
            let body = mapped
                .ops
                .iter_mut()
                .find_map(|op| match op {
                    GraphCommand::AddDetachedEffect(id, PluginCore::Grinder(body), _)
                        if *id == effect =>
                    {
                        Some(body)
                    }
                    _ => None,
                })
                .ok_or(GraphRefusal::NamInitialBodyAbsent)?;
            drop(body.swap_native_model(prepared));
        } else {
            let command = mapped
                .ops
                .iter_mut()
                .find_map(|op| match op {
                    GraphCommand::SetGrinderModel { effect_id, update } if *effect_id == effect => {
                        Some(&mut update.admission)
                    }
                    _ => None,
                })
                .ok_or(GraphRefusal::NamReplacementCommandAbsent)?;
            command.model = prepared;
        }
        let receipt = GrinderModelReceipt {
            track_id: input.strip.into(),
            device_id: input.device.into(),
            engine_id: engine_id.to_string(),
            target_generation: effect.to_string(),
            request_id: input.request.into(),
            content_hash: hash.iter().map(|byte| format!("{byte:02x}")).collect(),
        };
        working.grinder_models.insert(
            input.device.into(),
            NativeGrinderEntry {
                effect,
                authority,
                request,
                lease: witness,
                applied,
                receipt: receipt.clone(),
            },
        );
        receipts.push(receipt);
    }
    if working.grinder_models.len() > 64 {
        return Err(GraphRefusal::NamReceiptMetadataLimit);
    }
    Ok(receipts)
}

pub(in crate::commands::graph) const GRINDER_PRESET_PARAMETERS: &[&str] = &[
    "gain",
    "bass",
    "mid",
    "treble",
    "presence",
    "resonance",
    "master",
    "inputGain",
    "outputGain",
    "transformerDrive",
    "negFeedback",
    "inputImpedance",
    "inputMode",
    "gateEnabled",
    "gateThreshold",
    "gateAttack",
    "gateRelease",
    "channel",
    "bright",
    "fat",
    "tubeBias",
    "tubeAge",
    "millerCapacitance",
    "gridConduction",
    "couplingCapCharge",
    "ampModel",
    "toneStackType",
    "brightCap",
    "powerTubeType",
    "rectifierType",
    "sagAmount",
    "sagRecovery",
    "powerAmpBias",
    "transformerHysteresis",
    "transformerLfSaturation",
    "cabType",
    "routingMode",
    "cabIrSlot",
    "cabEnabled",
    "micBlend",
    "roomAmount",
    "cabResonanceFreq",
    "cabResonanceQ",
    "cabDamping",
    "cabOpenBack",
    "coneBreakup",
    "backEmf",
    "outputMix",
    "cleanBlend",
    "limiterEnabled",
    "limiterThreshold",
    "bypass",
    "engineMode",
    "neuralEnabled",
    "neuralPlacement",
    "neuralMix",
    "neuralTier",
    "neuralCpuBudget",
    "neuralModelMode",
    "neuralModelSlot",
    "neuralCustomTier",
    "neuralCustomInputDrive",
    "neuralCustomAsymmetry",
    "neuralCustomOutputTrim",
    "neuralCustomContourMix",
    "neuralCustomLstmBias",
];

pub(in crate::commands::graph) const GRINDER_PRESET_DEFAULTS: &[&str] = &[
    "gateAttack",
    "gateRelease",
    "transformerDrive",
    "transformerHysteresis",
    "transformerLfSaturation",
    "couplingCapCharge",
];

pub(in crate::commands::graph) fn is_grinder_preset_parameter(name: &str) -> bool {
    if let Some(weight) = name.strip_prefix("neuralCustomConvWeight") {
        return matches!(weight.as_bytes(), [b'0'..=b'9', b'_', b'0'..=b'2']);
    }
    if let Some(mic) = name
        .strip_prefix("mic1")
        .or_else(|| name.strip_prefix("mic2"))
    {
        return matches!(
            mic,
            "Enabled" | "PositionX" | "PositionY" | "Distance" | "Gain"
        );
    }
    if let Some(pedal) = name
        .strip_prefix("pre")
        .or_else(|| name.strip_prefix("post"))
    {
        if let Some(rest) = pedal.strip_prefix("Compressor") {
            return matches!(
                rest,
                "Enabled" | "Threshold" | "Ratio" | "Attack" | "Release" | "Order"
            );
        }
        if let Some(rest) = pedal
            .strip_prefix("Overdrive")
            .or_else(|| pedal.strip_prefix("Distortion"))
        {
            return matches!(rest, "Enabled" | "Drive" | "Tone" | "Level" | "Order");
        }
        if let Some(rest) = pedal.strip_prefix("Fuzz") {
            return matches!(rest, "Enabled" | "Fuzz" | "Tone" | "Level" | "Order");
        }
    }
    GRINDER_PRESET_PARAMETERS.contains(&name)
}

pub(in crate::commands::graph) fn admit_grinder_preset_parameters(
    values: &HashMap<String, f64>,
    reset_parameter_ids: &[String],
    device_id: &str,
    budgets: &mut QueueBudgets,
) -> Result<Box<[BuiltinParamName]>, GraphRefusal> {
    if values.len() > MAX_GRINDER_PRESET_PARAMETERS {
        return Err(GraphRefusal::GrinderPresetParameterCeiling {
            parameters: values.len(),
        });
    }
    if reset_parameter_ids.len() > GRINDER_PRESET_DEFAULTS.len() {
        return Err(GraphRefusal::GrinderPresetInvalidDefaults);
    }
    let mut resets = Vec::with_capacity(reset_parameter_ids.len());
    for (index, name) in reset_parameter_ids.iter().enumerate() {
        if !GRINDER_PRESET_DEFAULTS.contains(&name.as_str())
            || reset_parameter_ids[..index].contains(name)
        {
            return Err(GraphRefusal::GrinderPresetInvalidDefaults);
        }
        if !values.contains_key(name) {
            resets.push(builtin_named_parameter(name, device_id)?);
        }
    }

    let parameters = values.len() + resets.len();
    if parameters > MAX_GRINDER_PRESET_PARAMETERS {
        return Err(GraphRefusal::GrinderPresetParameterCeiling { parameters });
    }
    budgets
        .charge_immediate_device_parameter_batch(parameters)
        .map_err(|reason| GraphRefusal::with_command("set-grinder-model", reason))?;
    for name in name_ordered_keys(values) {
        if !is_grinder_preset_parameter(name) {
            return Err(GraphRefusal::GrinderPresetUnknownParameter {
                parameter_id: name.into(),
            });
        }
        if !(values[name] as f32).is_finite() {
            return Err(ValueRefusal::NotFinite {
                what: format!("set-grinder-model preset parameter '{name}' at engine precision"),
            }
            .into());
        }
    }
    Ok(resets.into_boxed_slice())
}

pub(in crate::commands::graph) fn grinder_preset_parameter_phase(param: &DeviceParam) -> u8 {
    match addressed_parameter_name(param) {
        Some("neuralModelMode") => 2,
        Some("neuralModelSlot") => 3,
        Some(name) if name.starts_with("neuralCustom") => 1,
        _ => 0,
    }
}
