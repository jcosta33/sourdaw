use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::{
    builtin_param_writes, immediate_writes, inserted_chain_kinds, map_immediate,
    max_abs_difference, render_builtin_clip, set_device_parameters_batch, settled_peak,
};
use crate::commands::graph::tests::support::{
    batch, latency_declarations, map_unbound_batch, registry_with_builtin_device, sample_pool,
    strip_with_device, IMMEDIATE_PARAM_EFFECT_ID,
};
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use daw_engine::timeline::{BuiltinParamName, DeviceKind, DeviceParam};
use serde_json::json;
use serde_json::Value;

/// Mirrors [`gluten_write`] for the crust fixtures below, for the reason
/// given there: the wrapper is the same for any built-in that answers to
/// [`BuiltinParamName`], and a crust spec asserting through a wrapper
/// named after another device would misname what it asserts.
fn crust_write(key: &str, value: f32) -> (usize, DeviceParam, f32) {
    let name = BuiltinParamName::parse(key).expect("the fixture keys are well-shaped names");
    (
        IMMEDIATE_PARAM_EFFECT_ID,
        DeviceParam::BuiltinNamed(name),
        value,
    )
}

/// A crust batch routes `style` first, whatever order the wire record
/// draws — the same law
/// [`set_device_parameters_routes_a_fermenter_batch_through_active_layer_first`]
/// proves for the fermenter's own routing key, applied to the one name
/// that aliases another of crust's.
///
/// `style` and `algorithm` both write the limiter's single algorithm
/// slot, so `style` leading is what leaves `algorithm` — the exact pick —
/// to land last of the two.
#[test]
fn set_device_parameters_routes_a_crust_batch_style_first() {
    /// Fresh draws of the same record. A `HashMap` seeds its iteration
    /// order per instance, so a mapper emitting in arrival order would pass
    /// a share of its runs.
    const DRAWS: usize = 16;

    let record = json!({
        "algorithm": 5.0,
        "style": 2.0,
        "ceiling": -6.0,
        "gain": 12.0
    });
    let expected = vec![
        crust_write("style", 2.0),
        crust_write("algorithm", 5.0),
        crust_write("ceiling", -6.0),
        crust_write("gain", 12.0),
    ];

    for draw in 0..DRAWS {
        let mut registry = registry_with_builtin_device("t1", "d-cru", BuiltinEffectType::Crust);
        let mapped = map_immediate(
            &set_device_parameters_batch("t1", "d-cru", record.clone()),
            &mut registry,
        )
        .expect("a crust answers to its own names");

        assert_eq!(
            immediate_writes(&mapped.ops),
            expected,
            "draw {draw}: `style` must lead, and the rest must follow in name order"
        );
    }
}

/// A crust device is registered as an insert: no note store, and an
/// `Effect` splice.
///
/// Both halves follow from `BuiltinEffectType::sounds_notes`, which is the
/// one registry either decision reads. A store on a limiter would be a
/// sink nothing can ever schedule at, and a `Generator` splice would sum
/// the limiter's output into the strip beside the signal it was meant to
/// replace.
#[test]
fn a_crust_device_registers_as_an_effect_without_a_note_store() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-cru", "crust", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a crust device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Crust(_), None)
        )),
        "the crust is not registered as a built-in body holding no note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Effect],
        "an insert spliced as a generator feeds the strip instead of processing it"
    );
}

/// [`render_builtin_clip`] for a crust over sustained material 12 dB of
/// input gain puts far above any ceiling the patches below name — a
/// limiter handed a signal under its ceiling renders its input whatever it
/// is set to.
fn render_crust_clip(parameter_values: Value) -> Vec<f32> {
    render_builtin_clip("crust", "d-cru", parameter_values, vec![0.9; 48_000])
}

/// Material that is far over the ceiling for the first half of the clip
/// and far under it for the second.
///
/// A limiter on a sustained level settles at its ceiling whatever its
/// envelope, so two algorithms render the same samples there. The step is
/// what makes the envelope observable: the gain has to travel back to
/// unity across the quiet half, and how long that takes is the algorithm.
fn crust_step_material() -> Vec<f32> {
    (0..48_000)
        .map(|frame| if frame < 2_400 { 0.9 } else { 0.05 })
        .collect()
}

/// A crust's patch is written into the instance on the mapping thread and
/// no `SetParam` command carries any of it.
///
/// The same law the instruments are held to above, and for the same
/// reason: a patch is some thirty of the limiter's own parameters per
/// strip and the command ring is finite. The render is what says the patch
/// was applied rather than merely not sent — the ceiling is the level
/// everything settles at, so two ceilings over the same material are two
/// settled levels, and a patch that reached nothing would give one.
#[test]
fn a_crust_patch_is_applied_control_side_and_carries_no_set_param_op() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-cru",
            "crust",
            json!({ "gain": 12.0, "ceiling": -18.0 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("one of the limiter's own names is a crust parameter address");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "the crust's patch was sent over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );

    let high_ceiling = settled_peak(&render_crust_clip(json!({ "gain": 12.0, "ceiling": -0.3 })));
    let low_ceiling = settled_peak(&render_crust_clip(
        json!({ "gain": 12.0, "ceiling": -18.0 }),
    ));

    assert!(
        high_ceiling > 0.0,
        "the higher-ceiling render settles at silence, so the comparison below proves nothing"
    );
    assert!(
        low_ceiling < high_ceiling,
        "the ceiling in the patch never reached the instance the mapper built: it settles \
         at {low_ceiling} where the higher ceiling settles at {high_ceiling}"
    );
}

/// A crust patch builds one limiter whatever order the record draws, for
/// the pair the precedence law exists to order.
///
/// `style` and `algorithm` both write the limiter's one algorithm slot —
/// `style` through `Algorithm::from_style_index` and `algorithm` through
/// `Algorithm::from_index` (`crates/daw-dsp/src/crust/params.rs`) — so a
/// record carrying both settles on whichever landed last.
/// `BuiltinEffectType::patch_precedence` puts `style` first, so the render
/// is `algorithm`'s: style 2 is `Wall` and algorithm 5 is `Bus`, and the
/// two release over 12 ms and 260 ms respectively, which is what the
/// quiet half of [`crust_step_material`] is long enough to show.
///
/// The oracle is the whole render rather than a settled peak: both
/// algorithms hold the same ceiling over the hot half, and it is the
/// journey back to unity over the quiet half that separates them.
#[test]
fn a_crust_patch_builds_one_limiter_whatever_order_the_record_draws() {
    const TOLERANCE: f32 = 1e-6;
    /// Fresh draws of the same record. A `HashMap` seeds its iteration
    /// order per instance, so a mapper emitting in arrival order would
    /// pass a share of its runs.
    const DRAWS: usize = 16;

    fn render(parameter_values: Value) -> Vec<f32> {
        render_builtin_clip("crust", "d-cru", parameter_values, crust_step_material())
    }

    let record = json!({
        "gain": 12.0,
        "ceiling": -6.0,
        "style": 2.0,
        "algorithm": 5.0
    });

    let first = render(record.clone());
    for draw in 0..DRAWS {
        assert_eq!(
            max_abs_difference(&render(record.clone()), &first),
            0.0,
            "draw {draw}: the same record rendered different samples"
        );
    }

    let algorithm_alone = render(json!({ "gain": 12.0, "ceiling": -6.0, "algorithm": 5.0 }));
    let style_alone = render(json!({ "gain": 12.0, "ceiling": -6.0, "style": 2.0 }));

    assert!(
        max_abs_difference(&first, &algorithm_alone) <= TOLERANCE,
        "the exact algorithm did not win over the style that aliases it (largest \
         difference {})",
        max_abs_difference(&first, &algorithm_alone)
    );
    assert!(
        max_abs_difference(&first, &style_alone) > TOLERANCE,
        "the style alone renders the same samples as the algorithm, so this spec cannot \
         tell the two orders apart"
    );
}

/// A crust declares nothing.
///
/// Its engine reports no latency of its own, and only a body that reports
/// one has anything to declare: a figure published for a device that
/// delays nothing would hold every other route on the strip back by it.
#[test]
fn a_crust_record_declares_no_latency() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-crust", "crust", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a crust device has a native body");

    assert!(
        latency_declarations(&mapped.ops).is_empty(),
        "the limiter declared a latency: {:?}",
        latency_declarations(&mapped.ops)
    );
}
