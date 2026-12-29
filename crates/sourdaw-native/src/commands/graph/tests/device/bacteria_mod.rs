use crate::commands::graph::device::*;
use crate::commands::graph::registry::*;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand};
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;
use crate::commands::graph::tests::support::{batch, map_unbound_batch, sample_pool};


/// A registry already holding one mapped bacteria device, for the
/// immediate `set-device-mod-assignments` door's own tests: those write
/// against an already-built strip, the same way a live edit reaches an
/// already-playing session.
fn registry_with_mapped_bacteria(
    device_id: &str,
    track_id: &str,
    effect_id: usize,
) -> GraphRegistry {
    let mut registry = GraphRegistry::default();
    registry.strips.insert(
        track_id.to_string(),
        StripEntry {
            native_id: 1,
            kind: StripKind::Track,
            vca_multiplier: 1.0,
            soloed: false,
            solo_safe: false,
            vca_id: None,
            contributes_audio: true,
            device_ids: vec![device_id.to_string()],
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    registry.devices.insert(
        device_id.to_string(),
        DeviceEntry {
            native_effect_id: effect_id,
            strip_id: track_id.to_string(),
            origin: DeviceOrigin::Builtin(BuiltinEffectType::Bacteria),
            scoring_telemetry: None,
            fermenter_telemetry: None,
        },
    );
    registry
}


/// A 2-row `set-device-mod-assignments` write expands into the engine's
/// own clear-then-re-add, in row order: the table has no per-entry
/// removal, so every write replaces the whole thing.
#[test]
fn set_device_mod_assignments_with_two_rows_expands_into_clear_then_two_adds() {
    let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
    let mapped = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
              "assignments": [
                  { "sourceId": 0, "targetParam": 1, "amount": 0.5 },
                  { "sourceId": 1, "targetParam": 2, "amount": -0.25 }
              ] }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a 2-row mod-assignments write on a mapped bacteria device maps");

    assert!(
        matches!(
            mapped.ops.as_slice(),
            [
                GraphCommand::ClearModAssignments(7),
                GraphCommand::AddModAssignment {
                    effect_id: 7,
                    source_id: 0,
                    target_param: 1,
                    ..
                },
                GraphCommand::AddModAssignment {
                    effect_id: 7,
                    source_id: 1,
                    target_param: 2,
                    ..
                },
            ]
        ),
        "a 2-row write must expand into a clear followed by one add per row in order, got \
         {} ops",
        mapped.ops.len()
    );
}


/// An empty `set-device-mod-assignments` table clears and adds nothing
/// back — the door a user's last row removal reaches the engine through.
#[test]
fn set_device_mod_assignments_with_an_empty_table_yields_only_the_clear() {
    let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
    let mapped = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
              "assignments": [] }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("an empty mod-assignments write on a mapped bacteria device maps");

    assert!(
        matches!(
            mapped.ops.as_slice(),
            [GraphCommand::ClearModAssignments(7)]
        ),
        "an empty table must clear and add nothing back, got {} ops",
        mapped.ops.len()
    );
}


/// An unknown device refuses by name, exactly as every other immediate
/// device write does.
#[test]
fn set_device_mod_assignments_on_an_unknown_device_refuses() {
    let refusal = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-missing",
              "assignments": [] }
        ])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("an unknown device must refuse");

    assert!(
        refusal.contains("d-missing"),
        "the refusal must name the device, got: {refusal}"
    );
}


/// A device write naming a strip other than the one the device actually
/// sits on refuses by name, exactly as `set-device-parameters` does.
#[test]
fn set_device_mod_assignments_on_the_wrong_strip_refuses() {
    let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
    let refusal = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t-other", "deviceId": "d-bac",
              "assignments": [] }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a device write naming the wrong strip must refuse");

    assert!(
        refusal.contains("d-bac") && refusal.contains("t-other"),
        "the refusal must name the device and the strip it does not sit on, got: {refusal}"
    );
}


/// A non-bacteria built-in has no engine table this door could ever
/// address, so it refuses by name rather than silently doing nothing.
#[test]
fn set_device_mod_assignments_on_a_non_bacteria_builtin_refuses() {
    let mut registry = GraphRegistry::default();
    registry.strips.insert(
        "t1".to_string(),
        StripEntry {
            native_id: 1,
            kind: StripKind::Track,
            vca_multiplier: 1.0,
            soloed: false,
            solo_safe: false,
            vca_id: None,
            contributes_audio: true,
            device_ids: vec!["d-glu".to_string()],
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    registry.devices.insert(
        "d-glu".to_string(),
        DeviceEntry {
            native_effect_id: 3,
            strip_id: "t1".to_string(),
            origin: DeviceOrigin::Builtin(BuiltinEffectType::Gluten),
            scoring_telemetry: None,
            fermenter_telemetry: None,
        },
    );

    let refusal = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-glu",
              "assignments": [] }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a non-bacteria built-in must refuse a mod-assignments write");

    assert!(
        refusal.contains("d-glu") && refusal.contains("not a bacteria"),
        "the refusal must name the device and the reason, got: {refusal}"
    );
}


/// A table past the ceiling on the immediate door refuses whole, the same
/// as it does at construction.
#[test]
fn set_device_mod_assignments_past_the_ceiling_refuses() {
    let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
    let rows: Vec<Value> = (0..MAX_BACTERIA_MOD_ASSIGNMENTS + 1)
        .map(|index| json!({ "sourceId": 0, "targetParam": 1, "amount": 0.01 * index as f64 }))
        .collect();

    let refusal = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
              "assignments": rows }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("65 rows on the immediate door must refuse");

    assert!(
        refusal.contains("65"),
        "the refusal must name the count past the ceiling, got: {refusal}"
    );
}


/// A `sourceId` naming no engine modulation source refuses the whole live
/// door write, the same law the construction-time check enforces —
/// `BacteriaEngine::add_mod_assignment`
/// (`crates/daw-dsp/src/bacteria/engine.rs`) would otherwise drop just
/// that row with a bare `return` and admit the rest of the batch alone.
#[test]
fn set_device_mod_assignments_with_a_source_id_naming_no_engine_source_refuses() {
    let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
    let refusal = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
              "assignments": [
                  { "sourceId": BACTERIA_MOD_SOURCE_COUNT, "targetParam": 1, "amount": 0.5 }
              ] }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a sourceId naming no engine source on the live door must refuse");

    assert!(
        refusal.contains("sourceId") && refusal.contains("d-bac"),
        "the refusal must name the field and the device, got: {refusal}"
    );
}


/// A `targetParam` naming no engine modulation target refuses the whole
/// live door write, for the same reason the `sourceId` case above does.
#[test]
fn set_device_mod_assignments_with_a_target_param_naming_no_engine_target_refuses() {
    let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
    let refusal = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
              "assignments": [
                  { "sourceId": 0, "targetParam": BACTERIA_MOD_TARGET_COUNT, "amount": 0.5 }
              ] }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a targetParam naming no engine target on the live door must refuse");

    assert!(
        refusal.contains("targetParam") && refusal.contains("d-bac"),
        "the refusal must name the field and the device, got: {refusal}"
    );
}


/// The ids one below each ceiling name the last real engine source and
/// target, so a row carrying both maps rather than refuses — the
/// boundary the two refusal tests above approach from the other side.
#[test]
fn set_device_mod_assignments_at_the_source_and_target_boundary_is_accepted() {
    let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
    let mapped = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
              "assignments": [
                  { "sourceId": BACTERIA_MOD_SOURCE_COUNT - 1,
                    "targetParam": BACTERIA_MOD_TARGET_COUNT - 1, "amount": 0.5 }
              ] }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a row at the boundary of both ceilings must map");

    assert!(
        matches!(
            mapped.ops.as_slice(),
            [
                GraphCommand::ClearModAssignments(7),
                GraphCommand::AddModAssignment {
                    effect_id: 7,
                    source_id,
                    target_param,
                    ..
                },
            ] if *source_id as usize == BACTERIA_MOD_SOURCE_COUNT - 1
                && *target_param as usize == BACTERIA_MOD_TARGET_COUNT - 1
        ),
        "a boundary row must map to a clear plus one add carrying those ids, got {} ops",
        mapped.ops.len()
    );
}


/// The live door's own mirror of the construction-time refusal
/// (`a_bacteria_device_naming_a_mod_assignment_amount_past_f32_range_at_construction_refuses`
/// above): `1e39` decodes cleanly into `ModAssignmentPayload::amount`'s
/// `f64` intermediate and only becomes `f32::INFINITY` once serde narrows
/// the field, so an edit landing on a device already mapped must refuse
/// it exactly as construction does, rather than forwarding an infinite
/// amount into `GraphCommand::AddModAssignment`.
#[test]
fn set_device_mod_assignments_with_an_amount_past_f32_range_refuses() {
    let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
    let refusal = map_unbound_batch(
        &batch(json!([
            { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
              "assignments": [{ "sourceId": 0, "targetParam": 1, "amount": 1e39 }] }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a mod-assignment amount past f32 range on the live door must refuse");

    assert!(
        refusal.contains("finite"),
        "the refusal must name the reason, got: {refusal}"
    );
}


/// A 65th identical modulation-assignment row accepted would change the
/// engine's accumulated offset for the target every one of these rows
/// shares (`param_offsets[target] += source * amount`,
/// `crates/daw-dsp/src/bacteria/engine.rs`), so a render that ends up
/// bit-identical between a 64-row and a 65-row table proves the real
/// engine refused the 65th — which is what [`MAX_BACTERIA_MOD_ASSIGNMENTS`]
/// claims happens, without this crate ever reading `daw_dsp`'s own
/// (private) ceiling to check the two agree.
#[test]
fn a_bacteria_mod_assignment_table_past_the_mirrored_ceiling_is_refused_by_the_engine_too() {
    const RATE: f32 = 48_000.0;
    // LFO1 -> band0 gain; LFO1 free-runs every sample regardless of
    // whatever else the engine is doing, so its contribution never
    // depends on anything but the assignment table itself.
    let row = (0u8, 1u16, 0.9f32);
    let sixty_four: Vec<(u8, u16, f32)> = vec![row; MAX_BACTERIA_MOD_ASSIGNMENTS];
    let mut sixty_five = sixty_four.clone();
    sixty_five.push(row);

    let render = |rows: &[(u8, u16, f32)]| {
        let mut engine = daw_dsp::bacteria::engine::BacteriaEngine::new(RATE);
        for &(source_id, target_param, amount) in rows {
            engine.add_mod_assignment(source_id, target_param, amount);
        }
        let mut left = vec![0.3f32; 256];
        let mut right = vec![0.3f32; 256];
        engine.process_block(&mut left, &mut right);
        (left, right)
    };

    assert_eq!(
        render(&sixty_four),
        render(&sixty_five),
        "a 65th mod-assignment row changed the render, so the engine did not refuse it at \
         this crate's mirrored ceiling of {MAX_BACTERIA_MOD_ASSIGNMENTS}"
    );
}


/// Proves [`BACTERIA_MOD_SOURCE_COUNT`] against the real (private) engine
/// ceiling without reading it, the same way the row-count mirror proof
/// above does: render A is 64 valid rows filling the table; render B
/// replaces one interior row with a `source_id` at the mirrored ceiling —
/// an address `BacteriaEngine::add_mod_assignment` refuses, so the row
/// after it takes the freed 64th slot and B ends up identical to A;
/// render C instead uses `source_id` one below the ceiling — an address
/// the engine accepts, so that row itself consumes the 64th slot and the
/// row after it is dropped for the table being full, changing the render.
/// A mirror one too high would make B differ from A (the engine would
/// have accepted the address B means to test); one too low would make C
/// match A (the engine would have refused it too).
#[test]
fn a_bacteria_mod_assignment_source_id_past_the_mirrored_ceiling_is_refused_by_the_engine_too() {
    const RATE: f32 = 48_000.0;
    // LFO1 -> band0 gain; LFO1 free-runs every sample regardless of
    // whatever else the engine is doing, so its contribution never
    // depends on anything but the assignment table itself.
    let valid_row = (0u8, 1u16, 0.9f32);

    let render = |rows: &[(u8, u16, f32)]| {
        let mut engine = daw_dsp::bacteria::engine::BacteriaEngine::new(RATE);
        for &(source_id, target_param, amount) in rows {
            engine.add_mod_assignment(source_id, target_param, amount);
        }
        let mut left = vec![0.3f32; 256];
        let mut right = vec![0.3f32; 256];
        engine.process_block(&mut left, &mut right);
        (left, right)
    };

    let a: Vec<(u8, u16, f32)> = vec![valid_row; 64];

    let mut b: Vec<(u8, u16, f32)> = vec![valid_row; 63];
    b.push((BACTERIA_MOD_SOURCE_COUNT as u8, 1, 0.9));
    b.push(valid_row);

    let mut c: Vec<(u8, u16, f32)> = vec![valid_row; 63];
    c.push((BACTERIA_MOD_SOURCE_COUNT as u8 - 1, 1, 0.0));
    c.push(valid_row);

    assert_eq!(
        render(&a),
        render(&b),
        "the engine accepted a sourceId at the mirrored ceiling of \
         {BACTERIA_MOD_SOURCE_COUNT}, so this crate's mirror is stale"
    );
    assert_ne!(
        render(&a),
        render(&c),
        "the engine refused a sourceId one below the mirrored ceiling of \
         {BACTERIA_MOD_SOURCE_COUNT}, so this crate's mirror is stale"
    );
}


/// Proves [`BACTERIA_MOD_TARGET_COUNT`] against the real (private) engine
/// ceiling, by the same construction
/// [`a_bacteria_mod_assignment_source_id_past_the_mirrored_ceiling_is_refused_by_the_engine_too`]
/// uses for `source_id`, varying `target_param` instead.
#[test]
fn a_bacteria_mod_assignment_target_param_past_the_mirrored_ceiling_is_refused_by_the_engine_too() {
    const RATE: f32 = 48_000.0;
    let valid_row = (0u8, 1u16, 0.9f32);

    let render = |rows: &[(u8, u16, f32)]| {
        let mut engine = daw_dsp::bacteria::engine::BacteriaEngine::new(RATE);
        for &(source_id, target_param, amount) in rows {
            engine.add_mod_assignment(source_id, target_param, amount);
        }
        let mut left = vec![0.3f32; 256];
        let mut right = vec![0.3f32; 256];
        engine.process_block(&mut left, &mut right);
        (left, right)
    };

    let a: Vec<(u8, u16, f32)> = vec![valid_row; 64];

    let mut b: Vec<(u8, u16, f32)> = vec![valid_row; 63];
    b.push((0, BACTERIA_MOD_TARGET_COUNT as u16, 0.9));
    b.push(valid_row);

    let mut c: Vec<(u8, u16, f32)> = vec![valid_row; 63];
    c.push((0, BACTERIA_MOD_TARGET_COUNT as u16 - 1, 0.0));
    c.push(valid_row);

    assert_eq!(
        render(&a),
        render(&b),
        "the engine accepted a targetParam at the mirrored ceiling of \
         {BACTERIA_MOD_TARGET_COUNT}, so this crate's mirror is stale"
    );
    assert_ne!(
        render(&a),
        render(&c),
        "the engine refused a targetParam one below the mirrored ceiling of \
         {BACTERIA_MOD_TARGET_COUNT}, so this crate's mirror is stale"
    );
}
