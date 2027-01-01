use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::{
    builtin_param_writes, device_param_stamps, immediate_writes, inserted_chain_kinds,
    map_immediate, set_device_parameters_batch,
};
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, midi_batch, note_at, only_note_op, registry_with_builtin_device,
    sample_pool, schedule_midi_batch, send_midi_note_batch, strip_state, strip_with_device,
    IMMEDIATE_PARAM_EFFECT_ID, MIDI_PROBABILITY_SEED,
};
use crate::commands::levain::LevainBankStore;
use crate::state::TimelineSamplePool;
use daw_engine::midi_fx::PROBABILITY_CUTOFF_RANGE;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use daw_engine::timeline::{BuiltinParamName, DeviceKind, DeviceParam, DeviceParamTarget};
use serde_json::json;
use serde_json::Value;

fn fermenter_write(key: &str, value: f32) -> (usize, DeviceParam, f32) {
    let name = BuiltinParamName::parse(key).expect("the fixture keys are well-shaped names");
    (
        IMMEDIATE_PARAM_EFFECT_ID,
        DeviceParam::BuiltinNamed(name),
        value,
    )
}

/// A patch load crosses as immediate writes: one `SetParam` per entry,
/// applied on the next callback drain, and nothing parked in the device's
/// stamp queue.
///
/// The queue is why this command exists at all. It holds
/// `DEVICE_PARAM_QUEUE_CAPACITY` pending stamps for the whole device, and a
/// fermenter patch is an order of magnitude more keys than that, reloaded
/// on every frame of a morph — so a patch expressed as stamped writes
/// refuses itself.
#[test]
fn set_device_parameters_at_a_fermenter_emits_one_immediate_set_param_per_entry() {
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

    let mapped = map_immediate(
        &set_device_parameters_batch("t1", "d-ferm", json!({ "cutoff": 0.3, "resonance": 0.6 })),
        &mut registry,
    )
    .expect("a fermenter answers to its own names");

    assert_eq!(
        immediate_writes(&mapped.ops),
        vec![
            fermenter_write("cutoff", 0.3),
            fermenter_write("resonance", 0.6),
        ],
        "every entry must reach the engine as an immediate write at this device"
    );
    assert!(
        !mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::AutomateDeviceParam { .. })),
        "an immediate write must not be stamped into the device's parameter queue"
    );
}

/// `active_layer` selects the layer every write behind it lands on, so a
/// batch carrying it emits it first whatever order the wire record draws,
/// and the rest follow in one fixed order.
///
/// The second record is what separates the two laws. Every name the
/// instrument actually has sorts after `active_layer`, so on the first
/// record name order alone would put the selection in front by accident; a
/// well-shaped name that sorts before it — which the wire admits, and which
/// the instrument answers by doing nothing — is only led by the selection if
/// the routing law is applied.
#[test]
fn set_device_parameters_routes_a_fermenter_batch_through_active_layer_first() {
    /// Fresh draws of the same record. A `HashMap` seeds its iteration
    /// order per instance, so a mapper emitting in arrival order would pass
    /// a share of its runs.
    const DRAWS: usize = 16;

    let records = [
        (
            json!({ "cutoff": 0.3, "active_layer": 1, "num_layers": 2 }),
            vec![
                fermenter_write("active_layer", 1.0),
                fermenter_write("cutoff", 0.3),
                fermenter_write("num_layers", 2.0),
            ],
        ),
        (
            json!({ "absent_from_the_vocabulary": 0.1, "active_layer": 1, "cutoff": 0.3 }),
            vec![
                fermenter_write("active_layer", 1.0),
                fermenter_write("absent_from_the_vocabulary", 0.1),
                fermenter_write("cutoff", 0.3),
            ],
        ),
    ];

    for (record, expected) in records {
        for draw in 0..DRAWS {
            let mut registry =
                registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);
            let mapped = map_immediate(
                &set_device_parameters_batch("t1", "d-ferm", record.clone()),
                &mut registry,
            )
            .expect("a fermenter answers to its own names");

            assert_eq!(
                immediate_writes(&mapped.ops),
                expected,
                "draw {draw}: the layer selection must lead, and the rest must follow in one \
                 fixed order"
            );
        }
    }
}

/// A built-in that sounds notes takes a live note on the same terms: the
/// fermenter is registered holding a note store, which is what the mapping
/// reads, and it is the one built-in a musician can play from a keyboard.
#[test]
fn send_midi_note_at_a_fermenter_emits_one_immediate_note_op() {
    let mut registry = registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);
    let batch = midi_batch(json!([{
        "kind": "send-midi-note",
        "trackId": "t1",
        "deviceId": "d-ferm",
        "note": 48,
        "velocity": 0,
        "channel": 0,
        "isNoteOn": false,
        "voiceId": 73,
    }]));

    let mapped = map_unbound_batch(
        &batch,
        &mut registry,
        &TimelineSamplePool::default(),
        48_000.0,
    )
    .expect("a live note at a built-in instrument maps");

    let (plugin_id, event) = only_note_op(&mapped.ops);
    assert_eq!(plugin_id, IMMEDIATE_PARAM_EFFECT_ID);
    assert_eq!(event.note, 48);
    assert_eq!(event.velocity, 0);
    assert_eq!(event.channel, 0);
    assert!(!event.is_note_on, "the release travels as itself");
    assert_eq!(event.voice_id, Some(73));
    assert_eq!(event.frame_offset, 0);
    assert_eq!(event.probability_cutoff, PROBABILITY_CUTOFF_RANGE);
}

/// A built-in effect sounds no notes and is registered with no store, so a
/// live note aimed at one names a device that could never voice it.
#[test]
fn send_midi_note_at_a_knead_is_refused_holding_no_note_store() {
    let mut registry = registry_with_builtin_device("t1", "d-knead", BuiltinEffectType::Knead);
    let batch = send_midi_note_batch("t1", "d-knead", 60, 100, 0, true);

    let refusal = map_unbound_batch(
        &batch,
        &mut registry,
        &TimelineSamplePool::default(),
        48_000.0,
    )
    .expect_err("a built-in effect has no note store to sound a note through");

    assert!(
        refusal.contains("send-midi-note: device 'd-knead' holds no note store"),
        "refusal must name the device holding no note store: {refusal}"
    );
}

/// The built-in keeps its closed vocabulary. A device-parameter write at a
/// knead device still resolves through `DeviceParam::from_name`, so the
/// named and addressed paths cannot drift, and it must not fall into the
/// hosted branch — where `shift_semitones` is only a string that fails to
/// parse.
#[test]
fn a_knead_parameter_write_still_maps_to_the_builtin() {
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [
                { "id": "d-knead", "name": "Knead", "type": "knead", "bypassed": false,
                  "parameterValues": {} }
            ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a knead device has a native body");

    let mapped = map_unbound_batch(
        &batch(json!([{
            "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "t1",
                        "deviceId": "d-knead", "parameterId": "shift_semitones" },
            "write": { "shape": "step", "value": 0.5, "time": 1.0 }
        }])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a knead parameter is written through the graph");

    let stamps = device_param_stamps(&mapped.ops);
    assert_eq!(stamps.len(), 1);
    assert_eq!(
        (stamps[0].1, stamps[0].2, stamps[0].3),
        (
            DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
            0.5,
            48_000
        )
    );
}

/// A fermenter device is registered as a built-in instrument: it carries a
/// note store of its own, and it splices onto the chain as a `Generator`.
///
/// Both halves are what make it an instrument rather than an insert. A
/// registration with no store leaves a device nothing can ever be
/// scheduled at, and an `Effect` splice runs the instrument over the
/// strip's signal in place instead of summing its output into the chain.
#[test]
fn a_fermenter_device_registers_holding_a_note_store_and_splices_as_a_generator() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-ferm", "fermenter", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a fermenter device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Fermenter(_), Some(_))
        )),
        "the fermenter is not registered as a built-in body holding a note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Generator],
        "an instrument spliced as an effect processes the strip instead of feeding it"
    );
}

/// A fermenter on a contributing strip, handed one note at the top of the
/// render, built with `parameter_values` as its patch.
///
/// The mapper's own oracle for a patch: what the patch did to the instance
/// is audible here, or the patch never reached it.
fn render_patched_fermenter(parameter_values: Value) -> Vec<f32> {
    const SAMPLE_RATE: f32 = 48_000.0;
    const FRAMES: usize = 1_440;

    render_offline_batch(
        &midi_batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                               "parameterValues": parameter_values } ],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "schedule-midi",
                "trackId": "t1",
                "deviceId": "d-ferm",
                "probabilitySeed": MIDI_PROBABILITY_SEED,
                "notes": [ note_at(0.0, 60, 0) ],
            }
        ])),
        &sample_pool(),
        &mut LevainBankStore::default(),
        FRAMES,
        SAMPLE_RATE,
    )
    .expect("a fermenter renders offline")
}

/// A fermenter's patch is written into the instance on the mapping thread
/// and no `SetParam` command carries any of it.
///
/// A patch is dozens of the instrument's own parameters per strip and the
/// command ring is finite, so a patch sent as commands would spend the
/// ring on one device. The render is what says the patch was applied
/// rather than merely not sent: `cutoff` is the filter cutoff, so a patch
/// that reached nothing renders the samples an unpatched instrument does.
#[test]
fn a_fermenter_patch_is_applied_control_side_and_carries_no_set_param_op() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-ferm",
            "fermenter",
            json!({ "cutoff": 0.2 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("one of the instrument's own names is a fermenter parameter address");

    assert!(
        builtin_param_writes(&mapped.ops).is_empty(),
        "the fermenter's patch was sent over the command ring: {:?}",
        builtin_param_writes(&mapped.ops)
    );
    assert_ne!(
        render_patched_fermenter(json!({ "cutoff": 0.2 })),
        render_patched_fermenter(json!({})),
        "the patch never reached the instance the mapper built"
    );
}

/// A patch's per-layer writes reach the layer the patch selects, however
/// the layer-management keys arrive in the record.
///
/// `parameterValues` is a `HashMap`, so its order is arbitrary and the
/// mapper cannot choose it. The patch widens the instrument to two layers
/// and then selects the third, which is outside the rendered set: every
/// layer is built identically, so a cutoff written to one rendered layer
/// or another sums to the same signal and no ordering could be observed —
/// selected outside it, the cutoff is inaudible when it is routed and
/// audible when it lands on layer 0 instead.
#[test]
fn a_fermenter_patch_routes_its_writes_to_the_layer_it_selects() {
    /// Draws of the three-key patch. A `HashMap` seeds its iteration order
    /// per instance, so a single draw would read the layer-management keys
    /// before `cutoff` only some of the time — and a mapper that applied
    /// the patch in arrival order would pass a share of its runs.
    const DRAWS: usize = 16;

    let selection_only = render_patched_fermenter(json!({
        "num_layers": 2, "active_layer": 2
    }));
    let cutoff_on_a_rendered_layer =
        render_patched_fermenter(json!({ "num_layers": 2, "cutoff": 0.2 }));

    assert_ne!(
        cutoff_on_a_rendered_layer, selection_only,
        "the cutoff is inaudible even on a layer that renders, so the agreement below \
         proves nothing"
    );
    for draw in 0..DRAWS {
        assert_eq!(
            render_patched_fermenter(json!({
                "num_layers": 2, "active_layer": 2, "cutoff": 0.2
            })),
            selection_only,
            "draw {draw}: the patch wrote the cutoff to a different layer from the one it \
             selects"
        );
    }
}

/// A key shaped unlike one of the instrument's own parameter names refuses
/// a contributing strip — the fixture's `contributesAudio` is `true` —
/// naming the device and the key.
///
/// The instrument answers a name it does not know by doing nothing at all,
/// so a key that was never one of its names would otherwise be a write the
/// producer believes landed and the mix never heard. Shape is the whole of
/// the refusal the engine can make without keeping a copy of a table
/// `daw-dsp` is free to extend: `cut-off` carries a hyphen, which is not a
/// character of any built-in's vocabulary, and a key past the wire's
/// buffer would be truncated into a different word.
#[test]
fn a_fermenter_parameter_key_shaped_unlike_a_name_refuses_naming_the_device_and_key() {
    let too_long = "a".repeat(daw_engine::timeline::BUILTIN_PARAM_NAME_CAPACITY + 1);

    for key in ["cut-off", too_long.as_str()] {
        let refusal = map_unbound_batch(
            &batch(strip_with_device(
                "d-ferm",
                "fermenter",
                json!({ key.to_string(): 0.5 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a key shaped unlike one of the instrument's names must refuse");

        assert!(
            refusal.contains(key) && refusal.contains("d-ferm"),
            "the refusal must name the key and the device, got: {refusal}"
        );
    }
}

/// `schedule-midi` reaches a fermenter, which holds a note store, and still
/// refuses a knead, which holds none.
///
/// The note sink is the built-in's own property — whether it sounds notes —
/// not whether the engine owns the device. Reading it off ownership alone
/// would refuse every built-in instrument the mapper builds.
#[test]
fn schedule_midi_maps_at_a_fermenter_and_still_refuses_a_knead() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [
                { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                  "parameterValues": {} },
                { "id": "d-knead", "type": "knead", "bypassed": false,
                  "parameterValues": {} }
            ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect("a strip carrying both built-ins maps");

    let mut working = registry.clone();
    let mapped = map_unbound_batch(
        &schedule_midi_batch("t1", "d-ferm", json!([note_at(0.0, 60, 0)])),
        &mut working,
        &samples,
        48_000.0,
    )
    .expect("a fermenter holds a note store to schedule into");
    assert!(
        mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::ScheduleMidiNotes { .. })),
        "the schedule never reached the engine as a note command"
    );

    let mut working = registry.clone();
    let refusal = map_unbound_batch(
        &schedule_midi_batch("t1", "d-knead", json!([note_at(0.0, 60, 0)])),
        &mut working,
        &samples,
        48_000.0,
    )
    .expect_err("a knead has no note store to schedule into");
    assert!(
        refusal.contains("schedule-midi: device 'd-knead' holds no note store"),
        "refusal must name the device holding no note store: {refusal}"
    );
}

/// An offline render of a fermenter sounds the note it was handed, on the
/// frame that note was scheduled for.
///
/// This is the whole slice end to end on the mapper's own oracle: the
/// device is built, spliced as a generator, handed a store, given a note in
/// seconds, and the returned PCM is silent until the frame that note
/// converts to and carries signal after it.
#[test]
fn an_offline_fermenter_render_sounds_from_the_frame_its_note_was_scheduled_for() {
    const SAMPLE_RATE: f32 = 48_000.0;
    const ONSET_SECONDS: f64 = 0.01;
    const ONSET_FRAME: usize = 480;
    const FRAMES: usize = 1_440;

    let rendered = render_offline_batch(
        &midi_batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                               "parameterValues": {} } ],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "schedule-midi",
                "trackId": "t1",
                "deviceId": "d-ferm",
                "probabilitySeed": MIDI_PROBABILITY_SEED,
                "notes": [ note_at(ONSET_SECONDS, 60, 0) ],
            }
        ])),
        &sample_pool(),
        &mut LevainBankStore::default(),
        FRAMES,
        SAMPLE_RATE,
    )
    .expect("a fermenter renders offline");

    // Interleaved stereo, so a frame is a pair.
    assert!(
        rendered[..ONSET_FRAME * 2]
            .iter()
            .all(|sample| *sample == 0.0),
        "the render carried signal before the note was scheduled for"
    );
    assert!(
        rendered[ONSET_FRAME * 2..]
            .iter()
            .any(|sample| *sample != 0.0),
        "the note never sounded in the offline render"
    );
}
