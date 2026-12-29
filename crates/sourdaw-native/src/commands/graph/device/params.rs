use super::super::mapping::finite;
use super::super::wire::DevicePayload;
use super::body::builtin_device_type;
use crate::commands::graph_refusals::GraphRefusal;
use daw_dsp::proof::parameter_registry::{
    self as proof_parameters, NativeAdmission, ParameterKind, ParameterRoute,
};
use daw_engine::scheduler::{
    precedence_first, BuiltinEffectType, StockBitcrusherBody, StockDelayBody, StockEqBody,
    StockFilterBody, StockGainBody,
};
use daw_engine::timeline::{BuiltinParamName, DeviceParam};
use std::collections::HashMap;

/// The most modulation-assignment rows one bacteria device's table may carry,
/// at construction ([`DevicePayload::mod_assignments`]) or on the immediate
/// door ([`GraphCommandPayload::SetDeviceModAssignments`]).
///
/// Mirrors `daw_dsp::bacteria::engine::MAX_MOD_ASSIGNMENTS`, restated here
/// rather than made `pub` on that crate for this alone: `daw-dsp` also builds
/// to wasm, and widening its public surface for a constant this crate can
/// otherwise just restate would cost a wasm rebuild and manifest restamp for
/// no behavioural change. The mirror could still drift from the real ceiling
/// unnoticed; `a_bacteria_mod_assignment_table_past_the_mirrored_ceiling_is_refused_by_the_engine_too`
/// proves against the real engine that it does not.
pub(in crate::commands) const MAX_BACTERIA_MOD_ASSIGNMENTS: usize = 64;

/// Modulation sources the bacteria engine's per-sample table addresses.
///
/// Mirrors `daw_dsp::bacteria::engine::MOD_SOURCE_COUNT`, restated here for
/// the same reason [`MAX_BACTERIA_MOD_ASSIGNMENTS`] is: `daw-dsp` also builds
/// to wasm, and widening its public surface for a constant this crate can
/// otherwise just restate would cost a wasm rebuild and manifest restamp for
/// no behavioural change. `BacteriaEngine::add_mod_assignment` drops a row
/// naming a source at or past this ceiling with a bare `return` rather than
/// refusing it, so a door that let one through would admit a batch the engine
/// only partly honours;
/// `a_bacteria_mod_assignment_source_id_past_the_mirrored_ceiling_is_refused_by_the_engine_too`
/// proves this mirror does not drift from the real ceiling unnoticed.
pub(in crate::commands) const BACTERIA_MOD_SOURCE_COUNT: usize = 16;

/// Modulation targets the bacteria engine's per-sample table addresses.
///
/// Mirrors `daw_dsp::bacteria::engine::PARAM_TARGET_COUNT`, restated here for
/// the same reason [`BACTERIA_MOD_SOURCE_COUNT`] is. That constant is itself
/// `BAND_MODULE_BASE + MAX_BANDS * BAND_MODULE_STRIDE` on the engine side —
/// 16 globals plus 6 bands of 16 per-band slots each, 112 in total — an
/// arithmetic this crate has no reason to reproduce beyond the flat count.
/// `a_bacteria_mod_assignment_target_param_past_the_mirrored_ceiling_is_refused_by_the_engine_too`
/// proves this mirror does not drift from the real ceiling unnoticed.
pub(in crate::commands) const BACTERIA_MOD_TARGET_COUNT: usize = 112;

/// Refuses one modulation-assignment row whose `source_id` or `target_param`
/// names no engine source or target, so a validating door catches exactly
/// what `BacteriaEngine::add_mod_assignment`
/// (`crates/daw-dsp/src/bacteria/engine.rs`) would otherwise drop with a bare
/// `return` — the module contract (module docs above, `graph.rs:32-35`)
/// requires the batch refuse rather than let the engine play a partial table.
pub(in crate::commands::graph) fn bacteria_mod_assignment_route_refusal(
    source_id: u8,
    target_param: u16,
) -> Option<GraphRefusal> {
    if source_id as usize >= BACTERIA_MOD_SOURCE_COUNT {
        return Some(GraphRefusal::ModSourceUnknown { source_id });
    }
    if target_param as usize >= BACTERIA_MOD_TARGET_COUNT {
        return Some(GraphRefusal::ModTargetUnknown { target_param });
    }
    None
}

/// Resolve one built-in instrument's parameter key onto the name that
/// instrument answers to.
///
/// The key *is* the name: such a body's patch is a flat record of the
/// instrument's own snake_case names, and the engine keeps no copy of that
/// vocabulary to check one against. So the refusal here is by shape alone — a
/// key shaped unlike one of those names was never one of them, while a
/// well-shaped name the instrument happens not to have is answered by the
/// instrument doing nothing, exactly as it is under the web worklet.
///
/// One function for every such body rather than one per instrument: the shape
/// rule is the whole of the check and it belongs to the carrier
/// ([`BuiltinParamName`]) rather than to any one vocabulary, so the refusal
/// names the device and the key it read and never the instrument, which it has
/// nothing instrument-specific to say about.
pub(in crate::commands::graph) fn builtin_named_parameter(
    key: &str,
    device_id: &str,
) -> Result<BuiltinParamName, GraphRefusal> {
    BuiltinParamName::parse(key).ok_or_else(|| GraphRefusal::NotInstrumentParameterName {
        device_id: device_id.to_string(),
        key: key.to_string(),
    })
}

pub(in crate::commands::graph) fn stock_eq_parameter(
    key: &str,
    device_id: &str,
) -> Result<BuiltinParamName, GraphRefusal> {
    if !StockEqBody::addresses_parameter(key) {
        return Err(GraphRefusal::NoStockEqParameter {
            device_id: device_id.to_string(),
            key: key.to_string(),
        });
    }
    builtin_named_parameter(key, device_id)
}

pub(in crate::commands::graph) fn stock_filter_parameter(
    key: &str,
    device_id: &str,
) -> Result<BuiltinParamName, GraphRefusal> {
    if !StockFilterBody::addresses_parameter(key) {
        return Err(GraphRefusal::NoStockFilterParameter {
            device_id: device_id.to_string(),
            key: key.to_string(),
        });
    }
    builtin_named_parameter(key, device_id)
}

pub(in crate::commands::graph) fn stock_gain_parameter(
    key: &str,
    device_id: &str,
) -> Result<BuiltinParamName, GraphRefusal> {
    if !StockGainBody::addresses_parameter(key) {
        return Err(GraphRefusal::NoStockGainParameter {
            device_id: device_id.to_string(),
            key: key.to_string(),
        });
    }
    builtin_named_parameter(key, device_id)
}

pub(in crate::commands::graph) fn stock_modulation_parameter(
    key: &str,
    device_id: &str,
) -> Result<BuiltinParamName, GraphRefusal> {
    if !matches!(key, "rate_hz" | "depth" | "shape") {
        return Err(GraphRefusal::NoStockModulationParameter {
            device_id: device_id.to_string(),
            key: key.to_string(),
        });
    }
    builtin_named_parameter(key, device_id)
}

pub(in crate::commands::graph) fn stock_scalar_refusal(device_id: &str, key: &str) -> GraphRefusal {
    GraphRefusal::NoStockScalarParameter {
        device_id: device_id.to_string(),
        key: key.to_string(),
    }
}

pub(in crate::commands::graph) fn stock_scalar_parameter(
    normalize: fn(&str, f64) -> Option<f64>,
    key: &str,
    device_id: &str,
) -> Result<BuiltinParamName, GraphRefusal> {
    if normalize(key, 0.0).is_none() {
        return Err(stock_scalar_refusal(device_id, key));
    }
    builtin_named_parameter(key, device_id)
}

pub(in crate::commands::graph) fn normalized_builtin_parameter_value(
    builtin: Option<BuiltinEffectType>,
    key: &str,
    device_id: &str,
    value: f64,
) -> Result<f64, GraphRefusal> {
    match builtin {
        Some(BuiltinEffectType::StockEq) => {
            StockEqBody::clamp_parameter(key, value).ok_or_else(|| {
                GraphRefusal::NoStockEqParameter {
                    device_id: device_id.to_string(),
                    key: key.to_string(),
                }
            })
        }
        Some(BuiltinEffectType::StockFilter) => StockFilterBody::normalize_parameter(key, value)
            .ok_or_else(|| GraphRefusal::NoStockFilterParameter {
                device_id: device_id.to_string(),
                key: key.to_string(),
            }),
        Some(BuiltinEffectType::StockGain) => StockGainBody::clamp_parameter(key, value)
            .ok_or_else(|| GraphRefusal::NoStockGainParameter {
                device_id: device_id.to_string(),
                key: key.to_string(),
            }),
        Some(BuiltinEffectType::StockModulation(kind)) => kind
            .normalize_parameter(key, value)
            .ok_or_else(|| GraphRefusal::NoStockModulationParameter {
                device_id: device_id.to_string(),
                key: key.to_string(),
            }),
        Some(BuiltinEffectType::StockDelay) => StockDelayBody::normalize_parameter(key, value)
            .ok_or_else(|| stock_scalar_refusal(device_id, key)),
        Some(BuiltinEffectType::StockBitcrusher) => {
            StockBitcrusherBody::normalize_parameter(key, value)
                .ok_or_else(|| stock_scalar_refusal(device_id, key))
        }
        Some(BuiltinEffectType::TransientShaper) => Ok(value.clamp(0.0, 2.0)),
        _ => Ok(value),
    }
}

/// The keys of one wire record, in name order.
///
/// A record off the wire is a `HashMap`, and name order is the one order
/// both patch routes share, so one record maps onto one write sequence
/// whichever order the map draws its keys in. The body's own precedence law
/// (`BuiltinEffectType::patch_precedence`) is what leads what it names, over
/// whichever order this returns.
pub(in crate::commands::graph) fn name_ordered_keys(values: &HashMap<String, f64>) -> Vec<&str> {
    let mut keys: Vec<&str> = values.keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys
}

/// One device's whole `parameterValues` record, each key resolved through
/// `resolve` and each value narrowed to the `f32` the engine applies.
///
/// A body's patch is either written into the instance control-side or sent as
/// addressed commands, so what a key resolves to differs; the record is read
/// and the values are checked the same way either side, and one collector is
/// what keeps that one fact. Keys are read in name order
/// ([`name_ordered_keys`]) rather than the `HashMap`'s own draw, and the
/// body's precedence law ([`BuiltinEffectType::patch_precedence`]) then leads
/// the names it defines. Gluten's `vca_type` and `vca_character` both write
/// the VCA's own `vca_k2` (`vca.rs:159-169`); `vca_type` leads the
/// name-ordered remainder, so the explicit Color the patch saves after it
/// wins here as it does on the web host.
pub(in crate::commands::graph) fn resolved_param_writes<T>(
    device: &DevicePayload,
    resolve: impl Fn(&str) -> Result<T, GraphRefusal>,
) -> Result<Vec<(T, f32)>, GraphRefusal> {
    let builtin = builtin_device_type(&device.device_type);
    name_ordered_keys(&device.parameter_values)
        .into_iter()
        .map(|key| {
            let param = resolve(key)?;
            let value = device.parameter_values[key];
            let value = finite(value, "device parameter value")?;
            let value = normalized_builtin_parameter_value(builtin, key, &device.id, value)?;
            Ok((param, value as f32))
        })
        .collect()
}

/// Validate a Proof record before publishing any graph or queue command.
/// Known project/graph metadata is admitted without claiming DSP application.
pub(in crate::commands::graph) fn proof_parameter_writes(
    values: &HashMap<String, f64>,
    record: bool,
    device_id: &str,
) -> Result<Vec<(BuiltinParamName, f32)>, GraphRefusal> {
    let mut resolved = Vec::new();
    let mut order = [None; 5];
    for key in name_ordered_keys(values) {
        let value = finite(values[key], "Proof parameter value")?;
        if proof_parameters::by_name(key).is_some_and(|parameter| {
            parameter.kind != ParameterKind::Continuous && value.fract() != 0.0
        }) {
            return Err(GraphRefusal::FractionalProofParameter {
                device_id: device_id.to_string(),
                key: key.to_string(),
            });
        }
        match proof_parameters::admit_native(key, value as f32, record) {
            Some(NativeAdmission::Apply { parameter, value }) => {
                // Saved records and live writes share product bounds; auxiliary
                // controls retain the bare DSP range.
                let value = if parameter.live
                    && (parameter.kind == ParameterKind::Continuous || parameter.clamp)
                {
                    value.clamp(parameter.live_minimum, parameter.live_maximum)
                } else {
                    value
                };
                if parameter.live
                    && (value < parameter.live_minimum || value > parameter.live_maximum)
                {
                    return Err(GraphRefusal::ProofParameterRefused {
                        device_id: device_id.to_string(),
                        key: key.to_string(),
                    });
                }
                if parameter.route == ParameterRoute::Order {
                    let Some(slot) = key
                        .strip_prefix("chain_order_")
                        .and_then(|slot| slot.parse::<usize>().ok())
                        .and_then(|slot| order.get_mut(slot))
                    else {
                        return Err(GraphRefusal::ProofParameterRefused {
                            device_id: device_id.to_string(),
                            key: key.to_string(),
                        });
                    };
                    *slot = Some(value as u8);
                }
                resolved.push((builtin_named_parameter(key, device_id)?, value));
            }
            Some(_) => {}
            None => {
                return Err(GraphRefusal::ProofParameterRefused {
                    device_id: device_id.to_string(),
                    key: key.to_string(),
                })
            }
        }
    }
    if order.iter().all(Option::is_some) {
        let mut seen = [false; 5];
        for &module in order.iter().flatten() {
            let module = module as usize;
            if seen[module] {
                return Err(GraphRefusal::DuplicateProofModuleOrder {
                    device_id: device_id.to_string(),
                });
            }
            seen[module] = true;
        }
    }
    Ok(resolved)
}

/// Resolve one built-in device's parameter key onto the address the engine
/// routes it by, or refuse by name.
///
/// Which vocabulary applies is decided by the body, not by the name the key
/// was written under: knead answers a closed set of names the engine owns, and
/// the fermenter answers its own. Sounding notes is not what decides it —
/// gluten and crust are inserts and still answer their own names, and so is
/// grinder, spelled in its own camelCase rather than the others' snake_case,
/// and so is bacteria, which spells camelCase too and prefixes most of it with
/// the band a name aims at (`band0_filterCutoff`), and so is proof, whose
/// snake_case names carry the stage they route to as a prefix (`lim_ceiling`)
/// and spell the module order as five indexed keys, and so is dutch-oven,
/// whose snake_case names are a union across the engines an `algorithm` write
/// selects between, and so is levain, which folds a mic position's index into
/// its snake_case names (`mic_0_volume`) and leaves the engine to parse it back
/// out — because the vocabulary belongs to the DSP the body hosts
/// rather than to the kind of device it is, the case it spells its names in,
/// or the addressing it folds into them.
pub(in crate::commands::graph) fn builtin_parameter(
    builtin: BuiltinEffectType,
    key: &str,
    device_id: &str,
) -> Result<DeviceParam, GraphRefusal> {
    match builtin {
        BuiltinEffectType::Proof => {
            if proof_parameters::by_name(key).is_none() {
                return Err(GraphRefusal::NoProofParameter {
                    device_id: device_id.to_string(),
                    key: key.to_string(),
                });
            }
            builtin_named_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::TransientShaper => {
            if !matches!(key, "attackGain" | "sustainGain") {
                return Err(GraphRefusal::NoTransientShaperParameter {
                    device_id: device_id.to_string(),
                    key: key.to_string(),
                });
            }
            builtin_named_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockEq => {
            stock_eq_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockFilter => {
            stock_filter_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockGain => {
            stock_gain_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockModulation(_) => {
            stock_modulation_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockDelay => {
            stock_scalar_parameter(StockDelayBody::normalize_parameter, key, device_id)
                .map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockBitcrusher => {
            stock_scalar_parameter(StockBitcrusherBody::normalize_parameter, key, device_id)
                .map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::Knead => {
            DeviceParam::from_name(key).ok_or_else(|| GraphRefusal::KneadUnmapped {
                device_id: device_id.to_string(),
                key: key.to_string(),
            })
        }
        BuiltinEffectType::Fermenter
        | BuiltinEffectType::GrandBoule
        | BuiltinEffectType::Gluten
        | BuiltinEffectType::Crust
        | BuiltinEffectType::Grinder
        | BuiltinEffectType::Bacteria
        | BuiltinEffectType::DutchOven
        | BuiltinEffectType::Toaster
        | BuiltinEffectType::Levain
        | BuiltinEffectType::Scoring => {
            builtin_named_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
    }
}

/// The instrument-vocabulary spelling of a resolved address, for the one
/// comparison the layer-routing law makes.
///
/// An address the engine names itself belongs to no instrument's vocabulary,
/// so it spells no name and can never be read as a routing key.
pub(in crate::commands::graph) fn addressed_parameter_name(param: &DeviceParam) -> Option<&str> {
    match param {
        DeviceParam::BuiltinNamed(name) => name.as_str(),
        _ => None,
    }
}

/// One device's immediate parameter record, resolved onto engine addresses and
/// ordered as the body has to apply them.
///
/// The record arrives unordered — a `HashMap` off the wire — and two things
/// have to hold of what leaves here. The body's own precedence law
/// (`BuiltinEffectType::patch_precedence`) — a fermenter's layer-routing
/// entry, or a gluten's macro keys — is brought to the front, in the law's
/// own order; that law belongs to the body's `load_patch`, and this reuses
/// the engine's own [`precedence_first`] rather than restating it. Everything
/// else follows in name order, so one record maps onto one command sequence
/// whichever order the map happens to draw.
pub(in crate::commands::graph) fn immediate_device_parameters(
    builtin: BuiltinEffectType,
    values: &HashMap<String, f64>,
    device_id: &str,
) -> Result<Vec<(DeviceParam, f32)>, GraphRefusal> {
    if builtin == BuiltinEffectType::Proof {
        return proof_parameter_writes(values, false, device_id).map(|writes| {
            writes
                .into_iter()
                .map(|(name, value)| (DeviceParam::BuiltinNamed(name), value))
                .collect()
        });
    }
    let resolved = name_ordered_keys(values)
        .into_iter()
        .map(|key| {
            let param = builtin_parameter(builtin, key, device_id)
                .map_err(|reason| GraphRefusal::with_command("set-device-parameters", reason))?;
            let value = finite(values[key], &format!("set-device-parameters value '{key}'"))?;
            let value = normalized_builtin_parameter_value(Some(builtin), key, device_id, value)?;
            Ok((param, value as f32))
        })
        .collect::<Result<Vec<_>, GraphRefusal>>()?;

    Ok(precedence_first(
        &resolved,
        addressed_parameter_name,
        builtin.patch_precedence(),
    )
    .collect())
}
