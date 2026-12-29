use crate::commands::graph::registry::*;
use crate::commands::graph::wire::*;
use crate::state::TimelineSamplePool;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand};
use daw_engine::timeline::{BuiltinParamName, DeviceParam, DeviceParamTarget, MAX_TRACK_DEVICES};
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;
use crate::commands::graph::tests::device::{builtin_param_writes, immediate_writes, map_immediate, set_device_parameters_batch};
use crate::commands::graph::tests::support::{batch, map_unbound_batch, registered_effect_ids, registry_with_builtin_device, sample_pool, strip_state};


#[test]
fn write_device_parameter_resolves_every_known_device_param_and_refuses_unknown() {
    let mut registry = GraphRegistry::default();
    let track_id = "t1".to_string();
    let device_id = "d1".to_string();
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
            origin: DeviceOrigin::Builtin(BuiltinEffectType::Knead),
            scoring_telemetry: None,
            fermenter_telemetry: None,
        },
    );

    let samples = TimelineSamplePool::default();

    // 1. Every known name from DeviceParam must resolve
    for param_name in ["shift_semitones", "retune_speed_ms", "formant_preserve"] {
        let batch = GraphBatchPayload {
            schema_version: 1,
            timeline_lease: None,
            correlation: None,
            replace_topology: false,
            commands: vec![GraphCommandPayload::WriteDeviceParameter {
                target: DeviceParameterTargetPayload::DeviceParameter {
                    track_id: track_id.clone(),
                    device_id: device_id.clone(),
                    parameter_id: param_name.to_string(),
                },
                write: DeviceParameterWritePayload::Step {
                    value: 1.0,
                    time: 0.0,
                },
            }],
        };
        let mut reg_clone = registry.clone();
        let res = map_unbound_batch(&batch, &mut reg_clone, &samples, 48000.0);
        assert!(
            res.is_ok(),
            "WriteDeviceParameter must accept known param '{param_name}': {:?}",
            res.err()
        );
        let mapped = res.unwrap();
        assert_eq!(mapped.ops.len(), 1);
    }

    // 2. Unknown param must be refused
    let unknown_batch = GraphBatchPayload {
        schema_version: 1,
        timeline_lease: None,
        correlation: None,
        replace_topology: false,
        commands: vec![GraphCommandPayload::WriteDeviceParameter {
            target: DeviceParameterTargetPayload::DeviceParameter {
                track_id: track_id.clone(),
                device_id: device_id.clone(),
                parameter_id: "unknown_param".to_string(),
            },
            write: DeviceParameterWritePayload::Step {
                value: 1.0,
                time: 0.0,
            },
        }],
    };
    let mut reg_clone = registry.clone();
    let res = map_unbound_batch(&unknown_batch, &mut reg_clone, &samples, 48000.0);
    assert!(
        res.is_err(),
        "WriteDeviceParameter must refuse unknown parameter"
    );
    assert!(
        res.unwrap_err().contains("has no native address"),
        "refusal must mention missing native address"
    );
}


/// A `write-device-parameter` aimed at a fermenter carries the
/// instrument's own parameter name, and a key shaped unlike one refuses
/// under the same reason every unaddressable parameter refuses under.
///
/// The stamp's address is decided by what the device is: the same key at a
/// knead would be refused as a name knead does not map, and here it is the
/// instrument's whole vocabulary that the shape check stands in for.
#[test]
fn write_device_parameter_at_a_fermenter_carries_the_instruments_own_name() {
    let track_id = "t1".to_string();
    let device_id = "d-ferm".to_string();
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
            origin: DeviceOrigin::Builtin(BuiltinEffectType::Fermenter),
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
        &write_batch("cutoff"),
        &mut registry.clone(),
        &samples,
        48_000.0,
    )
    .expect("one of the instrument's own names is a fermenter parameter address");

    let cutoff = BuiltinParamName::parse("cutoff").expect("'cutoff' is a well-shaped name");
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
            cutoff
        ))],
        "the stamp must carry the instrument's own name"
    );

    let refusal = map_unbound_batch(
        &write_batch("cut-off"),
        &mut registry.clone(),
        &samples,
        48_000.0,
    )
    .expect_err("a key shaped unlike one of the instrument's names must refuse");
    assert!(
        refusal.contains("has no native address"),
        "refusal must mention missing native address, got: {refusal}"
    );
}


/// One batch carrying several `set-device-parameters` records, each
/// aimed at `device_id` on `track_id` — the shape a batch-wide ceiling
/// has to see across records rather than within one.
fn set_device_parameters_records_batch(
    track_id: &str,
    device_id: &str,
    records: Vec<Value>,
) -> GraphBatchPayload {
    let commands: Vec<Value> = records
        .into_iter()
        .map(|values| {
            json!({ "kind": "set-device-parameters", "trackId": track_id,
                    "deviceId": device_id, "values": values })
        })
        .collect();
    batch(Value::Array(commands))
}


/// A record of `count` distinct well-shaped fermenter keys, each named so
/// records from different calls never collide.
fn fermenter_keys_record(prefix: &str, count: usize) -> Value {
    let values: serde_json::Map<String, Value> = (0..count)
        .map(|index| (format!("{prefix}_{index:03}"), json!(index as f64 / 1000.0)))
        .collect();
    Value::Object(values)
}


/// A key with no native address refuses the whole batch, naming the device
/// and the key: a mapper that skipped what it could not resolve would
/// report a patch applied while the values the producer sent went
/// nowhere.
///
/// The two devices refuse for different reasons. Knead answers a closed
/// set of names the engine owns, and a camelCase descriptor id is not one
/// of them — that refusal holds whichever case the key is spelled in.
/// A fermenter answers its own names by shape alone, camelCase included,
/// so a camelCase descriptor id like `filterCutoff` now parses and is the
/// instrument silently doing nothing rather than a refusal here; only a
/// key no built-in's vocabulary could ever spell, a hyphen, still refuses
/// a fermenter by shape.
#[test]
fn set_device_parameters_naming_no_parameter_of_the_device_refuses_naming_device_and_key() {
    let unmappable = [
        (BuiltinEffectType::Fermenter, "filter-cutoff"),
        (BuiltinEffectType::Knead, "shiftSemitones"),
    ];

    for (builtin, key) in unmappable {
        let mut registry = registry_with_builtin_device("t1", "d-1", builtin);
        let refusal = map_immediate(
            &set_device_parameters_batch("t1", "d-1", json!({ key: 0.5 })),
            &mut registry,
        )
        .expect_err("a key with no native address must refuse the batch");

        assert!(
            refusal.contains("d-1") && refusal.contains(key),
            "the refusal must name the device and the key, got: {refusal}"
        );
    }
}


/// The same two address refusals every device-addressed command makes: a
/// device the registry does not hold, and one held on a different strip
/// than the batch claims.
#[test]
fn set_device_parameters_at_a_device_on_another_strip_is_refused() {
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

    let unknown = map_immediate(
        &set_device_parameters_batch("t1", "d-missing", json!({ "cutoff": 0.3 })),
        &mut registry.clone(),
    )
    .expect_err("a device the registry does not hold must refuse the batch");
    assert!(
        unknown.contains("unknown device 'd-missing'"),
        "the refusal must name the device it could not resolve, got: {unknown}"
    );

    let wrong_strip = map_immediate(
        &set_device_parameters_batch("t2", "d-ferm", json!({ "cutoff": 0.3 })),
        &mut registry,
    )
    .expect_err("a device held on another strip must refuse the batch");
    assert!(
        wrong_strip.contains("is not on strip 't2'"),
        "the refusal must name the strip the batch claimed, got: {wrong_strip}"
    );
}


/// A record of exactly `MAX_IMMEDIATE_DEVICE_PARAMETERS` distinct
/// well-shaped keys is the largest honest patch, and it must map to
/// exactly that many immediate writes rather than being refused early.
#[test]
fn set_device_parameters_at_the_ceiling_is_accepted() {
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

    let values = fermenter_keys_record("param", MAX_IMMEDIATE_DEVICE_PARAMETERS);

    let mapped = map_immediate(
        &set_device_parameters_batch("t1", "d-ferm", values),
        &mut registry,
    )
    .expect("a record at the ceiling must be accepted");

    assert_eq!(
        immediate_writes(&mapped.ops).len(),
        MAX_IMMEDIATE_DEVICE_PARAMETERS,
        "a record at the ceiling must map to exactly that many immediate writes"
    );
}


/// One key past the ceiling refuses the whole record before any key is
/// resolved. One of the keys is shaped unlike a fermenter parameter name
/// and would sort before the well-shaped keys, so it would be the first
/// key `immediate_device_parameters` resolved and would fail with the
/// name refusal instead — proving the ceiling is charged first, the
/// refusal here must be the ceiling's own message naming the count and
/// the ceiling, not that name refusal.
#[test]
fn set_device_parameters_past_the_ceiling_is_refused_naming_count_and_ceiling() {
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

    let Value::Object(mut values) = fermenter_keys_record("param", MAX_IMMEDIATE_DEVICE_PARAMETERS)
    else {
        panic!("fermenter_keys_record must build a JSON object");
    };
    values.insert("filterCutoff".to_string(), json!(0.5));
    assert_eq!(values.len(), MAX_IMMEDIATE_DEVICE_PARAMETERS + 1);

    let refusal = map_immediate(
        &set_device_parameters_batch("t1", "d-ferm", Value::Object(values)),
        &mut registry,
    )
    .expect_err("a record past the ceiling must be refused");

    assert!(
        refusal.contains(&format!(
            "record carries {} parameters, past the ceiling of \
             {MAX_IMMEDIATE_DEVICE_PARAMETERS}",
            MAX_IMMEDIATE_DEVICE_PARAMETERS + 1
        )),
        "refusal must name the count and the ceiling, got: {refusal}"
    );
    assert!(
        !refusal.contains("filterCutoff") && !refusal.contains("is not an instrument parameter"),
        "the ceiling must be charged before any key is resolved, got: {refusal}"
    );
}


/// A per-record ceiling alone does not bound a batch of many records: a
/// batch of `MAX_TRACK_DEVICES` records, each at the per-record ceiling,
/// is the largest honest batch — one full patch write to every device
/// slot of one strip in one animation frame — and must map to exactly
/// `MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH` immediate writes rather
/// than being refused early.
#[test]
fn set_device_parameters_records_at_the_batch_ceiling_are_accepted() {
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

    let records: Vec<Value> = (0..MAX_TRACK_DEVICES)
        .map(|record_index| {
            fermenter_keys_record(&format!("r{record_index}"), MAX_IMMEDIATE_DEVICE_PARAMETERS)
        })
        .collect();

    let mapped = map_immediate(
        &set_device_parameters_records_batch("t1", "d-ferm", records),
        &mut registry,
    )
    .expect("a batch at the batch ceiling must be accepted");

    assert_eq!(
        immediate_writes(&mapped.ops).len(),
        MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH,
        "a batch at the batch ceiling must map to exactly that many immediate writes"
    );
}


/// One key past the batch ceiling refuses the whole batch before any of
/// the offending record's keys are resolved. The extra record's one key
/// is shaped unlike a fermenter parameter name, so if the batch charge
/// ran after key resolution the refusal would instead name that key —
/// proving the batch charge precedes parsing, the refusal here must be
/// the batch ceiling's own message naming the running count and the
/// batch ceiling, not the name refusal.
#[test]
fn set_device_parameters_records_past_the_batch_ceiling_are_refused_naming_count_and_ceiling() {
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

    let mut records: Vec<Value> = (0..MAX_TRACK_DEVICES)
        .map(|record_index| {
            fermenter_keys_record(&format!("r{record_index}"), MAX_IMMEDIATE_DEVICE_PARAMETERS)
        })
        .collect();
    records.push(json!({ "filterCutoff": 0.5 }));

    let refusal = map_immediate(
        &set_device_parameters_records_batch("t1", "d-ferm", records),
        &mut registry,
    )
    .expect_err("a batch past the batch ceiling must be refused");

    assert!(
        refusal.contains(&format!(
            "batch carries {} immediate parameters, past the ceiling of \
             {MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH}",
            MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH + 1
        )),
        "refusal must name the running count and the batch ceiling, got: {refusal}"
    );
    assert!(
        !refusal.contains("filterCutoff") && !refusal.contains("is not an instrument parameter"),
        "the batch charge must precede parsing, got: {refusal}"
    );
}


/// A parameter key the body cannot map degrades a non-contributing strip
/// exactly as a device with no native body does: the device is omitted,
/// and the rest of the strip maps as though it had never been sent.
///
/// The two vocabularies refuse on different grounds — the fermenter's by
/// shape, knead's against the closed set the engine names — and both are
/// reachable from what a project really ships: a corrupt or truncated key
/// carries a character no built-in's vocabulary spells, and a camelCase
/// descriptor id can still land verbatim on the one built-in that answers
/// a closed vocabulary of its own snake_case names. A refusal here would
/// take down a whole live session over a strip that contributes no audio
/// at all.
#[test]
fn an_unmappable_parameter_on_a_non_contributing_strip_omits_the_device_like_a_missing_body() {
    let silent_strip = |devices: Value| {
        batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T",
              "state": strip_state(1.0), "devices": devices,
              "honorMuted": true, "contributesAudio": false }
        ]))
    };
    let map = |devices: Value| {
        map_unbound_batch(
            &silent_strip(devices),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a non-contributing strip maps")
    };
    let kept = json!({ "id": "d-keep", "type": "knead", "bypassed": false,
                       "parameterValues": {} });

    let without_the_device = map(json!([kept]));

    for unmappable in [
        json!({ "id": "d-ferm", "type": "fermenter", "bypassed": false,
                "parameterValues": { "filter-cutoff": 0.5 } }),
        json!({ "id": "d-knead", "type": "knead", "bypassed": false,
                "parameterValues": { "shiftSemitones": 3.0 } }),
    ] {
        let degraded = map(json!([unmappable, kept]));

        assert_eq!(
            degraded.reports[0].device_ids, without_the_device.reports[0].device_ids,
            "the strip reports a device the mapper could not write to"
        );
        assert_eq!(
            registered_effect_ids(&degraded.ops),
            registered_effect_ids(&without_the_device.ops),
            "the omitted device still registered a body, or took an effect id from the \
             device that follows it"
        );
        assert!(
            builtin_param_writes(&degraded.ops).is_empty(),
            "the omitted device still carried a parameter write"
        );
    }
}


/// `modAssignments` on any device type but bacteria has no engine
/// vocabulary to apply it against, so the batch refuses whole rather than
/// silently dropping the field.
#[test]
fn mod_assignments_on_a_non_bacteria_device_refuses_naming_the_device() {
    let refusal = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-glu", "type": "gluten", "bypassed": false,
                           "parameterValues": json!({}),
                           "modAssignments": [
                               { "sourceId": 0, "targetParam": 1, "amount": 0.5 }
                           ] } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("modAssignments on a non-bacteria device must refuse");

    assert!(
        refusal.contains("d-glu") && refusal.contains("modAssignments"),
        "the refusal must name the device and the field, got: {refusal}"
    );
}
