use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::wire::*;
use crate::commands::levain::LevainBankStore;
use crate::state::TimelineSamplePool;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use daw_engine::timeline::{BuiltinParamName, DeviceKind, DeviceParam, DeviceParamTarget};
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;
use crate::commands::graph::tests::device::{builtin_param_writes, inserted_chain_kinds};
use crate::commands::graph::tests::support::{MIDI_PROBABILITY_SEED, batch, map_unbound_batch, midi_batch, note_at, sample_pool, strip_state, strip_with_device};


/// A `write-device-parameter` aimed at a grand boule carries the piano's
/// own parameter name, and a key shaped unlike one of those names refuses
/// under the same reason every unaddressable parameter refuses under.
///
/// Shape admits the ASCII identifier vocabulary a built-in might spell its
/// parameters in, camelCase included, so a camelCase spelling of a
/// snake_case name is no longer refused by shape: it parses, addresses a
/// name the piano does not have, and the piano answers by doing nothing at
/// all, exactly as it does under the web worklet — the renderer's own
/// descriptor tables are what keep a panel or an automation lane's
/// camelCase id translated to the name the piano actually has. Only a key
/// no built-in's vocabulary could ever spell, a hyphen here, is refused by
/// shape.
#[test]
fn write_device_parameter_at_a_grand_boule_carries_the_instruments_own_name() {
    let track_id = "t1".to_string();
    let device_id = "d-gb".to_string();
    let mut registry = GraphRegistry::default();
    registry.strips.insert(
        track_id.clone(),
        StripEntry {
            native_id: 1,
            kind: StripKind::Track,
            vca_multiplier: 1.0,
            soloed: false,
            solo_safe: false,
            vca_id: None,
            contributes_audio: true,
            device_ids: vec![device_id.clone()],
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    registry.devices.insert(
        device_id.clone(),
        DeviceEntry {
            native_effect_id: 1,
            strip_id: track_id.clone(),
            origin: DeviceOrigin::Builtin(BuiltinEffectType::GrandBoule),
            scoring_telemetry: None,
            fermenter_telemetry: None,
        },
    );
    let samples = TimelineSamplePool::default();

    let write_batch = |parameter_id: &str| GraphBatchPayload {
        schema_version: 1,
        timeline_lease: None,
        correlation: None,
        replace_topology: false,
        commands: vec![GraphCommandPayload::WriteDeviceParameter {
            target: DeviceParameterTargetPayload::DeviceParameter {
                track_id: track_id.clone(),
                device_id: device_id.clone(),
                parameter_id: parameter_id.to_string(),
            },
            write: DeviceParameterWritePayload::Step {
                value: 0.2,
                time: 0.0,
            },
        }],
    };

    let mapped = map_unbound_batch(
        &write_batch("master_gain"),
        &mut registry.clone(),
        &samples,
        48_000.0,
    )
    .expect("one of the instrument's own names is a parameter address");

    let master_gain =
        BuiltinParamName::parse("master_gain").expect("'master_gain' is a well-shaped name");
    let addressed: Vec<DeviceParamTarget> = mapped
        .ops
        .iter()
        .filter_map(|op| match op {
            GraphCommand::AutomateDeviceParam { param, .. } => Some(*param),
            _ => None,
        })
        .collect();
    assert_eq!(
        addressed,
        vec![DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
            master_gain
        ))],
        "the stamp must carry the instrument's own name"
    );

    let refusal = map_unbound_batch(
        &write_batch("master-gain"),
        &mut registry.clone(),
        &samples,
        48_000.0,
    )
    .expect_err("a hyphen is not a character of any built-in's vocabulary");
    assert!(
        refusal.contains("master-gain") && refusal.contains("has no native address"),
        "the refusal must name the key it read, got: {refusal}"
    );
}


/// A grand-boule device is registered as a built-in instrument on the same
/// two counts as the fermenter above: it carries a note store of its own,
/// and it splices onto the chain as a `Generator`.
///
/// Both halves follow from `BuiltinEffectType::sounds_notes`, which is the
/// one registry either decision reads, so a piano registered as an insert
/// is a piano nothing can be scheduled at *and* one that processes the
/// strip's signal instead of feeding it.
#[test]
fn a_grand_boule_device_registers_holding_a_note_store_and_splices_as_a_generator() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-gb", "grand-boule", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a grand-boule device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::GrandBoule(_), Some(_))
        )),
        "the grand boule is not registered as a built-in body holding a note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Generator],
        "an instrument spliced as an effect processes the strip instead of feeding it"
    );
}


/// A grand boule on a contributing strip, handed one note at the top of
/// the render, built with `parameter_values` as its patch.
///
/// The keys are the instrument's own snake_case names because that is what
/// reaches the wire: the renderer translates the `masterGain`-style
/// descriptor ids a panel authors before it sends a chain, so by the time a
/// device record is mapped here the vocabulary is already the
/// instrument's.
fn render_patched_grand_boule(parameter_values: Value) -> Vec<f32> {
    const SAMPLE_RATE: f32 = 48_000.0;
    const FRAMES: usize = 1_440;

    render_offline_batch(
        &midi_batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Piano",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-gb", "type": "grand-boule", "bypassed": false,
                               "parameterValues": parameter_values } ],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "schedule-midi",
                "trackId": "t1",
                "deviceId": "d-gb",
                "probabilitySeed": MIDI_PROBABILITY_SEED,
                "notes": [ note_at(0.0, 60, 0) ],
            }
        ])),
        &sample_pool(),
        &mut LevainBankStore::default(),
        FRAMES,
        SAMPLE_RATE,
    )
    .expect("a grand boule renders offline")
}


/// A grand boule's patch is written into the instance on the mapping
/// thread and no `SetParam` command carries any of it.
///
/// The same law the fermenter is held to above, and for the same reason: a
/// patch is dozens of the instrument's own parameters per strip and the
/// command ring is finite. The render is what says the patch was applied
/// rather than merely not sent — `master_gain` scales the instrument's
/// output, so a patch that reached nothing renders the samples an
/// unpatched piano does.
#[test]
fn a_grand_boule_patch_is_applied_control_side_and_carries_no_set_param_op() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-gb",
            "grand-boule",
            json!({ "master_gain": 0.2 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("one of the instrument's own names is a parameter address");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "the grand boule's patch was sent over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );
    let patched = render_patched_grand_boule(json!({ "master_gain": 0.2 }));
    assert!(
        patched.iter().any(|sample| *sample != 0.0),
        "the patched render is silent, so the inequality below proves nothing"
    );
    assert_ne!(
        patched,
        render_patched_grand_boule(json!({})),
        "the patch never reached the instance the mapper built"
    );
}
