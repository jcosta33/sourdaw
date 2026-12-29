use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::{
    bypass_writes, map_immediate, set_device_bypass_batch,
};
use crate::commands::graph::tests::support::{
    attached, batch, hosted_plugin_strip, map_bound_batch, registry_with_builtin_device,
    sample_pool, IMMEDIATE_PARAM_EFFECT_ID,
};
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand};

/// A mid-roll bypass crosses as one chain-level write at this device,
/// applied on the next callback drain — the op the scheduler already
/// answers, aimed at the chain slot the device is spliced into, in both
/// directions.
#[test]
fn set_device_bypass_at_a_builtin_emits_one_set_bypass_for_the_device() {
    for (bypassed, direction) in [(true, "into bypass"), (false, "out of it")] {
        let mut registry = registry_with_builtin_device("t1", "d-knead", BuiltinEffectType::Knead);

        let mapped = map_immediate(
            &set_device_bypass_batch("t1", "d-knead", bypassed),
            &mut registry,
        )
        .expect("a built-in the registry holds takes a bypass write");

        assert_eq!(
            bypass_writes(&mapped.ops),
            vec![(IMMEDIATE_PARAM_EFFECT_ID, bypassed)],
            "the toggle must reach the engine as one chain-level write {direction}"
        );
        assert_eq!(
            mapped.ops.len(),
            1,
            "a bypass is one op: no parameter write travels with it"
        );
    }
}

/// The same two address refusals every device-addressed command makes: a
/// device the registry does not hold, and one held on a different strip
/// than the batch claims.
#[test]
fn set_device_bypass_at_a_device_on_another_strip_is_refused() {
    let mut registry = registry_with_builtin_device("t1", "d-knead", BuiltinEffectType::Knead);

    let unknown = map_immediate(
        &set_device_bypass_batch("t1", "d-missing", true),
        &mut registry.clone(),
    )
    .expect_err("a device the registry does not hold must refuse the batch");
    assert!(
        unknown.contains("unknown device 'd-missing'"),
        "the refusal must name the device it could not resolve, got: {unknown}"
    );

    let wrong_strip = map_immediate(
        &set_device_bypass_batch("t2", "d-knead", true),
        &mut registry,
    )
    .expect_err("a device held on another strip must refuse the batch");
    assert!(
        wrong_strip.contains("is not on strip 't2'"),
        "the refusal must name the strip the batch claimed, got: {wrong_strip}"
    );
}

/// Bypass is graph state and does reach the engine: it is the one thing on
/// an engine-owned device the chain owns, because the chain is what skips
/// the instance.
#[test]
fn a_bypassed_engine_owned_device_carries_its_bypass_to_the_engine() {
    let mapped = map_bound_batch(
        &batch(hosted_plugin_strip(true, true)),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .expect("a bypassed hosted plugin binds like any other");
    assert!(
        mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetBypass(1_007, true))),
        "the bypass must reach the effect the chain runs"
    );
}
