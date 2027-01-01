use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::{
    device_param_stamps, inserted_chain_kinds, map_immediate, set_device_bypass_batch,
    set_device_parameters_batch,
};
use crate::commands::graph::tests::support::{
    attached, attached_as, batch, hosted_plugin_strip, inserted_effect_ids, map_bound_batch,
    map_unbound_batch, midi_batch, only_control_op, only_note_op,
    registry_holding_a_bound_hosted_plugin, registry_with_hosted_device, replacing_batch,
    sample_pool, send_midi_control_batch, strip_state, track_strip, MIDI_DEVICE_EFFECT_ID,
};
use crate::commands::graph::wire::*;
use crate::state::TimelineSamplePool;
use daw_engine::midi_fx::PROBABILITY_CUTOFF_RANGE;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{DeviceKind, DeviceParamTarget};
use serde_json::json;
use serde_json::Value;

/// An externally hosted plugin's parameters are the plugin's own, resolved
/// by the plugin over the plugin host's control path. Mapping one through a
/// built-in vocabulary would address a parameter that vocabulary cannot
/// name, so the batch is refused by device.
#[test]
fn set_device_parameters_at_a_hosted_plugin_is_refused() {
    let mut registry = registry_with_hosted_device("t1", "d-plugin");

    let refusal = map_immediate(
        &set_device_parameters_batch("t1", "d-plugin", json!({ "cutoff": 0.3 })),
        &mut registry,
    )
    .expect_err("a hosted plugin takes its parameters on the plugin host's path");

    assert!(
        refusal.contains("d-plugin") && refusal.contains("plugin host"),
        "the refusal must name the device and the path its parameters take, got: {refusal}"
    );
}

/// A hosted plugin's own bypass state is written by the plugin host's
/// ordered control path; a second live writer on the graph ring would race
/// that order, so the command is refused by device.
#[test]
fn set_device_bypass_at_a_hosted_plugin_is_refused() {
    let mut registry = registry_with_hosted_device("t1", "d-plugin");

    let refusal = map_immediate(
        &set_device_bypass_batch("t1", "d-plugin", true),
        &mut registry,
    )
    .expect_err("a hosted plugin takes its bypass on the plugin host's path");

    assert!(
        refusal.contains("d-plugin") && refusal.contains("plugin host"),
        "the refusal must name the device and the path its bypass takes, got: {refusal}"
    );
}

/// A live note reaches the engine as an immediate note op at the device's
/// own plugin id, carrying the values the live path has always written:
/// the always-plays cutoff, no arrangement identity, and no frame offset,
/// because a key struck on a keyboard names no timeline position.
#[test]
fn send_midi_note_at_a_hosted_instrument_emits_one_immediate_note_op() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    let batch = midi_batch(json!([{
        "kind": "send-midi-note",
        "trackId": "t1",
        "deviceId": "d1",
        "note": 60,
        "velocity": 100,
        "channel": 5,
        "isNoteOn": true,
        "voiceId": 41,
    }]));

    let mapped = map_unbound_batch(
        &batch,
        &mut registry,
        &TimelineSamplePool::default(),
        48_000.0,
    )
    .expect("a live note at a registered hosted device maps");

    let (plugin_id, event) = only_note_op(&mapped.ops);
    assert_eq!(plugin_id, MIDI_DEVICE_EFFECT_ID);
    assert_eq!(event.note, 60);
    assert_eq!(event.velocity, 100);
    assert_eq!(event.channel, 5);
    assert!(event.is_note_on);
    assert_eq!(event.voice_id, Some(41));
    assert_eq!(event.frame_offset, 0);
    assert_eq!(event.probability_cutoff, PROBABILITY_CUTOFF_RANGE);
    assert_eq!(event.project_probability_seed, 0);
    assert_eq!(event.clip_id_hash, 0);
    assert_eq!(event.event_id_hash, 0);
    assert_eq!(event.absolute_occurrence_index, 0);
}

/// A pedal reaches the engine as an immediate controller op at the device's
/// own plugin id, carrying the raw 7-bit value the wire wrote: the
/// instrument's own body divides a damper position by full scale, so a
/// mapping that normalized here would arrive at a fraction of a fraction.
#[test]
fn send_midi_control_at_a_hosted_instrument_emits_one_immediate_control_op() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    let batch = send_midi_control_batch("t1", "d1", 64, 96, 5);

    let mapped = map_unbound_batch(
        &batch,
        &mut registry,
        &TimelineSamplePool::default(),
        48_000.0,
    )
    .expect("a live controller at a registered hosted device maps");

    let (plugin_id, event) = only_control_op(&mapped.ops);
    assert_eq!(plugin_id, MIDI_DEVICE_EFFECT_ID);
    assert_eq!(event.controller, 64);
    assert_eq!(event.value, 96);
    assert_eq!(event.channel, 5);
}

/// The bus-strip counterpart of `hosted_plugin_strip`: one bus carrying
/// one hosted plugin device, so the create-bus-strip `ChainEntry` site
/// gets the same coverage the create-track-strip site already has.
fn hosted_plugin_bus_strip(contributes_audio: bool) -> Value {
    json!([{
        "kind": "create-bus-strip",
        "busId": "verb",
        "name": "Reverb",
        "state": strip_state(0.9),
        "devices": [
            { "id": "d-bus-plugin", "name": "Valhalla", "type": "plugin", "bypassed": false,
              "parameterValues": {},
              "externalPluginId": "com.valhalla.room", "externalInstanceId": "inst-2" }
        ],
        "honorMuted": true,
        "contributesAudio": contributes_audio
    }])
}

/// An attached instance whose registry entry carries `Generator` — an
/// instrument, scanned as such — splices in as one: the pushed
/// `InsertTrackDevice`'s `ChainEntry.kind` must be `Generator`, or the
/// clip it shares a strip with is what the splice replaces.
#[test]
fn an_engine_owned_instrument_inserts_as_a_generator() {
    let mapped = map_bound_batch(
        &batch(hosted_plugin_strip(true, false)),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached_as("inst-1", 1_007, DeviceKind::Generator),
    )
    .expect("an attached instrument binds on a sounding strip");

    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Generator]
    );
}

/// The same binding with a registry entry carrying `Effect` must splice as
/// `Effect`, the way it always has — the two categories share `map_device`
/// and must not become indistinguishable from each other by way of a
/// dropped kind.
#[test]
fn an_engine_owned_effect_inserts_as_an_effect() {
    let mapped = map_bound_batch(
        &batch(hosted_plugin_strip(true, false)),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached_as("inst-1", 1_007, DeviceKind::Effect),
    )
    .expect("an attached effect binds on a sounding strip");

    assert_eq!(inserted_chain_kinds(&mapped.ops), vec![DeviceKind::Effect]);
}

/// The create-bus-strip `ChainEntry` site (`map_command`'s `CreateBusStrip`
/// arm) is a second, distinct call to `insert_device_op` from the
/// create-track-strip one above — an attached instrument bound there must
/// splice as `Generator` too, or a bus-hosted synth silently loses its
/// category the moment it lands on a bus instead of a track.
#[test]
fn an_engine_owned_instrument_on_a_bus_inserts_as_a_generator() {
    let mapped = map_bound_batch(
        &batch(hosted_plugin_bus_strip(true)),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached_as("inst-2", 1_007, DeviceKind::Generator),
    )
    .expect("an attached instrument binds on a sounding bus");

    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Generator]
    );
}

/// The insert-device `ChainEntry` site (`map_command`'s `InsertDevice`
/// arm) is the third, and the only one that splices onto a strip already
/// built rather than one under construction — an attached instrument
/// bound there must splice as `Generator` too.
#[test]
fn an_engine_owned_instrument_inserted_onto_a_built_strip_splices_as_a_generator() {
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(json!([track_strip("t1")])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("an empty strip should map");

    let mapped = map_bound_batch(
        &batch(json!([
            { "kind": "insert-device", "trackId": "t1", "index": 0,
              "device": { "id": "d-plugin", "name": "Pro-Q", "type": "plugin",
                          "bypassed": false, "parameterValues": {},
                          "externalPluginId": "com.fabfilter.proq",
                          "externalInstanceId": "inst-1" } }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_as("inst-1", 1_007, DeviceKind::Generator),
    )
    .expect("an attached instrument binds via insert-device onto a built strip");

    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Generator]
    );
}

/// An instance the engine does not hold cannot be spliced, so the device
/// falls back on the degradation law: silent strips omit it, sounding ones
/// refuse — there the missing device is a missing sound. The refusal names
/// the instance, because "which plugin" is the only actionable part of it.
#[test]
fn a_hosted_plugin_the_engine_does_not_hold_degrades_silently_and_refuses_audibly() {
    let samples = sample_pool();

    let degraded = map_unbound_batch(
        &batch(hosted_plugin_strip(false, false)),
        &mut GraphRegistry::default(),
        &samples,
        48_000.0,
    )
    .expect("a strip that contributes no audio degrades what it cannot bind");
    assert_eq!(degraded.reports[0].device_ids, Vec::<String>::new());

    let refusal = map_unbound_batch(
        &batch(hosted_plugin_strip(true, false)),
        &mut GraphRegistry::default(),
        &samples,
        48_000.0,
    )
    .expect_err("a strip that contributes audio must refuse a device it cannot bind");
    assert!(
        refusal.contains("d-plugin")
            && refusal.contains("inst-1")
            && refusal.contains("not attached to the engine"),
        "the refusal names the device, the instance, and why, got: {refusal}"
    );
}

/// The binding itself. The device takes the instance's own engine plugin id
/// — nothing is allocated and nothing is registered — and the strip splice
/// names that id.
#[test]
fn a_hosted_plugin_the_engine_holds_is_spliced_onto_a_sounding_strip_by_its_own_id() {
    let mut registry = GraphRegistry::default();
    let mapped = map_bound_batch(
        &batch(hosted_plugin_strip(true, false)),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .expect("an attached instance binds on a sounding strip");

    assert_eq!(mapped.reports[0].device_ids, vec!["d-plugin".to_string()]);
    assert_eq!(inserted_effect_ids(&mapped.ops), vec![1_007]);
    assert!(
        !mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::AddDetachedEffect(..))),
        "an engine-owned plugin is borrowed, never registered a second time"
    );
    assert!(
        !mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetParam(..))),
        "an external plugin's parameters travel on its own control path"
    );
    // The registry never allocated for it, so the next built device takes
    // the first graph effect id.
    assert_eq!(registry.allocator_state().1, FIRST_GRAPH_EFFECT_ID);
}

/// An external plugin's parameter names are its own vocabulary, so the
/// mapper must not hold them against `DeviceParam::from_name` the way it
/// holds a built-in's — which would refuse the whole batch for a plugin
/// whose knobs simply are not knead's.
#[test]
fn an_engine_owned_devices_parameter_names_are_not_held_against_the_builtin_vocabulary() {
    let strip = json!([{
        "kind": "create-track-strip",
        "trackId": "lead",
        "name": "Lead",
        "state": strip_state(0.8),
        "devices": [
            { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
              "parameterValues": { "Band 1 Freq": 440.0, "Output Level": -3.0 },
              "externalPluginId": "com.fabfilter.proq", "externalInstanceId": "inst-1" }
        ],
        "honorMuted": true,
        "contributesAudio": true
    }]);

    let mapped = map_bound_batch(
        &batch(strip),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .expect("a plugin's own parameter names must not refuse the batch");
    assert!(!mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetParam(..))));
}

/// A hosted plugin leaves a chain by being released, never retired: the
/// instance belongs to the load that created it, and `unload_plugin` is
/// what frees it. Retiring it here would take the effect out from under a
/// panel, an editor and a parameter path all still holding the instance.
#[test]
fn removing_an_engine_owned_device_releases_the_effect_instead_of_retiring_it() {
    let mut registry = GraphRegistry::default();
    map_bound_batch(
        &batch(hosted_plugin_strip(true, false)),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .expect("the strip binds");

    let removed = map_bound_batch(
        &batch(json!([
            { "kind": "remove-device", "trackId": "lead", "deviceId": "d-plugin" }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .expect("the removal maps");

    assert_eq!(
        removed
            .ops
            .iter()
            .filter(|op| matches!(
                op,
                GraphCommand::RemoveTrackDevice {
                    effect_id: 1_007,
                    ..
                }
            ))
            .count(),
        1
    );
    assert!(
        !removed
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::RemoveTrackDeviceRetired { .. })),
        "retiring an engine-owned effect would free a live plugin instance"
    );
    assert_eq!(removed.reports[0].device_ids, Vec::<String>::new());
}

/// The same law on the teardown path: a replacing batch tears every strip
/// down, and an engine-owned device on one of them is released rather than
/// retired — every play sends a replacing batch, so this is the ordinary
/// route, not an edge.
#[test]
fn a_replacing_batch_releases_engine_owned_devices_and_retires_the_rest() {
    let lookup = attached("inst-1", 1_007);
    let mut registry = GraphRegistry::default();
    map_bound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "lead",
            "name": "Lead",
            "state": strip_state(0.8),
            "devices": [
                { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                  "parameterValues": {},
                  "externalPluginId": "com.fabfilter.proq", "externalInstanceId": "inst-1" },
                { "id": "d-knead", "name": "Knead", "type": "knead", "bypassed": false,
                  "parameterValues": {} }
            ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &lookup,
    )
    .expect("the strip binds");

    let replaced = map_bound_batch(
        &replacing_batch(json!([])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &lookup,
    )
    .expect("a replacing batch maps");

    assert!(replaced.ops.iter().any(|op| matches!(
        op,
        GraphCommand::RemoveTrackDevice {
            effect_id: 1_007,
            ..
        }
    )));
    assert!(
        replaced
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::RemoveTrackDeviceRetired { .. })),
        "a device this registry built is still retired with its removal"
    );
}

fn hosted_parameter_write(parameter_id: &str) -> GraphBatchPayload {
    batch(json!([{
        "kind": "write-device-parameter",
        "target": { "kind": "device-parameter", "trackId": "lead",
                    "deviceId": "d-plugin", "parameterId": parameter_id },
        "write": { "shape": "step", "value": 0.5, "time": 1.0 }
    }]))
}

/// A hosted plugin's parameters are the plugin's own numeric ids, opaque to
/// this module — so the mapper carries the id through rather than resolving
/// it, and charges the same per-device window a built-in's stamp takes. An
/// uncharged stamp would overrun the engine's fixed queue and be dropped
/// render-side with nothing but a counter.
#[test]
fn a_hosted_parameter_write_maps_to_a_hosted_stamp() {
    let mut registry = registry_holding_a_bound_hosted_plugin();

    let mapped = map_bound_batch(
        &hosted_parameter_write("42"),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .expect("a hosted plugin parameter is the graph's to stamp");

    assert_eq!(
        device_param_stamps(&mapped.ops),
        vec![(1_007, DeviceParamTarget::Hosted { id: 42 }, 0.5, 48_000)]
    );
    assert_eq!(
        registry.device_param_pending().get(&1_007).map(Vec::len),
        Some(1),
        "the stamp is charged against the device's pending window"
    );
}

/// Nothing here can check that the plugin exposes a given id, but it can
/// check that the string is an id at all. A built-in's name, or a number
/// past `u32`, would otherwise reach the audio thread as a stamp no plugin
/// can resolve — a write the producer believes landed and the mix never
/// heard.
#[test]
fn a_hosted_parameter_write_refuses_a_non_numeric_id() {
    for parameter_id in ["shift_semitones", "4294967296"] {
        let mut registry = registry_holding_a_bound_hosted_plugin();

        let refusal = map_bound_batch(
            &hosted_parameter_write(parameter_id),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect_err("a string that is not a parameter id must refuse");

        assert!(
            refusal.contains(parameter_id) && refusal.contains("hosted plugin parameter id"),
            "the refusal names the parameter and what it is not, got: {refusal}"
        );
    }
}

/// A hosted plugin returns before the builtin-only checks even run, so
/// the refusal above has to sit ahead of that arm too, not only ahead of
/// the builtin match: an attached hosted instance must not be allowed to
/// carry `modAssignments` through untouched.
#[test]
fn mod_assignments_on_an_attached_hosted_device_refuses_naming_the_device() {
    let refusal = map_bound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "lead",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-plugin", "name": "Pro-Q", "type": "plugin",
                           "bypassed": false, "parameterValues": {},
                           "externalPluginId": "com.fabfilter.proq",
                           "externalInstanceId": "inst-1",
                           "modAssignments": [
                               { "sourceId": 0, "targetParam": 1, "amount": 0.5 }
                           ] } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .expect_err("modAssignments on an attached hosted device must refuse");

    assert!(
        refusal.contains("d-plugin") && refusal.contains("modAssignments"),
        "the refusal must name the device and the field, got: {refusal}"
    );
}
