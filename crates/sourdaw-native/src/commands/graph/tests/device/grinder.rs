use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::device::*;
use crate::commands::graph::live::*;
use crate::commands::graph::mapping::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::samples::*;
use crate::commands::graph::tests::device::{
    builtin_param_writes, immediate_writes, inserted_chain_kinds, map_immediate,
    max_abs_difference, render_builtin_clip, set_device_parameters_batch,
};
use crate::commands::graph::tests::live::preparation::native_preparation_revalidates_exact_timeline_lease;
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, registry_with_builtin_device, sample_pool, strip_with_device,
    IMMEDIATE_PARAM_EFFECT_ID,
};
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use daw_engine::timeline::{BuiltinParamName, DeviceKind, DeviceParam};
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;

#[test]
fn grinder_model_wire2_uses_actual_network_and_wire1_cannot_silently_drop_it() {
    use daw_dsp::grinder::engine::GrinderEngine;
    const FRAMES: usize = 4096;
    let state = AppState::default();
    let (engine, mut command_rx, _adoption) =
        daw_engine::engine_handle_for_command_capture(128).unwrap();
    let engine_id = engine.instance_id();
    *state.engine.lock().unwrap() = Some(engine);
    let material: Vec<f32> = (0..FRAMES)
        .map(|frame| (frame as f32 * 0.017).sin() * 0.1)
        .collect();
    let pcm = material
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect();
    block_on_test(register_timeline_sample(
        "nam-material".into(),
        48_000.0,
        1,
        pcm,
        &state,
    ))
    .unwrap();
    let first =
        r#"{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}"#;
    let second = r#"{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[-0.25]}"#;
    let mut commands = strip_with_device("d-nam", "grinder", json!({"engineMode":1}));
    commands[0]["devices"][0]["grinderModel"] = json!({"requestId":"initial", "modelJson":first});
    commands.as_array_mut().unwrap().push(json!({"kind":"schedule-clip", "playback": {"trackId":"t1", "source":{"sourceId":"nam-material"}, "startTime":0, "sourceOffsetSeconds":0, "durationSeconds":FRAMES as f64 / 48_000.0, "playbackRate":1, "gain":1, "fade":{"microFadeSeconds":0}}}));
    commands
        .as_array_mut()
        .unwrap()
        .push(json!({"kind":"set-transport", "playing":true, "positionSeconds":0}));
    let refused = block_on_test(apply_graph_commands(
        json!({"schemaVersion":1,"commands":commands}),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(refused["acceptance"], "rejected");
    assert!(command_rx.pop().is_err());
    let accepted = block_on_test(apply_graph_commands(
        json!({"schemaVersion":2,"commands":commands}),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(accepted["application"], "applied");
    assert_eq!(accepted["engineId"], engine_id.to_string());
    assert_eq!(accepted["grinderModels"][0]["requestId"], "initial");
    assert!(
        state
            .graph
            .lock()
            .unwrap()
            .native_grinder_readback(engine_id)
            .is_empty(),
        "queued JSON cannot claim callback activation"
    );

    // Consume the actual public live command path with the very scheduler
    // the stream drives, without opening a hardware device. This does not
    // open the separately gated product offline NAM/export door.
    let mut renderer = OfflineRenderer::new(48_000.0, 128);
    let mut effect_id = None;
    while let Ok(command) = command_rx.pop() {
        if let GraphCommand::AddDetachedEffect(id, PluginCore::Grinder(body), _) = &command {
            assert!(body.has_native_model());
            effect_id = Some(*id);
        }
        renderer.push(command).unwrap();
    }
    assert!(
        effect_id.is_some(),
        "real map must prepare the existing GrinderBody"
    );
    let (actual, _) = renderer.render(FRAMES);
    let mut reference = GrinderEngine::new(48_000.0);
    reference.set_param("engineMode", 1.0);
    reference.load_neural_model(first).unwrap();
    let mut expected = material.clone();
    let mut right = material.clone();
    for (left, right) in expected.chunks_mut(128).zip(right.chunks_mut(128)) {
        reference.process_block(left, right);
    }
    assert!(actual.iter().any(|sample| sample.abs() > 1e-5));
    assert!(actual
        .iter()
        .zip(&expected)
        .all(|(a, b)| (a - b).abs() < 1e-6));
    assert_eq!(
        renderer.graph_progress().batches_applied,
        accepted["admittedBatch"].as_u64().unwrap()
    );
    assert_eq!(
        state
            .graph
            .lock()
            .unwrap()
            .native_grinder_readback(engine_id)
            .len(),
        1
    );

    let invalid = block_on_test(apply_graph_commands(
        json!({"schemaVersion":2,"commands":[
            {"kind":"set-grinder-model", "trackId":"t1", "deviceId":"d-nam", "requestId":"invalid", "modelJson":"{", "values":{"outputGain":-24.0}}
        ]}),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(invalid["acceptance"], "rejected");
    assert!(
        command_rx.pop().is_err(),
        "a refused model leaves the command ring untouched"
    );

    let superseded = block_on_test(apply_graph_commands(
        json!({"schemaVersion":2,"commands":[
            {"kind":"set-grinder-model", "trackId":"t1", "deviceId":"d-nam", "requestId":"superseded", "modelJson":null, "values":{"outputGain":-18.0}}
        ]}),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(superseded["application"], "applied");

    let replaced = block_on_test(apply_graph_commands(json!({"schemaVersion":2,"commands":[
        {"kind":"set-grinder-model", "trackId":"t1", "deviceId":"d-nam", "requestId":"replacement", "modelJson":second, "values":{"engineMode":1.0,"neuralEnabled":0.0,"neuralPlacement":1.0}},
        {"kind":"set-transport", "playing":true, "positionSeconds":0}
    ]}), &state, &CrumbsState::default())).unwrap();
    assert_eq!(replaced["application"], "applied");
    assert_ne!(
        replaced["grinderModels"][0]["contentHash"],
        accepted["grinderModels"][0]["contentHash"]
    );
    assert_eq!(
        replaced["grinderModels"][0]["targetGeneration"],
        effect_id.unwrap().to_string()
    );
    let mut updates = Vec::new();
    while let Ok(command) = command_rx.pop() {
        match &command {
            GraphCommand::SetGrinderModel {
                effect_id: target,
                update,
            } => {
                assert_eq!(Some(*target), effect_id);
                updates.push((update.admission.model.is_some(), update.parameters.to_vec()));
            }
            GraphCommand::SetParam(..) => panic!("a model update emitted a numeric prefix"),
            GraphCommand::AddDetachedEffect(..) => {
                panic!("a rolling replacement rebuilt the amp")
            }
            _ => {}
        }
        renderer.push(command).unwrap();
    }
    let param = |name| DeviceParam::BuiltinNamed(BuiltinParamName::parse(name).unwrap());
    assert_eq!(
        updates,
        [
            (false, vec![(param("outputGain"), -18.0)]),
            (
                true,
                vec![
                    (param("neuralEnabled"), 0.0),
                    (param("engineMode"), 1.0),
                    (param("neuralPlacement"), 1.0),
                ]
            ),
        ]
    );
    let (replacement, _) = renderer.render(FRAMES);
    reference.set_param("neuralEnabled", 0.0);
    reference.set_param("engineMode", 1.0);
    reference.set_param("neuralPlacement", 1.0);
    reference.load_neural_model(second).unwrap();
    let mut expected_replacement = material.clone();
    let mut right = material;
    for (left, right) in expected_replacement
        .chunks_mut(128)
        .zip(right.chunks_mut(128))
    {
        reference.process_block(left, right);
    }
    assert!(
        replacement
            .iter()
            .zip(&expected_replacement)
            .all(|(a, b)| (a - b).abs() < 1e-6),
        "an obsolete request's output gain leaked into the replacement PCM"
    );
    assert!(
        replacement
            .iter()
            .zip(&actual)
            .any(|(a, b)| (a - b).abs() > 1e-3),
        "different full models collapsed to the same native sound"
    );
    let readback = state
        .graph
        .lock()
        .unwrap()
        .native_grinder_readback(engine_id);
    assert_eq!(readback[0].request_id, "replacement");
    assert_eq!(
        renderer.graph_progress().batches_applied,
        replaced["admittedBatch"].as_u64().unwrap()
    );
    assert!(block_on_test(render_graph_offline(
        json!({"schemaVersion":2,"commands":commands}),
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state
    ))
    .is_err());
    native_preparation_revalidates_exact_timeline_lease();
}

#[test]
fn grinder_model_preset_bounds_validates_and_orders_the_maximum_capture() {
    let mut values: serde_json::Map<String, Value> = GRINDER_PRESET_PARAMETERS
        .iter()
        .map(|name| (name.to_string(), json!(0.0)))
        .collect();
    for layer in 0..10 {
        for index in 0..3 {
            values.insert(
                format!("neuralCustomConvWeight{layer}_{index}"),
                json!(0.25),
            );
        }
    }
    for position in ["pre", "post"] {
        for (pedal, controls) in [
            (
                "Compressor",
                &[
                    "Enabled",
                    "Threshold",
                    "Ratio",
                    "Attack",
                    "Release",
                    "Order",
                ][..],
            ),
            (
                "Overdrive",
                &["Enabled", "Drive", "Tone", "Level", "Order"][..],
            ),
            (
                "Distortion",
                &["Enabled", "Drive", "Tone", "Level", "Order"][..],
            ),
            ("Fuzz", &["Enabled", "Fuzz", "Tone", "Level", "Order"][..]),
        ] {
            for control in controls {
                values.insert(format!("{position}{pedal}{control}"), json!(0.0));
            }
        }
    }
    for mic in 1..=2 {
        for control in ["Enabled", "PositionX", "PositionY", "Distance", "Gain"] {
            values.insert(format!("mic{mic}{control}"), json!(0.0));
        }
    }
    assert_eq!(values.len(), 148);
    values.remove("transformerDrive");
    values.remove("neuralModelSlot");
    values.remove("bypass");
    values.insert("engineMode".into(), json!(1.0));
    values.insert("neuralCustomTier".into(), json!(3.0));

    let mut command = json!({
        "kind": "set-grinder-model", "trackId": "t1", "deviceId": "d-grinder",
        "requestId": "restore", "modelJson": null, "values": values,
        "resetParameterIds": ["transformerDrive", "gateAttack"]
    });
    let map = |command: &Value| {
        let mut registry =
            registry_with_builtin_device("t1", "d-grinder", BuiltinEffectType::Grinder);
        let batch = parse_batch(json!({"schemaVersion": 2, "commands": [command]})).unwrap();
        map_immediate(&batch, &mut registry)
    };
    let mapped = map(&command).unwrap();
    let [GraphCommand::SetGrinderModel { effect_id, update }] = mapped.ops.as_slice() else {
        panic!("the preset must be emitted as one command on the existing Grinder");
    };
    assert_eq!(*effect_id, IMMEDIATE_PARAM_EFFECT_ID);
    assert_eq!(update.parameters.len(), 145);
    assert_eq!(
        update.reset_parameter_ids.as_ref(),
        [BuiltinParamName::parse("transformerDrive").unwrap()]
    );
    let names: Vec<&str> = update
        .parameters
        .iter()
        .map(|(param, _)| addressed_parameter_name(param).unwrap())
        .collect();
    assert_eq!(names[0], "neuralEnabled");
    let position = |name: &str| {
        names
            .iter()
            .position(|candidate| *candidate == name)
            .unwrap()
    };
    assert!(position("neuralTier") < position("neuralCustomTier"));
    assert!(position("neuralCustomTier") < position("neuralModelMode"));

    command["values"]["neuralCustomConvWeight10_0"] = json!(0.5);
    assert!(map(&command)
        .err()
        .unwrap()
        .contains("unknown Grinder preset parameter"));
    command["values"]
        .as_object_mut()
        .unwrap()
        .remove("neuralCustomConvWeight10_0");
    command["values"]["engineMode"] = json!(1e300);
    assert!(map(&command).err().unwrap().contains("at engine precision"));
    command["values"]["engineMode"] = json!(1.0);
    command["resetParameterIds"] = json!(["transformerDrive", "transformerDrive"]);
    assert!(map(&command)
        .err()
        .unwrap()
        .contains("unique supported parameters"));
    command.as_object_mut().unwrap().remove("resetParameterIds");
    assert!(map(&command).err().unwrap().contains("ceiling of 128"));
}

/// Mirrors [`crust_write`] for the grinder fixtures below, for the reason
/// given there: the wrapper is the same for any built-in that answers to
/// [`BuiltinParamName`], and a grinder spec asserting through a wrapper
/// named after another device would misname what it asserts.
fn grinder_write(key: &str, value: f32) -> (usize, DeviceParam, f32) {
    let name = BuiltinParamName::parse(key).expect("the fixture keys are well-shaped names");
    (
        IMMEDIATE_PARAM_EFFECT_ID,
        DeviceParam::BuiltinNamed(name),
        value,
    )
}

/// A grinder batch routes `neuralEnabled` first, whatever order the wire
/// record draws — the same law
/// [`set_device_parameters_routes_a_crust_batch_style_first`] proves for
/// crust's aliasing pair, applied to grinder's: `neuralEnabled` and
/// `engineMode` both write the amp's single engine-mode slot, so
/// `neuralEnabled` leading is what leaves `engineMode` — the exact pick —
/// to land last of the two.
#[test]
fn set_device_parameters_routes_a_grinder_batch_neural_enabled_first() {
    /// Fresh draws of the same record. A `HashMap` seeds its iteration
    /// order per instance, so a mapper emitting in arrival order would pass
    /// a share of its runs.
    const DRAWS: usize = 16;

    let record = json!({
        "engineMode": 1.0,
        "neuralEnabled": 0.0,
        "gain": 8.0,
        "cabEnabled": 1.0
    });
    let expected = vec![
        grinder_write("neuralEnabled", 0.0),
        grinder_write("cabEnabled", 1.0),
        grinder_write("engineMode", 1.0),
        grinder_write("gain", 8.0),
    ];

    for draw in 0..DRAWS {
        let mut registry = registry_with_builtin_device("t1", "d-gri", BuiltinEffectType::Grinder);
        let mapped = map_immediate(
            &set_device_parameters_batch("t1", "d-gri", record.clone()),
            &mut registry,
        )
        .expect("a grinder answers to its own names");

        assert_eq!(
            immediate_writes(&mapped.ops),
            expected,
            "draw {draw}: `neuralEnabled` must lead, and the rest must follow in name order"
        );
    }
}

/// A grinder device is registered as an insert: no note store, and an
/// `Effect` splice.
///
/// The same law [`a_crust_device_registers_as_an_effect_without_a_note_store`]
/// proves for the limiter, applied to the amp: `BuiltinEffectType::sounds_notes`
/// is the one registry either decision reads, and a guitar amp sounds
/// nothing of its own.
#[test]
fn a_grinder_device_registers_as_an_effect_without_a_note_store() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-gri", "grinder", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a grinder device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Grinder(_), None)
        )),
        "the grinder is not registered as a built-in body holding no note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Effect],
        "an insert spliced as a generator feeds the strip instead of processing it"
    );
}

/// [`render_builtin_clip`] for a grinder over a sustained input — an amp
/// waveshapes and filters whatever level it is handed, so a constant
/// input is enough to separate two patches by more than measurement
/// noise, the same fixture shape the gluten and crust clips above use.
fn render_grinder_clip(parameter_values: Value) -> Vec<f32> {
    render_builtin_clip("grinder", "d-gri", parameter_values, vec![0.9; 48_000])
}

/// A grinder's patch is written into the instance on the mapping thread
/// and no `SetParam` command carries any of it.
///
/// The same law the instruments and crust are held to above, and for the
/// same reason: the command ring is finite. The render is what says the
/// patch was applied rather than merely not sent — an amp on a step is
/// not a limiter, so the oracle is the largest sample-by-sample
/// difference between two whole renders rather than a settled peak: a
/// waveshaper's output tracks its input on every sample, it does not
/// converge to a level.
#[test]
fn a_grinder_patch_is_applied_control_side_and_carries_no_set_param_op() {
    const TOLERANCE: f32 = 1e-6;

    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-gri",
            "grinder",
            json!({ "gain": 8.0, "cabEnabled": 0.0 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("one of the amp's own names is a grinder parameter address");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "the grinder's patch was sent over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );

    let low_gain = render_grinder_clip(json!({ "gain": 0.0, "cabEnabled": 0.0 }));
    let high_gain = render_grinder_clip(json!({ "gain": 24.0, "cabEnabled": 0.0 }));

    assert!(
        high_gain.iter().any(|&sample| sample.abs() > 0.0),
        "the high-gain render is silence, so the comparison below proves nothing"
    );
    assert!(
        max_abs_difference(&low_gain, &high_gain) > TOLERANCE,
        "the gain in the patch never reached the instance the mapper built (largest \
         difference {})",
        max_abs_difference(&low_gain, &high_gain)
    );
}

/// A grinder patch builds one amp whatever order the record draws, for
/// the pair the precedence law exists to order.
///
/// `neuralEnabled` and `engineMode` both write the amp's single
/// engine-mode slot — `neuralEnabled` through a boolean Circuit/Hybrid
/// choice and `engineMode` through `EngineMode::from_index`
/// (`crates/daw-dsp/src/grinder/neural.rs`) — so a record carrying both
/// settles on whichever landed last. `BuiltinEffectType::patch_precedence`
/// puts `neuralEnabled` first, so the render is `engineMode`'s: index 1
/// is Capture, which replaces the circuit preamp and tone stack outright,
/// and is audible against Circuit on any material — no neural model is
/// loaded, so Capture's own output is silence, the starkest difference
/// the two modes can render.
#[test]
fn a_grinder_patch_builds_one_amp_whatever_order_the_record_draws() {
    const TOLERANCE: f32 = 1e-6;
    /// Fresh draws of the same record. A `HashMap` seeds its iteration
    /// order per instance, so a mapper emitting in arrival order would
    /// pass a share of its runs.
    const DRAWS: usize = 16;

    fn render(parameter_values: Value) -> Vec<f32> {
        render_grinder_clip(parameter_values)
    }

    let record = json!({
        "neuralEnabled": 0.0,
        "engineMode": 1.0,
        "cabEnabled": 0.0
    });

    let first = render(record.clone());
    for draw in 0..DRAWS {
        assert_eq!(
            max_abs_difference(&render(record.clone()), &first),
            0.0,
            "draw {draw}: the same record rendered different samples"
        );
    }

    let engine_mode_alone = render(json!({ "engineMode": 1.0, "cabEnabled": 0.0 }));
    let neural_enabled_alone = render(json!({ "neuralEnabled": 0.0, "cabEnabled": 0.0 }));

    assert!(
        max_abs_difference(&first, &engine_mode_alone) <= TOLERANCE,
        "the exact engine mode did not win over the simplification that aliases it \
         (largest difference {})",
        max_abs_difference(&first, &engine_mode_alone)
    );
    assert!(
        max_abs_difference(&first, &neural_enabled_alone) > TOLERANCE,
        "neuralEnabled alone renders the same samples as engineMode, so this spec cannot \
         tell the two orders apart"
    );
}

/// A camelCase key is a grinder's own spelling, not a foreign case a
/// shape check must translate — it is admitted exactly like any
/// well-shaped name, whether the engine has it as a fixed automatable
/// slot (`inputGain`) or as one of the dynamically named neural
/// convolution weights (`neuralCustomConvWeight3_2`,
/// `crates/daw-dsp/src/grinder/neural.rs`).
#[test]
fn a_camel_case_grinder_key_is_admitted_by_shape() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-gri",
            "grinder",
            json!({ "inputGain": 3.0, "neuralCustomConvWeight3_2": 0.1 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("grinder's own vocabulary is spelled in camelCase");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "a grinder patch is applied control-side, not over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );
}
