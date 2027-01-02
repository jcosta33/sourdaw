use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::{
    attached_crumbs_lookup, bypass_writes, crumbs_strip, device_param_stamps, map_crumbs_batch,
    set_device_bypass_batch, CRUMBS_PLUGIN_ID,
};
use crate::commands::graph::tests::support::{
    batch, device_hold, inserted_effect_ids, note_at, only_note_op, sample_pool,
    schedule_midi_batch, send_midi_note_batch, strip_state,
};
use crate::commands::graph::wire::{
    DeviceParameterTargetPayload, DeviceParameterWritePayload, GraphBatchPayload,
    GraphCommandPayload,
};
use crate::host::native_bridge::crumbs_param_to_id;
use daw_dsp::crumbs::types::CrumbsParam;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::DeviceParamTarget;
use serde_json::json;

/// And a strip the mix does not carry omits the sampler even when the
/// engine does hold its instance.
///
/// `contributesAudio: false` is the renderer saying this strip stays on Web
/// Audio — it holds something the native side cannot build, and the strip is
/// mapped only to keep the routing graph faithful. Spliced here, one pad hit
/// would sound in both engines at once: the pad IPC is unconditional, the
/// web twin is ungated for a strip the native side does not carry, and
/// nothing past the mapper reads a strip's contributes flag. The instance
/// keeps running detached, draining its rings, and the strip's report says
/// the device is absent — the same omission the unattached miss takes.
#[test]
fn a_crumbs_device_on_a_strip_the_mix_does_not_carry_is_omitted_rather_than_spliced() {
    let mut registry = GraphRegistry::default();
    let mapped = map_crumbs_batch(
        &batch(crumbs_strip(false, false, json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a silent strip maps; it just carries no sampler");

    assert_eq!(
        mapped.reports[0].device_ids,
        Vec::<String>::new(),
        "the report is an observation: the omitted device is visibly absent"
    );
    assert!(
        inserted_effect_ids(&mapped.ops).is_empty(),
        "nothing may splice the instance into a chain the mix never renders"
    );
    assert!(
        bypass_writes(&mapped.ops).is_empty(),
        "and no write may address it at that id either"
    );
    assert!(
        !registry.has_device("d-crumbs"),
        "an omitted device charges no chain slot"
    );
}

/// A spliced Crumbs device is a MIDI sink, because the registration that
/// homed it carried a note store unconditionally — so both MIDI commands
/// address the instance's own plugin id rather than refusing for want of a
/// store.
#[test]
fn a_spliced_crumbs_device_takes_schedule_midi_and_a_live_note() {
    let mut registry = GraphRegistry::default();
    map_crumbs_batch(
        &batch(crumbs_strip(true, false, json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("the strip splices the sampler");

    let scheduled = map_crumbs_batch(
        &schedule_midi_batch("pads", "d-crumbs", json!([note_at(0.25, 60, 1)])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a spliced sampler holds a note store, so scheduling at it maps");
    let GraphCommand::ScheduleMidiNotes { plugin_id, notes } = &scheduled.ops[0] else {
        panic!("schedule-midi must map onto ScheduleMidiNotes");
    };
    assert_eq!(*plugin_id, CRUMBS_PLUGIN_ID);
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].event.note, 60);

    let live = map_crumbs_batch(
        &send_midi_note_batch("pads", "d-crumbs", 60, 100, 0, true),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a live note at a spliced sampler maps");
    let (plugin_id, event) = only_note_op(&live.ops);
    assert_eq!(plugin_id, CRUMBS_PLUGIN_ID);
    assert_eq!(event.note, 60);
    assert!(event.is_note_on);
}

/// Crumbs parameter names are the sampler's own vocabulary and travel over
/// `set_crumbs_param`, so a batch naming one must map rather than refuse —
/// holding them against `DeviceParam::from_name` would decline every batch
/// a Crumbs panel writes into.
#[test]
fn a_spliced_crumbs_parameter_write_is_not_a_refusal() {
    let mapped = map_crumbs_batch(
        &batch(crumbs_strip(
            true,
            false,
            json!({ "grainSize": 0.2, "spray": 0.75, "pitch": -12.0 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a Crumbs parameter name must not be held against the built-in vocabulary");
    assert!(
        !mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetParam(CRUMBS_PLUGIN_ID, ..))),
        "the graph carries the sampler's place in the chain and its bypass, never its \
         parameters: those travel over set_crumbs_param"
    );
}

/// Bypass is the one graph-owned thing on a spliced sampler, because the
/// chain is what skips the instance.
#[test]
fn a_bypassed_crumbs_device_carries_its_bypass_to_the_engine() {
    let mapped = map_crumbs_batch(
        &batch(crumbs_strip(true, true, json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a bypassed Crumbs device splices like any other");
    assert!(
        mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetBypass(CRUMBS_PLUGIN_ID, true))),
        "the bypass must reach the effect the chain runs"
    );
}

/// And the splice writes the flag even when it is off, because the
/// instance is not rebuilt with the strip.
///
/// A built-in body is constructed by the batch that splices it, so an
/// omitted `SetBypass` truthfully says "not bypassed". The sampler's slot
/// is long-lived: it survives every teardown and rebuild still holding
/// whatever the last splice set. Silence here would leave a rebuilt strip
/// mute with its panel showing the device live, and no later write would
/// correct it — a bypass is a chain-level write, so a toggle performed
/// while the strip is not carried never reaches the engine.
#[test]
fn a_crumbs_splice_writes_its_bypass_in_both_directions() {
    let mut registry = GraphRegistry::default();
    let bypassed = map_crumbs_batch(
        &batch(crumbs_strip(true, true, json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a bypassed Crumbs device splices like any other");
    assert_eq!(
        bypass_writes(&bypassed.ops),
        vec![(CRUMBS_PLUGIN_ID, true)],
        "the splice carries the bypass the device was built with"
    );

    // Re-spliced un-bypassed onto the strip it was taken off: the device
    // record is new, the engine slot is the one it always was.
    let respliced = map_crumbs_batch(
        &batch(json!([
            { "kind": "remove-device", "trackId": "pads", "deviceId": "d-crumbs" },
            { "kind": "insert-device", "trackId": "pads", "index": 0,
              "device": { "id": "d-crumbs", "name": "Crumbs", "type": "builtin-crumbs",
                          "bypassed": false, "parameterValues": {} } }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("the device is spliced back onto the strip");
    assert_eq!(
        bypass_writes(&respliced.ops),
        vec![(CRUMBS_PLUGIN_ID, false)],
        "the splice must clear the bypass the engine slot is still holding"
    );

    // And the same for the whole-graph rebuild a repair performs: the
    // mapper's registry starts empty, the engine's slot does not.
    let rebuilt = map_crumbs_batch(
        &batch(crumbs_strip(true, false, json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a repair rebuilds the strip from the project");
    assert_eq!(
        bypass_writes(&rebuilt.ops),
        vec![(CRUMBS_PLUGIN_ID, false)],
        "a rebuilt strip must not inherit a bypass no device record carries"
    );
}

/// A mid-roll bypass reaches a spliced sampler, in both directions.
///
/// The chain is the only writer of a Crumbs device's bypass:
/// `set_crumbs_param` carries the sampler's parameters and nothing else, so
/// there is no ordered control path for this write to race — the reason
/// a hosted plugin is refused here does not hold for the sampler. Refused,
/// the panel's bypass button would go dead the moment the device was on a
/// strip.
#[test]
fn a_spliced_crumbs_device_takes_a_live_bypass() {
    for (bypassed, direction) in [(true, "into bypass"), (false, "out of it")] {
        let mut registry = GraphRegistry::default();
        map_crumbs_batch(
            &batch(crumbs_strip(true, false, json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("the strip splices the sampler");

        let mapped = map_crumbs_batch(
            &set_device_bypass_batch("pads", "d-crumbs", bypassed),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("a spliced sampler takes a bypass write");

        assert_eq!(
            bypass_writes(&mapped.ops),
            vec![(CRUMBS_PLUGIN_ID, bypassed)],
            "the toggle must reach the engine as one chain-level write {direction}, at the \
             instance's own plugin id"
        );
        assert_eq!(
            mapped.ops.len(),
            1,
            "a bypass is one op: no parameter write travels with it"
        );
    }
}

/// Taking the device off the strip releases the instance and retires
/// nothing: the runtime belongs to the `crumbs_create` that made it, and a
/// panel, a sample and an armed take are all still holding it. Retiring it
/// here would free the sampler out from under all three.
#[test]
fn removing_a_spliced_crumbs_device_releases_it_without_retiring_the_instance() {
    let mut registry = GraphRegistry::default();
    map_crumbs_batch(
        &batch(crumbs_strip(true, false, json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("the strip splices the sampler");

    let removed = map_crumbs_batch(
        &batch(json!([
            { "kind": "remove-device", "trackId": "pads", "deviceId": "d-crumbs" }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("the removal maps");

    assert_eq!(
        removed
            .ops
            .iter()
            .filter(|op| matches!(
                op,
                GraphCommand::RemoveTrackDevice {
                    effect_id: CRUMBS_PLUGIN_ID,
                    ..
                }
            ))
            .count(),
        1,
        "the device leaves its chain by being released"
    );
    assert!(
        !removed
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::RemoveTrackDeviceRetired { .. })),
        "retiring the effect would free a live Crumbs runtime"
    );
    assert!(
        !removed
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::RemovePlugin(..))),
        "only destroy_crumbs removes the instance from the engine"
    );
    assert_eq!(removed.reports[0].device_ids, Vec::<String>::new());
}

/// Crumbs is spliced from its own attached instance and also returns
/// before the builtin match, so the same refusal must sit ahead of it
/// too: an attached Crumbs sampler must not be allowed to carry
/// `modAssignments` through untouched either.
#[test]
fn mod_assignments_on_an_attached_crumbs_device_refuses_naming_the_device() {
    let refusal = map_crumbs_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "pads",
            "name": "Pads",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-crumbs", "name": "Crumbs", "type": "builtin-crumbs",
                           "bypassed": false, "parameterValues": json!({}),
                           "modAssignments": [
                               { "sourceId": 0, "targetParam": 1, "amount": 0.5 }
                           ] } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect_err("modAssignments on an attached Crumbs device must refuse");

    assert!(
        refusal.contains("d-crumbs") && refusal.contains("modAssignments"),
        "the refusal must name the device and the field, got: {refusal}"
    );
}

#[test]
fn a_spliced_crumbs_device_maps_step_and_hold_parameter_automation() {
    let mut registry = GraphRegistry::default();
    map_crumbs_batch(
        &batch(crumbs_strip(true, false, json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("the strip splices the sampler");

    let step = map_crumbs_batch(
        &batch(json!([{
            "kind": "write-device-parameter",
            "target": {
                "kind": "device-parameter",
                "trackId": "pads",
                "deviceId": "d-crumbs",
                "parameterId": "filterCutoff"
            },
            "write": { "shape": "step", "value": 1200.0, "time": 0.5 }
        }])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a spliced Crumbs device accepts step parameter automation");

    let expected_target = DeviceParamTarget::Hosted {
        id: crumbs_param_to_id(CrumbsParam::FilterCutoff),
    };
    assert_eq!(
        device_param_stamps(&step.ops),
        vec![(CRUMBS_PLUGIN_ID, expected_target, 1200.0, 24_000)]
    );

    let hold = map_crumbs_batch(
        &batch(json!([device_hold(
            "pads",
            "d-crumbs",
            "filterCutoff",
            1.0
        )])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("a spliced Crumbs device accepts hold parameter automation");

    assert_eq!(hold.ops.len(), 1);
    assert!(matches!(
        hold.ops[0],
        GraphCommand::HoldDeviceParam {
            effect_id: CRUMBS_PLUGIN_ID,
            param,
            at_frame: 48_000,
        } if param == expected_target
    ));
}

#[test]
fn a_spliced_crumbs_device_refuses_unknown_parameter_and_non_finite_automation_values() {
    let mut registry = GraphRegistry::default();
    map_crumbs_batch(
        &batch(crumbs_strip(true, false, json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("the strip splices the sampler");

    let unknown_refusal = map_crumbs_batch(
        &batch(json!([{
            "kind": "write-device-parameter",
            "target": {
                "kind": "device-parameter",
                "trackId": "pads",
                "deviceId": "d-crumbs",
                "parameterId": "bogus"
            },
            "write": { "shape": "step", "value": 0.5, "time": 0.25 }
        }])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect_err("unknown Crumbs parameter id must refuse");
    assert!(
        unknown_refusal.contains("has no native address") && unknown_refusal.contains("bogus"),
        "expected NoNativeAddress refusal naming 'bogus', got: {unknown_refusal}"
    );

    for non_finite in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let payload = GraphBatchPayload {
            schema_version: 1,
            timeline_lease: None,
            correlation: None,
            replace_topology: false,
            commands: vec![GraphCommandPayload::WriteDeviceParameter {
                target: DeviceParameterTargetPayload::DeviceParameter {
                    track_id: "pads".to_string(),
                    device_id: "d-crumbs".to_string(),
                    parameter_id: "masterGain".to_string(),
                },
                write: DeviceParameterWritePayload::Step {
                    value: non_finite,
                    time: 0.25,
                },
            }],
        };
        let refusal = map_crumbs_batch(
            &payload,
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect_err("non-finite Crumbs parameter value must refuse");
        assert!(
            refusal.contains("not a finite number"),
            "expected non-finite refusal for {non_finite}, got: {refusal}"
        );
    }
}
