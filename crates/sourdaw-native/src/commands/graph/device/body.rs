use super::super::wire::DevicePayload;
use super::params::{
    builtin_named_parameter, builtin_parameter, proof_parameter_writes, resolved_param_writes,
    stock_eq_parameter, stock_filter_parameter, stock_gain_parameter, stock_modulation_parameter,
    stock_scalar_parameter,
};
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::levain::LevainBankStore;
use daw_engine::scheduler::{BuiltinEffectType, PluginCore, StockBitcrusherBody, StockDelayBody};
use daw_engine::timeline::DeviceParam;

/// The built-in body the scheduler can build for this device, or why it has
/// none.
///
/// Both answers are the same fact — nothing native to install — and they are
/// stated together so they reach the one degradation law that governs it. An
/// externally hosted plugin with no engine-owned instance belongs here rather
/// than in a refusal of its own: it sounds where it already sounds, on the web
/// path, and a strip mirroring the session's routing has no more to add for it
/// than it does for a WASM device. Refusing it instead would refuse the whole
/// batch, which in practice means every project that holds a plugin — most of
/// them.
///
/// A device whose `externalInstanceId` the engine *does* own never reaches here:
/// [`map_device`] splices it by that instance's effect id, and a lookup miss
/// there carries its own reason naming the instance. A Crumbs device never
/// reaches here either, for the same shape of reason: the sampler is an
/// engine-owned instance the mapper splices rather than a body it builds, so
/// [`map_device`] answers it ahead of this.
pub(in crate::commands::graph) fn native_body(
    device: &DevicePayload,
) -> Result<BuiltinEffectType, GraphRefusal> {
    if device.external_instance_id.is_some() || device.external_plugin_id.is_some() {
        return Err(GraphRefusal::ExternalPluginUnbound {
            device_id: device.id.clone(),
        });
    }
    builtin_device_type(&device.device_type).ok_or_else(|| GraphRefusal::NoNativeRealisation {
        device_id: device.id.clone(),
        device_type: device.device_type.clone(),
    })
}

/// The built-in body a project device type names, or `None` when the scheduler
/// has none under that name.
///
/// Resolved through [`BuiltinEffectType::from_name`] rather than a list here,
/// so the vocabulary the engine can build and the vocabulary the mapper admits
/// are one fact. Case-folded because a project's device type is authored on
/// the web side, where the same body is spelled as a display name as often as
/// a key.
pub(in crate::commands::graph) fn builtin_device_type(
    device_type: &str,
) -> Option<BuiltinEffectType> {
    BuiltinEffectType::from_name(&device_type.to_ascii_lowercase())
}

pub(in crate::commands::graph) fn build_builtin_core(
    device: &DevicePayload,
    builtin: BuiltinEffectType,
    sample_rate: f32,
    levain_banks: &mut LevainBankStore,
) -> Result<(PluginCore, Vec<(DeviceParam, f32)>), GraphRefusal> {
    let resolved = match builtin {
        BuiltinEffectType::Fermenter => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::fermenter_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::GrandBoule => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::grand_boule_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Gluten => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::gluten_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Crust => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::crust_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Grinder => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::grinder_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Bacteria => {
            const LINEAR_CROSSOVER_REVISION: &str = "linearCrossoverRevision";
            // Validated above: at most `MAX_BACTERIA_MOD_ASSIGNMENTS` rows,
            // every amount finite. Absent reads as empty, the same "nothing
            // committed yet" reading `device.parameter_values` gets from a
            // bare `HashMap::new()`.
            let assignments: Vec<(u8, u16, f32)> = device
                .mod_assignments
                .as_ref()
                .map(|rows| {
                    rows.iter()
                        .map(|row| (row.source_id, row.target_param, row.amount))
                        .collect()
                })
                .unwrap_or_default();
            let revision = match device.parameter_values.get(LINEAR_CROSSOVER_REVISION) {
                Some(&2.0) => daw_dsp::bacteria::crossover::LinearCrossoverRevision::Corrected,
                _ => daw_dsp::bacteria::crossover::LinearCrossoverRevision::Legacy,
            };
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |mut patch| {
                    patch.retain(|(name, _)| name.as_str() != Some(LINEAR_CROSSOVER_REVISION));
                    (
                        PluginCore::bacteria_with_patch_and_linear_revision(
                            sample_rate,
                            &patch,
                            &assignments,
                            revision,
                        ),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Proof => {
            proof_parameter_writes(&device.parameter_values, true, &device.id).map(|patch| {
                (
                    PluginCore::proof_with_patch(sample_rate, &patch),
                    Vec::new(),
                )
            })
        }
        BuiltinEffectType::DutchOven => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::dutch_oven_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Toaster => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::toaster_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::TransientShaper => resolved_param_writes(device, |key| {
            builtin_parameter(builtin, key, &device.id)?;
            builtin_named_parameter(key, &device.id)
        })
        .and_then(|patch| {
            Ok((
                PluginCore::transient_shaper_with_patch(sample_rate, &patch)
                    .map_err(GraphRefusal::TransientShaper)?,
                Vec::new(),
            ))
        }),
        BuiltinEffectType::StockEq => {
            resolved_param_writes(device, |key| stock_eq_parameter(key, &device.id)).map(|patch| {
                (
                    PluginCore::stock_eq_with_patch(sample_rate, &patch),
                    Vec::new(),
                )
            })
        }
        BuiltinEffectType::StockFilter => {
            resolved_param_writes(device, |key| stock_filter_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::stock_filter_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::StockGain => {
            resolved_param_writes(device, |key| stock_gain_parameter(key, &device.id))
                .map(|patch| (PluginCore::stock_gain_with_patch(&patch), Vec::new()))
        }
        BuiltinEffectType::StockModulation(kind) => {
            resolved_param_writes(device, |key| stock_modulation_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::stock_modulation_with_patch(kind, sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::StockDelay => resolved_param_writes(device, |key| {
            stock_scalar_parameter(StockDelayBody::normalize_parameter, key, &device.id)
        })
        .map(|patch| {
            (
                PluginCore::stock_delay_with_patch(sample_rate, &patch),
                Vec::new(),
            )
        }),
        BuiltinEffectType::StockBitcrusher => resolved_param_writes(device, |key| {
            stock_scalar_parameter(StockBitcrusherBody::normalize_parameter, key, &device.id)
        })
        .map(|patch| (PluginCore::stock_bitcrusher_with_patch(&patch), Vec::new())),
        BuiltinEffectType::Scoring => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::scoring_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        // The one type whose body is not built from its parameters alone. A
        // sampler sounds the bank loaded into its instance and nothing else,
        // and loading one is a sequence of allocations the audio thread may
        // not perform, so the instance is loaded here, on the mapping thread,
        // from the bank the renderer staged through `commands::levain`.
        //
        // A device that names no bank, or names one this process does not hold
        // committed, is refused rather than built: a body with no bank renders
        // digital silence (`PluginCore::builtin`,
        // `crates/daw-engine/src/scheduler.rs`), so splicing one in would put a
        // mute device on the strip and leave the player looking for the fault
        // in their own project. The refusal travels the same door every other
        // unbuildable device takes — audible strips carry the reason back and
        // silent ones drop the device ([`refuse_or_degrade`]) — so a muted or
        // unrouted Levain whose bank never arrived still loads its project.
        BuiltinEffectType::Levain => match device.sample_bank_key.as_deref() {
            None => Err(GraphRefusal::LevainNoBank {
                device_id: device.id.clone(),
            }),
            Some(key) if !levain_banks.is_committed(key) => {
                Err(GraphRefusal::LevainBankUnregistered {
                    device_id: device.id.clone(),
                    bank_key: key.to_string(),
                })
            }
            Some(key) => {
                resolved_param_writes(device, |name| builtin_named_parameter(name, &device.id))
                    .and_then(|patch| {
                        Ok((
                            PluginCore::levain_with_patch(
                                levain_banks
                                    .build_instance(key, sample_rate)
                                    .map_err(GraphRefusal::LevainBank)?,
                                &patch,
                            ),
                            Vec::new(),
                        ))
                    })
            }
        },
        BuiltinEffectType::Knead => {
            resolved_param_writes(device, |key| builtin_parameter(builtin, key, &device.id))
                .and_then(|writes| {
                    let core = PluginCore::builtin(builtin, sample_rate)
                        .map_err(GraphRefusal::TransientShaper)?;
                    Ok((core, writes))
                })
        }
    };
    resolved
}
