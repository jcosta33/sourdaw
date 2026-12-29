mod helpers;

use crate::commands::graph::device::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::bacteria::helpers::{
    bacteria_registration, render_bacteria_clip, render_bacteria_clip_with_mod_assignments,
};
use crate::commands::graph::tests::device::{
    builtin_param_writes, inserted_chain_kinds, max_abs_difference,
};
use crate::commands::graph::tests::support::{
    batch, latency_declarations, map_unbound_batch, sample_pool, strip_state, strip_with_device,
};
use crate::commands::graph::wire::*;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::levain::LevainBankStore;
use daw_engine::scheduler::{GraphCommand, PluginCore};
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use serde_json::Value;
use std::collections::HashMap;

/// A bacteria device is registered as an insert: no note store, and an
/// `Effect` splice.
///
/// The same law [`a_crust_device_registers_as_an_effect_without_a_note_store`]
/// proves for the limiter, applied to the multi-effect:
/// `BuiltinEffectType::sounds_notes` is the one registry either decision
/// reads, and a creative multi-effect sounds nothing of its own.
#[test]
fn a_bacteria_device_registers_as_an_effect_without_a_note_store() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-bac", "bacteria", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a bacteria device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Bacteria(_), None)
        )),
        "the bacteria is not registered as a built-in body holding no note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Effect],
        "an insert spliced as a generator feeds the strip instead of processing it"
    );
}

/// A bacteria's patch is written into the instance on the mapping thread
/// and no `SetParam` command carries any of it.
///
/// The same law the instruments, crust and grinder are held to above, and
/// for the same reason: the command ring is finite, and a multi-effect's
/// record is its globals plus six bands' worth of band-prefixed names. It
/// carries one more reason of its own — one of the engine's names allocates
/// when it lands, and this thread is the only one allowed to run it
/// (`BACTERIA_CONTROL_THREAD_ONLY`, `crates/daw-engine/src/scheduler.rs`).
///
/// The render is what says the patch was applied rather than merely not
/// sent, and the oracle is the largest sample-by-sample difference between
/// two whole renders: a filter's output tracks its input on every sample,
/// it does not converge to a level.
#[test]
fn a_bacteria_patch_is_applied_control_side_and_carries_no_set_param_op() {
    const TOLERANCE: f32 = 1e-6;

    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-bac",
            "bacteria",
            json!({ "band0_filterEnabled": 1.0, "band0_filterCutoff": 200.0 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("one of the multi-effect's own names is a bacteria parameter address");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "the bacteria's patch was sent over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );

    let low_corner =
        render_bacteria_clip(json!({ "band0_filterEnabled": 1.0, "band0_filterCutoff": 200.0 }));
    let high_corner =
        render_bacteria_clip(json!({ "band0_filterEnabled": 1.0, "band0_filterCutoff": 18000.0 }));

    assert!(
        high_corner.iter().any(|&sample| sample.abs() > 0.0),
        "the open-corner render is silence, so the comparison below proves nothing"
    );
    assert!(
        max_abs_difference(&low_corner, &high_corner) > TOLERANCE,
        "the filter corner in the patch never reached the instance the mapper built \
         (largest difference {})",
        max_abs_difference(&low_corner, &high_corner)
    );
}

#[test]
fn bacteria_linear_revision_is_chosen_from_the_exact_raw_marker() {
    let patch = |revision: Option<f64>| {
        let mut values = json!({
            "bandCount": 2.0,
            "crossoverFreq1": 19726.0,
            "crossoverMode": 1.0,
            "globalRouting": 1.0,
            "band0_solo": 1.0
        });
        if let Some(value) = revision {
            values["linearCrossoverRevision"] = json!(value);
        }
        values
    };
    let legacy = render_bacteria_clip(patch(None));
    let unknown = render_bacteria_clip(patch(Some(3.0)));
    let rounds_to_two = render_bacteria_clip(patch(Some(2.00000001)));
    let corrected = render_bacteria_clip(patch(Some(2.0)));
    assert_eq!(legacy, unknown);
    assert_eq!(legacy, rounds_to_two);
    assert!(corrected.iter().any(|sample| sample.abs() > 0.01));
    assert!(max_abs_difference(&legacy, &corrected) > 0.01);
}

/// A bacteria device's `modAssignments` at construction reaches the same
/// instance `PluginCore::bacteria_with_patch` builds, and the row it
/// carries is audible: the mapper's own door for the table is
/// [`DevicePayload::mod_assignments`], not a `SetParam` command, so a
/// device registering the right body proves nothing about whether the
/// row was actually applied — only a render comparison does.
#[test]
fn a_bacteria_device_with_one_mod_assignment_row_maps_and_the_engine_plays_it() {
    const TOLERANCE: f32 = 1e-6;

    let mapped = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Bus",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                           "parameterValues": json!({}),
                           "modAssignments": [
                               { "sourceId": 0, "targetParam": 1, "amount": 0.8 }
                           ] } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a bacteria device carrying one mod-assignment row maps");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Bacteria(_), _)
        )),
        "the bacteria device did not register a built-in body"
    );

    let with_row = render_bacteria_clip_with_mod_assignments(
        json!({}),
        json!([ { "sourceId": 0, "targetParam": 1, "amount": 0.8 } ]),
    );
    let without_row = render_bacteria_clip_with_mod_assignments(json!({}), json!([]));
    assert!(
        max_abs_difference(&with_row, &without_row) > TOLERANCE,
        "a mod-assignment row present at construction never reached the built body \
         (largest difference {})",
        max_abs_difference(&with_row, &without_row)
    );
}

/// A bacteria device naming more rows than the engine's table holds at
/// construction refuses whole rather than silently truncating — the same
/// law [`MAX_BACTERIA_MOD_ASSIGNMENTS`] enforces on the immediate door.
#[test]
fn a_bacteria_device_naming_past_the_ceiling_of_mod_assignments_at_construction_refuses() {
    let rows: Vec<Value> = (0..MAX_BACTERIA_MOD_ASSIGNMENTS + 1)
        .map(|index| json!({ "sourceId": 0, "targetParam": 1, "amount": 0.01 * index as f64 }))
        .collect();

    let refusal = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Bus",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                           "parameterValues": json!({}),
                           "modAssignments": rows } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a mod-assignments table past the ceiling at construction must refuse");

    assert!(
        refusal.contains("d-bac") && refusal.contains("65"),
        "the refusal must name the device and the count, got: {refusal}"
    );
}

/// A bacteria device naming a mod-assignment row whose `source_id`
/// addresses no engine modulation source refuses whole at construction —
/// `BacteriaEngine::add_mod_assignment`
/// (`crates/daw-dsp/src/bacteria/engine.rs`) would otherwise drop just
/// that row with a bare `return` and silently admit the rest of the
/// table.
#[test]
fn a_bacteria_device_naming_a_mod_assignment_source_id_past_the_ceiling_at_construction_refuses() {
    let refusal = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Bus",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                           "parameterValues": json!({}),
                           "modAssignments": [
                               { "sourceId": 0, "targetParam": 1, "amount": 0.5 },
                               { "sourceId": BACTERIA_MOD_SOURCE_COUNT, "targetParam": 1,
                                 "amount": 0.5 }
                           ] } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a sourceId naming no engine source at construction must refuse");

    assert!(
        refusal.contains("d-bac") && refusal.contains("sourceId"),
        "the refusal must name the device and the field, got: {refusal}"
    );
}

/// A bacteria device naming a mod-assignment row whose `target_param`
/// addresses no engine modulation target refuses whole at construction,
/// for the same reason the `source_id` case above does.
#[test]
fn a_bacteria_device_naming_a_mod_assignment_target_param_past_the_ceiling_at_construction_refuses()
{
    let refusal = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Bus",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                           "parameterValues": json!({}),
                           "modAssignments": [
                               { "sourceId": 0, "targetParam": 1, "amount": 0.5 },
                               { "sourceId": 0, "targetParam": BACTERIA_MOD_TARGET_COUNT,
                                 "amount": 0.5 }
                           ] } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a targetParam naming no engine target at construction must refuse");

    assert!(
        refusal.contains("d-bac") && refusal.contains("targetParam"),
        "the refusal must name the device and the field, got: {refusal}"
    );
}

/// JSON syntax has no token for `NaN` or `Infinity` at all, so no wire
/// batch can ever spell this field non-finite directly that way. A finite
/// JSON double past `f32`'s range is a different story: it decodes to a
/// finite `f64` and only becomes an infinite `f32` once serde narrows it
/// into [`ModAssignmentPayload::amount`], which is exactly the wire path
/// [`a_bacteria_device_naming_a_mod_assignment_amount_past_f32_range_at_construction_refuses`]
/// exercises below with a literal `1e39`. This test instead constructs
/// the `f32::NAN` payload directly — the one non-finite value no JSON
/// literal can produce — to prove the type-level guard still refuses it.
#[test]
fn a_non_finite_mod_assignment_amount_refuses_at_the_type_level() {
    assert!(
        serde_json::from_str::<f32>("1e400").is_err(),
        "fixture: a JSON literal cannot carry a non-finite number at all"
    );

    let device = DevicePayload {
        grinder_model: None,
        id: "d-bac".to_string(),
        name: None,
        device_type: "bacteria".to_string(),
        bypassed: false,
        parameter_values: HashMap::new(),
        external_plugin_id: None,
        external_instance_id: None,
        sample_bank_key: None,
        mod_assignments: Some(vec![ModAssignmentPayload {
            source_id: 0,
            target_param: 1,
            amount: f32::NAN,
        }]),
    };
    let mut ops = Vec::new();
    let refusal = map_device(
        &device,
        &mut GraphRegistry::default(),
        true,
        MapEnv {
            sample_rate: 48_000.0,
            hosted: &mut HostedInstances::default(),
            attached_crumbs: &mut AttachedCrumbs::default(),
            levain_banks: &mut LevainBankStore::default(),
            ops: &mut ops,
        },
    )
    .expect_err("a non-finite mod-assignment amount must refuse");

    assert!(
        matches!(refusal, GraphRefusal::ForDevice { ref device_id, .. } if device_id == "d-bac"),
        "the refusal must name the device, got: {refusal:?}"
    );
    assert_eq!(
        refusal.to_string(),
        "device 'd-bac' modAssignments amount is not a finite number"
    );
}

/// A finite JSON double past `f32`'s range reaches this door on the wire:
/// `1e39` decodes cleanly into [`ModAssignmentPayload::amount`]'s `f64`
/// intermediate and only becomes `f32::INFINITY` once serde narrows the
/// field, so this refusal — unlike the type-level one above — is one a
/// real batch can actually trigger. The shared TypeScript helper
/// (`resolveMappedBacteriaModAssignments`/`mapBacteriaModAssignments`,
/// `src/modules/Bacteria/models/BacteriaModulationIds.ts`) is what keeps
/// a well-behaved caller from ever sending one — refusing the whole table
/// itself once a scaled amount is not finite as `f32` — so this door's
/// own refusal is defence in depth for untrusted IPC, not the mechanism a
/// product caller relies on (#4685 slice 2).
#[test]
fn a_bacteria_device_naming_a_mod_assignment_amount_past_f32_range_at_construction_refuses() {
    let refusal = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Bus",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                           "parameterValues": json!({}),
                           "modAssignments": [{ "sourceId": 0, "targetParam": 1, "amount": 1e39 }] } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a mod-assignment amount past f32 range must refuse");

    assert!(
        refusal.contains("d-bac") && refusal.contains("finite"),
        "the refusal must name the device and the reason, got: {refusal}"
    );
}

/// A bacteria declares the figure its engine reports, against the id the
/// registration just gave the graph.
///
/// The declaration has to follow the registration: the graph refuses a
/// latency for an id its effect table does not hold, and the ring applies
/// commands in the order they are pushed. The spectral stage is what makes
/// the figure worth reading — a whole 2048-sample overlap-add window
/// (`crates/daw-dsp/src/bacteria/stft.rs`) over the engine's own
/// unoversampled default.
///
/// The declaration carries no dry line, and that is read here rather than
/// left to the engine: a line is read on the bypassed pass alone, where
/// this body declares 0 and the pass hands the block on untouched, so a
/// line shipped from the mapper would be fed on every block the body ran
/// and read on none of them.
#[test]
fn a_bacteria_record_declares_the_latency_its_engine_reports() {
    const SPECTRAL_WINDOW: usize = 2_048;

    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-bac",
            "bacteria",
            json!({ "band0_spectralEnabled": 1.0 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a bacteria device has a native body");

    let (registration, effect_id) = bacteria_registration(&mapped.ops);
    let declarations = latency_declarations(&mapped.ops);

    assert_eq!(
        declarations.len(),
        1,
        "a bacteria's figure is declared once per registration: {declarations:?}"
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
        latency_frames, SPECTRAL_WINDOW,
        "the declared figure is not the one the record's engine reports"
    );
    assert!(
        !line_present,
        "the declaration ships a dry line no pass of this body ever reads"
    );
}

/// A default record is declared too, at the figure its own engine reports
/// for that record, and with no line.
///
/// The declaration is unconditional rather than shipped only for a
/// non-zero figure: a later write engaging a latent stage moves the figure
/// on the audio thread, and the graph has to have been told which id to
/// re-read it from. The default engine reports nothing, so the figure read
/// here is zero — and no line goes with it, because a line is read on the
/// bypassed pass alone and this body declares 0 there.
#[test]
fn a_default_bacteria_record_declares_its_default_figure_with_no_line() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-bac", "bacteria", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a bacteria device has a native body");

    assert_eq!(
        latency_declarations(&mapped.ops)
            .iter()
            .map(|(_, _, latency_frames, line_present)| (*latency_frames, *line_present))
            .collect::<Vec<_>>(),
        vec![(0, false)],
        "a default bacteria is not declared at its default figure without a line"
    );
}

/// A bypassed record declares zero, and ships no line.
///
/// A bypassed body delays nothing on either carrier, so declaring its
/// reported window would hold every route meeting this strip back by a
/// figure the strip's signal is not waiting for. Nor does a line stand in
/// the figure's place: the bypassed pass is already the identity for this
/// body, so a line would be dead weight on the audio thread rather than a
/// hold. The spectral stage is what makes the zero worth reading — a whole
/// 2048-sample window the same record declares un-bypassed.
#[test]
fn a_bypassed_bacteria_record_declares_zero_and_ships_no_line() {
    let mapped = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": true,
                           "parameterValues": { "band0_spectralEnabled": 1.0 } } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a bacteria device has a native body");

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
        "a bypassed bacteria is not declared at zero without a line"
    );
    assert!(
        declarations[0].0 < bypass_position,
        "the declaration lands at {} behind the bypass at {bypass_position}, so the graph \
         re-aims a figure the bypass has already answered",
        declarations[0].0
    );
}

/// A band-prefixed key is a bacteria's own spelling, not an address the
/// mapper has to decode — it is admitted exactly like any well-shaped
/// name, and the engine strips the prefix itself
/// (`BacteriaEngine::apply_param`, `crates/daw-dsp/src/bacteria/engine.rs`).
///
/// `band0_convolutionSeparation` is the longest name this vocabulary can
/// spell at 27 bytes, 13 under `BUILTIN_PARAM_NAME_CAPACITY`, and
/// `stepSeqVal_31` is the widest index of the engine's other dynamically
/// named family — the step sequencer's 32 steps. Both parse, so the
/// carrier needs no shape change to hold this body's vocabulary.
///
/// There is no precedence-draw spec beside this one, unlike crust's and
/// grinder's: `BACTERIA_PATCH_PRECEDENCE` is empty because no name in the
/// vocabulary rewrites another the same record may carry, so there is no
/// draw order for a spec to tell apart.
#[test]
fn a_band_prefixed_bacteria_key_is_admitted_by_shape() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-bac",
            "bacteria",
            json!({ "band0_convolutionSeparation": 0.7, "stepSeqVal_31": 0.25 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("bacteria's own vocabulary prefixes a band and indexes a step");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "a bacteria patch is applied control-side, not over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );
}
