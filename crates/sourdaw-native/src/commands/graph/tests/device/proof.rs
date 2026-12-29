use crate::commands::graph::device::*;
use crate::commands::graph::registry::*;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use daw_engine::timeline::{DeviceKind, DeviceParam, DeviceParamTarget};
use serde_json::json;
use crate::commands::graph::tests::device::{builtin_param_writes, inserted_chain_kinds};
use crate::commands::graph::tests::support::{batch, device_hold, latency_declarations, map_unbound_batch, sample_pool, strip_state, strip_with_device};


#[test]
fn proof_registry_refuses_unknown_initial_records_before_graph_publication() {
    let mut registry = GraphRegistry::default();
    let result = map_unbound_batch(
        &batch(strip_with_device(
            "d-proof",
            "proof",
            json!({"unknown_proof":1}),
        )),
        &mut registry,
        &sample_pool(),
        48_000.0,
    );
    assert!(
        result.is_err(),
        "unknown target was admitted as a native Proof patch"
    );
}


#[test]
fn proof_registry_validates_actual_immediate_and_scheduled_command_routes() {
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(strip_with_device(
            "d-proof",
            "proof",
            json!({"lim_ceiling":-3}),
        )),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .unwrap();
    for (name, value) in [
        ("eq_band0Xfreq", 400.0),
        ("dither_mode", 3.0),
        ("eq_bypass", 2.0),
        ("dither_mode", 0.25),
        ("input_gain", 1e100),
        ("chain_order_0", 2.5),
    ] {
        let stamped = batch(
            json!([{"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":name},"write":{"shape":"step","value":value,"time":0}}]),
        );
        let immediate = batch(
            json!([{"kind":"set-device-parameters","trackId":"t1","deviceId":"d-proof","values":{(name):value}}]),
        );
        assert!(
            map_unbound_batch(&stamped, &mut registry.clone(), &sample_pool(), 48_000.0).is_err(),
            "scheduled {name}"
        );
        assert!(
            map_unbound_batch(&immediate, &mut registry.clone(), &sample_pool(), 48_000.0).is_err(),
            "immediate {name}"
        );
    }
    let ignored = batch(
        json!([{"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"target_lufs"},"write":{"shape":"step","value":-14,"time":0}}]),
    );
    let mapped =
        map_unbound_batch(&ignored, &mut registry.clone(), &sample_pool(), 48_000.0).unwrap();
    assert!(!mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AutomateDeviceParam { .. } | GraphCommand::SetParam(..)
    )));
}


#[test]
fn proof_registry_hold_ignores_metadata_and_graph_bypass_but_keeps_runtime_ab() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(strip_with_device("d-proof", "proof", json!({}))),
        &mut registry,
        &samples,
        48_000.0,
    )
    .unwrap();
    let effect_id = registry
        .device("d-proof")
        .expect("the strip fixture registers its device")
        .native_effect_id();
    for parameter in ["target_mode", "target_lufs", "bypass"] {
        let mapped = map_unbound_batch(
            &batch(json!([device_hold("t1", "d-proof", parameter, 0.5)])),
            &mut registry,
            &samples,
            48_000.0,
        )
        .unwrap();
        assert!(mapped.ops.is_empty(), "{parameter} has no DSP queue");
        assert!(registry.device_param_pending().is_empty());
    }
    for parameter in ["ab_bypass", "dither_bits"] {
        let mapped = map_unbound_batch(
            &batch(json!([device_hold("t1", "d-proof", parameter, 0.5)])),
            &mut registry,
            &samples,
            48_000.0,
        )
        .unwrap();
        let target = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
            builtin_named_parameter(parameter, "d-proof").unwrap(),
        ));
        assert!(matches!(
            mapped.ops.as_slice(),
            [GraphCommand::HoldDeviceParam { effect_id: held_effect, param, at_frame: 24_000 }]
                if *held_effect == effect_id && *param == target
        ));
        assert!(
            registry.device_param_pending().is_empty(),
            "Hold charges no slot"
        );
    }
}


#[test]
fn proof_product_wire_clamps_dither_bits_for_records_immediate_and_scheduled_writes() {
    let samples = sample_pool();
    for (raw, expected) in [
        (8.0, 16.0),
        (12.0, 16.0),
        (16.0, 16.0),
        (24.0, 24.0),
        (32.0, 24.0),
    ] {
        let patch = json!({"dither_mode":1,"dither_bits":raw,"dyneq_band0_freq":800});
        let values = serde_json::from_value(patch.clone()).unwrap();
        // map_device uses this exact admission result to build the saved
        // Proof body; inspecting it makes no claim about rendered PCM.
        let record = proof_parameter_writes(&values, true, "d-proof").unwrap();
        let mut registry = GraphRegistry::default();
        let mapped_record = map_unbound_batch(
            &batch(strip_with_device("d-proof", "proof", patch.clone())),
            &mut registry,
            &samples,
            48_000.0,
        )
        .unwrap();
        let effect_id = registry
            .device("d-proof")
            .expect("the strip fixture registers its device")
            .native_effect_id();
        let immediate = map_unbound_batch(
            &batch(json!([{"kind":"set-device-parameters","trackId":"t1","deviceId":"d-proof","values":patch}])),
            &mut registry.clone(),
            &samples,
            48_000.0,
        )
        .unwrap();
        let scheduled = map_unbound_batch(
            &batch(json!([
                {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"dither_bits"},"write":{"shape":"step","value":raw,"time":0.5}},
                {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"dyneq_band0_freq"},"write":{"shape":"step","value":800,"time":0.5}}
            ])),
            &mut registry.clone(),
            &samples,
            48_000.0,
        )
        .unwrap();

        assert!(mapped_record.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(id, PluginCore::Proof(_), None) if *id == effect_id
        )));
        assert_eq!(
            record
                .iter()
                .map(|(name, value)| (name.as_str().unwrap(), *value))
                .collect::<Vec<_>>(),
            vec![
                ("dither_bits", expected),
                ("dither_mode", 1.0),
                ("dyneq_band0_freq", 800.0)
            ],
            "saved product wire dither_bits={raw}"
        );
        assert_eq!(immediate.ops.len(), 3);
        for (op, (name, expected_value)) in immediate.ops.iter().zip([
            ("dither_bits", expected),
            ("dither_mode", 1.0),
            ("dyneq_band0_freq", 800.0),
        ]) {
            let parameter =
                DeviceParam::BuiltinNamed(builtin_named_parameter(name, "d-proof").unwrap());
            assert!(
                matches!(
                    op,
                    GraphCommand::SetParam(id, param, value)
                        if *id == effect_id && *param == parameter && *value == expected_value
                ),
                "immediate product wire {name} for dither_bits={raw}"
            );
        }
        assert_eq!(scheduled.ops.len(), 2);
        for (op, (name, expected_value)) in scheduled.ops.iter().zip([
            ("dither_bits", f64::from(expected)),
            ("dyneq_band0_freq", 800.0),
        ]) {
            let parameter = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
                builtin_named_parameter(name, "d-proof").unwrap(),
            ));
            assert!(
                matches!(
                    op,
                    GraphCommand::AutomateDeviceParam { effect_id: id, param, value, at_frame: 24_000 }
                        if *id == effect_id && *param == parameter && *value == expected_value
                ),
                "scheduled product wire {name} for dither_bits={raw}"
            );
        }
    }
}


#[test]
fn proof_registry_distinguishes_admitted_metadata_from_applied_targets() {
    let values =
        serde_json::from_value(json!({"target_mode":2,"target_lufs":-6,"bypass":1,"ab_bypass":1}))
            .unwrap();
    let live = immediate_device_parameters(BuiltinEffectType::Proof, &values, "d-proof").unwrap();
    assert_eq!(live.len(), 1, "only runtime A/B is a live DSP target");
    assert_eq!(addressed_parameter_name(&live[0].0), Some("ab_bypass"));
    for bad in [
        json!({"eq_band0Xfreq":400}),
        json!({"dither_mode":0.25}),
        json!({"eq_band0_type":1.000000001}),
        json!({"dither_mode":3}),
        json!({"eq_bypass":2}),
        json!({"chain_order_0":1.5}),
        json!({"input_gain":1e100}),
        json!({"chain_order_0":0,"chain_order_1":0,"chain_order_2":2,"chain_order_3":3,"chain_order_4":4}),
    ] {
        let values = serde_json::from_value(bad).unwrap();
        assert!(immediate_device_parameters(BuiltinEffectType::Proof, &values, "d-proof").is_err());
    }
    let valid = serde_json::from_value(json!({"input_gain":100,"lim_release":1000})).unwrap();
    let applied = immediate_device_parameters(BuiltinEffectType::Proof, &valid, "d-proof").unwrap();
    assert_eq!(
        applied.iter().map(|(_, value)| *value).collect::<Vec<_>>(),
        vec![24.0, 500.0]
    );
}


/// A proof device is registered as an insert: no note store, and an
/// `Effect` splice.
///
/// The same law [`a_crust_device_registers_as_an_effect_without_a_note_store`]
/// proves for the limiter, applied to the mastering suite:
/// `BuiltinEffectType::sounds_notes` is the one registry either decision
/// reads, and a mastering chain sounds nothing of its own.
#[test]
fn a_proof_device_registers_as_an_effect_without_a_note_store() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-proof", "proof", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a proof device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Proof(_), None)
        )),
        "the proof is not registered as a built-in body holding no note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Effect],
        "an insert spliced as a generator feeds the strip instead of processing it"
    );
}


/// The look-ahead the proof body the batch built reports, in frames.
fn mapped_proof_latency(ops: &[GraphCommand]) -> u32 {
    ops.iter()
        .find_map(|op| match op {
            GraphCommand::AddDetachedEffect(_, PluginCore::Proof(body), _) => {
                Some(body.latency_samples())
            }
            _ => None,
        })
        .expect("the batch registers a proof body")
}


/// Where a batch registers its proof body, and under which id.
fn proof_registration(ops: &[GraphCommand]) -> (usize, usize) {
    ops.iter()
        .enumerate()
        .find_map(|(position, op)| match op {
            GraphCommand::AddDetachedEffect(effect_id, PluginCore::Proof(_), _) => {
                Some((position, *effect_id))
            }
            _ => None,
        })
        .expect("the batch registers a proof body")
}


/// A proof's patch is written into the instance on the mapping thread and
/// no `SetParam` command carries any of it.
///
/// The same law the instruments, crust, grinder and bacteria are held to
/// above, and for the same reason: the command ring is finite, and a
/// mastering record is eight EQ bands, four dynamics bands, four exciter
/// bands, the imager, the limiter and the ditherer. It carries one more
/// reason of its own — the five `chain_order_{n}` keys, which
/// `ProofChain::set_param` has no arm for at all, so a saved module order
/// reaches the device through `ProofBody::load_patch` or not at all.
///
/// The oracle is the figure the registered body itself reports.
/// `lim_lookahead` at 7.5 ms is 360 frames at this batch's rate, against
/// the limiter's own 5 ms default of 240, so a record that never reached
/// the instance reports the default and this fails. That the order keys
/// travelled in the same record is what the empty `SetParam` list says:
/// they were admitted by name — one key the mapper refused would have
/// failed the whole batch — and no command carried them.
#[test]
fn a_proof_patch_is_applied_control_side_and_carries_no_set_param_op() {
    const LOOKAHEAD_FRAMES: u32 = 360;

    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-proof",
            "proof",
            json!({
                "lim_lookahead": 7.5,
                "lim_ceiling": -6.0,
                "eq_band0_enabled": 1.0,
                "chain_order_0": 4.0,
                "chain_order_1": 0.0,
                "chain_order_2": 1.0,
                "chain_order_3": 2.0,
                "chain_order_4": 3.0
            }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("the mastering chain's own names are proof parameter addresses");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "the proof's patch was sent over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );
    assert_eq!(
        mapped_proof_latency(&mapped.ops),
        LOOKAHEAD_FRAMES,
        "the record's look-ahead never reached the instance the mapper built"
    );
}


/// A proof declares the figure its chain reports, against the id the
/// registration just gave the graph.
///
/// The declaration has to follow the registration: the graph refuses a
/// latency for an id its effect table does not hold, and the ring applies
/// commands in the order they are pushed. The look-ahead is what makes the
/// figure worth reading — 10 ms is the widest the control admits
/// (`MAX_LOOKAHEAD_MS`, `crates/daw-dsp/src/proof/limiter.rs`) and 480
/// frames at this rate, against the 240 the limiter's own default reports.
///
/// The declaration carries no dry line, and that is read here rather than
/// left to the engine: a line is read on the bypassed pass alone, where
/// this body declares 0 and the pass hands the block on untouched, so a
/// line shipped from the mapper would be fed on every block the body ran
/// and read on none of them.
#[test]
fn a_proof_record_declares_the_latency_its_engine_reports() {
    const WIDEST_LOOKAHEAD: usize = 480;

    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-proof",
            "proof",
            json!({ "lim_lookahead": 10.0 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a proof device has a native body");

    let (registration, effect_id) = proof_registration(&mapped.ops);
    let declarations = latency_declarations(&mapped.ops);

    assert_eq!(
        declarations.len(),
        1,
        "a proof's figure is declared once per registration: {declarations:?}"
    );
    let (position, declared_id, latency_frames, line_present) = declarations[0];
    assert_eq!(
        declared_id, effect_id,
        "the declaration names an id the batch never registered"
    );
    assert!(
        position > registration,
        "the latency is declared at {position}, ahead of the registration at {registration}, \
         so the graph has no effect to hold it against"
    );
    assert_eq!(
        latency_frames, WIDEST_LOOKAHEAD,
        "the declared figure is not the one the record's chain reports"
    );
    assert!(
        !line_present,
        "the declaration ships a dry line no pass of this body ever reads"
    );
}


/// A bypassed record declares zero, and ships no line.
///
/// A bypassed body delays nothing on either carrier, so declaring its
/// reported look-ahead would hold every route meeting this strip back by a
/// figure the strip's signal is not waiting for. Nor does a line stand in
/// the figure's place: the bypassed pass is already the identity for this
/// body, so a line would be dead weight on the audio thread rather than a
/// hold. The 10 ms look-ahead is what makes the zero worth reading — 480
/// frames the same record declares un-bypassed.
#[test]
fn a_bypassed_proof_record_declares_zero_and_ships_no_line() {
    let mapped = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Master",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-proof", "type": "proof", "bypassed": true,
                           "parameterValues": { "lim_lookahead": 10.0 } } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a proof device has a native body");

    let bypass_position = mapped
        .ops
        .iter()
        .position(|op| matches!(op, GraphCommand::SetBypass(_, true)))
        .expect("a bypassed record carries its bypass to the engine");
    let declarations = latency_declarations(&mapped.ops);

    assert_eq!(
        declarations
            .iter()
            .map(|(_, _, latency_frames, line_present)| (*latency_frames, *line_present))
            .collect::<Vec<_>>(),
        vec![(0, false)],
        "a bypassed proof is not declared at zero without a line"
    );
    assert!(
        declarations[0].0 < bypass_position,
        "the declaration lands at {} behind the bypass at {bypass_position}, so the graph \
         re-aims a figure the bypass has already answered",
        declarations[0].0
    );
}
