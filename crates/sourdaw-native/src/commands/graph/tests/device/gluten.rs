use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::{
    builtin_param_writes, immediate_writes, inserted_chain_kinds, map_immediate,
    render_builtin_clip, set_device_parameters_batch, settled_peak,
};
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, registry_with_builtin_device, sample_pool, strip_with_device,
    IMMEDIATE_PARAM_EFFECT_ID,
};
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use daw_engine::timeline::{BuiltinParamName, DeviceKind, DeviceParam};
use serde_json::json;
use serde_json::Value;

/// Mirrors [`fermenter_write`] for the gluten fixtures below — the wrapper
/// is the same for any built-in that answers to [`BuiltinParamName`], but
/// naming it after the fermenter in a gluten test would misname what it
/// asserts.
fn gluten_write(key: &str, value: f32) -> (usize, DeviceParam, f32) {
    let name = BuiltinParamName::parse(key).expect("the fixture keys are well-shaped names");
    (
        IMMEDIATE_PARAM_EFFECT_ID,
        DeviceParam::BuiltinNamed(name),
        value,
    )
}

/// A gluten batch routes `style`, `topology`, `amount` and `vca_type`
/// first, in that order — `style` leads because the engine's style write
/// also selects the style's own topology, so the explicit `topology`
/// behind it wins (#4709), and `vca_type` leads the explicit
/// `vca_character` behind it so a Color turned after the type wins —
/// whatever order the wire record draws — the same law
/// [`set_device_parameters_routes_a_fermenter_batch_through_active_layer_first`]
/// proves for the fermenter's own routing key, applied to gluten's
/// macros instead of one.
#[test]
fn set_device_parameters_routes_a_gluten_batch_macros_first() {
    /// Fresh draws of the same record. A `HashMap` seeds its iteration
    /// order per instance, so a mapper emitting in arrival order would pass
    /// a share of its runs.
    const DRAWS: usize = 16;

    let record = json!({
        "threshold": -18.0,
        "amount": 50.0,
        "style": 0.0,
        "topology": 0.0,
        "ratio": 4.0,
        "vca_character": 0.02,
        "vca_type": 2.0
    });
    let expected = vec![
        gluten_write("style", 0.0),
        gluten_write("topology", 0.0),
        gluten_write("amount", 50.0),
        gluten_write("vca_type", 2.0),
        gluten_write("ratio", 4.0),
        gluten_write("threshold", -18.0),
        gluten_write("vca_character", 0.02),
    ];

    for draw in 0..DRAWS {
        let mut registry = registry_with_builtin_device("t1", "d-glu", BuiltinEffectType::Gluten);
        let mapped = map_immediate(
            &set_device_parameters_batch("t1", "d-glu", record.clone()),
            &mut registry,
        )
        .expect("a gluten answers to its own names");

        assert_eq!(
            immediate_writes(&mapped.ops),
            expected,
            "draw {draw}: the macros must lead in precedence order, and the rest must \
             follow in name order"
        );
    }
}

/// A gluten device is registered as an insert: no note store, and an
/// `Effect` splice.
///
/// Both halves follow from `BuiltinEffectType::sounds_notes`, which is the
/// one registry either decision reads. A store on a compressor would be a
/// sink nothing can ever schedule at, and a `Generator` splice would sum
/// the compressor's output into the strip beside the signal it was meant
/// to replace.
#[test]
fn a_gluten_device_registers_as_an_effect_without_a_note_store() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-glu", "gluten", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a gluten device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Gluten(_), None)
        )),
        "the gluten is not registered as a built-in body holding no note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Effect],
        "an insert spliced as a generator feeds the strip instead of processing it"
    );
}

/// [`render_builtin_clip`] for a gluten, over material hot enough to sit
/// above any threshold the patch names — a compressor handed a signal
/// under its threshold renders its input whatever it is set to.
fn render_gluten_clip(parameter_values: Value) -> Vec<f32> {
    render_builtin_clip("gluten", "d-glu", parameter_values, vec![0.9; 48_000])
}

/// A gluten's patch is written into the instance on the mapping thread and
/// no `SetParam` command carries any of it.
///
/// The same law the instruments are held to above, and for the same
/// reason: a patch is some forty-five of the compressor's own parameters
/// per strip and the command ring is finite. The render is what says the
/// patch was applied rather than merely not sent — a lower threshold at a
/// higher ratio is more gain reduction, so a patch that reached nothing
/// settles at the level an unpatched compressor settles at.
#[test]
fn a_gluten_patch_is_applied_control_side_and_carries_no_set_param_op() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-glu",
            "gluten",
            json!({ "threshold": -40.0, "ratio": 8.0 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("one of the compressor's own names is a gluten parameter address");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "the gluten's patch was sent over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );

    let unpatched = settled_peak(&render_gluten_clip(json!({})));
    let patched = settled_peak(&render_gluten_clip(
        json!({ "threshold": -40.0, "ratio": 8.0 }),
    ));

    assert!(
        unpatched > 0.0,
        "the unpatched render settles at silence, so the comparison below proves nothing"
    );
    assert!(
        patched < unpatched,
        "the patch never reached the instance the mapper built: it settles at {patched} \
         where an unpatched compressor settles at {unpatched}"
    );
}

/// A gluten's `amount` macro lands before the names it rewrites, even
/// though the record it travels in crosses as a `HashMap` with no order
/// of its own.
///
/// `amount` writes `threshold` and `ratio` on every topology, so a
/// record naming all three settles wherever the explicit `threshold` and
/// `ratio` land it, not wherever `amount`'s own macro computation would —
/// which is what proves the record reached
/// [`BuiltinEffectType::patch_precedence`]'s route rather than being
/// applied in whatever order the map drew it in. The decisive probe for
/// the ordering law itself is the scheduler's own parity spec
/// (`a_hosted_gluten_renders_the_worklet_samples_for_the_same_material`);
/// this only proves the control-side route reaches it.
#[test]
fn a_gluten_macro_lands_before_the_names_it_rewrites() {
    const TOLERANCE: f32 = 1e-6;

    let with_explicit_override = settled_peak(&render_gluten_clip(
        json!({ "amount": 100.0, "threshold": -18.0, "ratio": 4.0 }),
    ));
    let explicit_alone = settled_peak(&render_gluten_clip(
        json!({ "threshold": -18.0, "ratio": 4.0 }),
    ));
    let macro_alone = settled_peak(&render_gluten_clip(json!({ "amount": 100.0 })));

    assert!(
        (with_explicit_override - explicit_alone).abs() <= TOLERANCE,
        "the explicit threshold/ratio did not win over the macro: {with_explicit_override} \
         vs {explicit_alone}"
    );
    assert!(
        (with_explicit_override - macro_alone).abs() > TOLERANCE,
        "the macro alone settles at the same level as the explicit override, so this spec \
         cannot tell the two orders apart"
    );
}

/// A gluten patch plays the VCA Color the record saves whatever order the
/// record draws.
///
/// `vca_character` and `vca_type` both write the VCA's own `vca_k2`
/// (`vca.rs:159-169`). `vca_type` is one of `GLUTEN_MACRO_KEYS`, so the
/// precedence law lands it ahead of the explicit `vca_character` and the
/// Color turned after the type wins, as the web host's replay does;
/// `resolved_param_writes` reads the record in name order regardless,
/// which is why every draw below renders the same samples.
#[test]
fn a_gluten_patch_builds_one_compressor_whatever_order_the_record_draws() {
    const TOLERANCE: f32 = 1e-6;
    /// Fresh draws of the same record. A `HashMap` seeds its iteration
    /// order per instance, so a mapper emitting in arrival order would
    /// pass a share of its runs.
    const DRAWS: usize = 16;

    let record = json!({
        "vca_character": 0.02,
        "vca_type": 0.0,
        "threshold": -30.0,
        "ratio": 8.0
    });

    let first = settled_peak(&render_gluten_clip(record.clone()));
    for draw in 0..DRAWS {
        let peak = settled_peak(&render_gluten_clip(record.clone()));
        assert_eq!(
            peak, first,
            "draw {draw}: the same record rendered a different peak"
        );
    }

    let type_alone = settled_peak(&render_gluten_clip(
        json!({ "vca_type": 0.0, "threshold": -30.0, "ratio": 8.0 }),
    ));
    let character_alone = settled_peak(&render_gluten_clip(
        json!({ "vca_character": 0.02, "threshold": -30.0, "ratio": 8.0 }),
    ));

    assert!(
        (first - character_alone).abs() <= TOLERANCE,
        "the explicit character did not win over the type preset: {first} vs {character_alone}"
    );
    assert!(
        (first - type_alone).abs() > TOLERANCE,
        "the type preset alone settles at the same level as the explicit character, so this \
         spec cannot tell the two orders apart: {first} vs {type_alone}"
    );
}

/// An ill-shaped key refuses a contributing strip — the fixture's
/// `contributesAudio` is `true` — naming the device and the key.
///
/// Shape refuses only characters no built-in spells; a camelCase
/// descriptor id reaching a snake_case engine is now that engine's silent
/// no-op, as the carrier's doc always said and as the web worklet does,
/// and the renderer's per-body tables plus `descriptorEngineParamWeld.spec.ts`
/// are what keep the translation right.
#[test]
fn an_ill_shaped_gluten_key_is_refused_by_shape() {
    let refusal = map_unbound_batch(
        &batch(strip_with_device(
            "d-glu",
            "gluten",
            json!({ "auto-makeup": 1 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a key shaped unlike one of the compressor's names must refuse");

    assert!(
        refusal.contains("auto-makeup") && refusal.contains("d-glu"),
        "the refusal must name the key and the device, got: {refusal}"
    );
}
