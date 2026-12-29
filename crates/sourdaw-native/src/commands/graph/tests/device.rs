mod bacteria;

mod bacteria_mod;

mod bypass;

mod chain;

mod crumbs;

mod crumbs_attach;

mod crust;

mod dutch_oven;

mod fermenter;

mod gluten;

mod grand_boule;

mod grinder;

mod hosted;

mod levain;

mod offline_plugins;

mod params;

mod proof;

mod readings;

mod stock;

mod toaster;

mod transient_shaper;

use crate::commands::graph::device::*;
use crate::commands::graph::mapping::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::wire::*;
use crate::commands::levain::LevainBankStore;
use crate::state::{TimelineSample, TimelineSamplePool};
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{DeviceKind, DeviceParam, DeviceParamTarget};
use serde_json::json;
use serde_json::Value;
use std::collections::HashMap;
use crate::commands::graph::tests::support::{batch, map_unbound_batch, sample_pool, strip_state};


/// Map a batch against a given Crumbs lookup — device id → the engine
/// plugin id `commands::crumbs` registered for that device's instance —
/// and against an engine holding no hosted plugin.
fn map_crumbs_batch(
    batch: &GraphBatchPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    sample_rate: f32,
    attached_crumbs: &HashMap<String, usize>,
) -> Result<MappedBatch, String> {
    map_batch(
        batch,
        registry,
        samples,
        sample_rate,
        &mut HostedInstances::default(),
        &mut AttachedCrumbs::new(attached_crumbs.clone()),
        &mut LevainBankStore::default(),
    )
    .map_err(|refusal| refusal.to_string())
}


/// One `set-device-parameters` batch, deserialized from the wire spelling
/// so each call draws a fresh `HashMap` for `values`.
fn set_device_parameters_batch(
    track_id: &str,
    device_id: &str,
    values: Value,
) -> GraphBatchPayload {
    batch(json!([
        { "kind": "set-device-parameters", "trackId": track_id, "deviceId": device_id,
          "values": values }
    ]))
}


/// Every immediate device-parameter write a mapping emitted, in order.
fn immediate_writes(ops: &[GraphCommand]) -> Vec<(usize, DeviceParam, f32)> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::SetParam(effect_id, param, value) => Some((*effect_id, *param, *value)),
            _ => None,
        })
        .collect()
}


fn map_immediate(
    batch: &GraphBatchPayload,
    registry: &mut GraphRegistry,
) -> Result<MappedBatch, String> {
    map_unbound_batch(batch, registry, &sample_pool(), 48_000.0)
}


// ── Device bypass ──────────────────────────────────────────────────────

/// One `set-device-bypass` batch, deserialized from the wire spelling.
fn set_device_bypass_batch(track_id: &str, device_id: &str, bypassed: bool) -> GraphBatchPayload {
    batch(json!([
        { "kind": "set-device-bypass", "trackId": track_id, "deviceId": device_id,
          "bypassed": bypassed }
    ]))
}


/// Every bypass write a mapping emitted, in order.
fn bypass_writes(ops: &[GraphCommand]) -> Vec<(usize, bool)> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::SetBypass(effect_id, bypassed) => Some((*effect_id, *bypassed)),
            _ => None,
        })
        .collect()
}


fn inserted_chain_kinds(ops: &[GraphCommand]) -> Vec<DeviceKind> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::InsertTrackDevice { entry, .. }
            | GraphCommand::InsertBusDevice { entry, .. } => Some(entry.kind),
            _ => None,
        })
        .collect()
}


// ── A Crumbs device splices its engine-owned instance ────────────────

/// The engine plugin id the fixture's Crumbs instance was registered
/// under. It is deliberately outside the graph's own allocation: the
/// splice borrows the engine's id, so the registry must never mint one
/// beside it.
const CRUMBS_PLUGIN_ID: usize = 41;


/// One strip carrying one Crumbs device, parameterised on the two things
/// the splice turns on and on the parameter names the panel writes.
///
/// The device carries no external ids at all — a Crumbs runtime is created
/// by `crumbs_create`, not loaded by the plugin host — which is exactly
/// what parts this arm from the hosted-plugin one.
fn crumbs_strip(contributes_audio: bool, bypassed: bool, parameter_values: Value) -> Value {
    json!([{
        "kind": "create-track-strip",
        "trackId": "pads",
        "name": "Pads",
        "state": strip_state(0.8),
        "devices": [
            { "id": "d-crumbs", "name": "Crumbs", "type": "builtin-crumbs",
              "bypassed": bypassed, "parameterValues": parameter_values }
        ],
        "honorMuted": true,
        "contributesAudio": contributes_audio
    }])
}


/// The lookup `apply_graph_commands` reads out of `CrumbsState`: the
/// device's own id against the engine plugin id its instance holds. The
/// instance id *is* the device id, so there is no second name to map.
fn attached_crumbs_lookup() -> HashMap<String, usize> {
    HashMap::from([("d-crumbs".to_string(), CRUMBS_PLUGIN_ID)])
}


fn device_param_stamps(ops: &[GraphCommand]) -> Vec<(usize, DeviceParamTarget, f64, u64)> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::AutomateDeviceParam {
                effect_id,
                param,
                value,
                at_frame,
            } => Some((*effect_id, *param, *value, *at_frame)),
            _ => None,
        })
        .collect()
}


fn builtin_param_writes(ops: &[GraphCommand]) -> Vec<(DeviceParam, f32)> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::SetParam(_, param, value) => Some((*param, *value)),
            _ => None,
        })
        .collect()
}


/// A contributing strip carrying one built-in device over `material`,
/// rendered offline, built with `parameter_values` as its patch.
///
/// The mapper's own oracle for a patch: what the patch did to the instance
/// is audible here, or the patch never reached it. The material is the
/// caller's because what makes a patch audible differs by body — a
/// compressor separates two thresholds on a sustained level, while a
/// limiter's envelope only shows where the level moves.
fn render_builtin_clip(
    device_type: &str,
    device_id: &str,
    parameter_values: Value,
    material: Vec<f32>,
) -> Vec<f32> {
    const SAMPLE_RATE: f32 = 48_000.0;
    const FRAMES: usize = 4_800;

    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "source-a".to_string(),
        TimelineSample {
            left: material.clone().into(),
            right: material.into(),
            sample_rate: SAMPLE_RATE,
        },
    );

    render_offline_batch(
        &batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Bus",
                "state": strip_state(1.0),
                "devices": [ { "id": device_id, "type": device_type, "bypassed": false,
                               "parameterValues": parameter_values } ],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1",
                    "source": { "sourceId": "source-a" },
                    "startTime": 0,
                    "sourceOffsetSeconds": 0,
                    "durationSeconds": 0.1,
                    "playbackRate": 1,
                    "gain": 1,
                    "fade": { "microFadeSeconds": 0 }
                }
            }
        ])),
        &samples,
        &mut LevainBankStore::default(),
        FRAMES,
        SAMPLE_RATE,
    )
    .expect("a built-in body renders offline")
}


/// The loudest sample in the second half of a render.
///
/// A compressor's or limiter's gain reduction is not instantaneous — it
/// opens at the clip's own level and settles over its attack (and, for a
/// compressor, its release) — so the loudest sample of a whole render is
/// the onset, which every patch shares. The window after the envelope has
/// settled is where two thresholds, or two ceilings, are two different
/// levels.
fn settled_peak(rendered: &[f32]) -> f32 {
    rendered[rendered.len() / 2..]
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
}


/// The largest absolute difference between two renders of the same length.
fn max_abs_difference(left: &[f32], right: &[f32]) -> f32 {
    assert_eq!(left.len(), right.len(), "two renders of different lengths");
    left.iter()
        .zip(right)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0_f32, f32::max)
}
