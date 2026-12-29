use crate::commands::graph::device::*;
use crate::commands::graph::mapping::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::wire::*;
use crate::commands::levain::LevainBankStore;
use crate::state::{TimelineSample, TimelineSamplePool};
use daw_engine::offline::OfflineRenderer;
use daw_engine::plugin_slot::{MidiControlEvent, MidiNoteEvent};
use daw_engine::scheduler::GraphCommand;
use serde_json::json;
use serde_json::Value;
use std::collections::HashMap;

pub(in crate::commands::graph::tests) const UNREGISTERED_DEVICE_TYPE: &str =
    "test-unregistered-device";

/// Map a batch against an engine holding no hosted plugin instances and a
/// process holding no Levain bank — the state every case below is about
/// unless it says otherwise. A case about binding calls
/// [`map_bound_batch`] with the lookup it wants; a case about a Levain
/// bank calls [`map_batch`] itself with the store it wants.
pub(in crate::commands::graph::tests) fn map_unbound_batch(
    batch: &GraphBatchPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    sample_rate: f32,
) -> Result<MappedBatch, String> {
    map_bound_batch(batch, registry, samples, sample_rate, &HashMap::new())
}

/// Map a batch against a given hosted-plugin lookup, and a process holding
/// no Levain bank.
pub(in crate::commands::graph::tests) fn map_bound_batch(
    batch: &GraphBatchPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    sample_rate: f32,
    engine_owned_devices: &HashMap<String, EngineOwnedDevice>,
) -> Result<MappedBatch, String> {
    map_batch(
        batch,
        registry,
        samples,
        sample_rate,
        &mut HostedInstances::engine(engine_owned_devices.clone()),
        &mut AttachedCrumbs::default(),
        &mut LevainBankStore::default(),
    )
    .map_err(|refusal| refusal.to_string())
}

pub(in crate::commands::graph::tests) fn sample_pool() -> TimelineSamplePool {
    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "source-a".to_string(),
        TimelineSample {
            left: vec![0.5; 48_000].into(),
            right: vec![0.5; 48_000].into(),
            sample_rate: 48_000.0,
        },
    );
    samples
}

pub(in crate::commands::graph::tests) fn strip_state(gain: f64) -> Value {
    json!({ "gain": gain, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 })
}

pub(in crate::commands::graph::tests) fn batch(commands: Value) -> GraphBatchPayload {
    serde_json::from_value(json!({ "schemaVersion": 1, "commands": commands }))
        .expect("the test batch should deserialize")
}

/// How many locates a mapping queued. `GraphCommand` carries no `Debug`, so
/// the shape is counted rather than printed.
pub(in crate::commands::graph::tests) fn seek_count(ops: &[GraphCommand]) -> usize {
    ops.iter()
        .filter(|op| matches!(op, GraphCommand::SeekFrames(_)))
        .count()
}

pub(in crate::commands::graph::tests) fn pan_step(track: &str, value: f64, time: f64) -> Value {
    json!({ "kind": "write-parameter",
            "target": { "kind": "track-pan", "trackId": track },
            "write": { "shape": "step", "value": value, "time": time } })
}

pub(in crate::commands::graph::tests) fn track_strip(track: &str) -> Value {
    json!({ "kind": "create-track-strip", "trackId": track, "name": "T",
            "state": strip_state(1.0), "devices": [],
            "honorMuted": true, "contributesAudio": true })
}

pub(in crate::commands::graph::tests) fn knead_insert(track: &str, device: &str) -> Value {
    json!({ "kind": "insert-device", "trackId": track, "index": 0,
            "device": { "id": device, "type": "knead", "bypassed": false,
                        "parameterValues": {} } })
}

pub(in crate::commands::graph::tests) fn device_hold(
    track: &str,
    device: &str,
    parameter: &str,
    time: f64,
) -> Value {
    json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": track,
                        "deviceId": device, "parameterId": parameter },
            "write": { "shape": "hold", "time": time } })
}

/// Push one mapped batch behind a fence, exactly as
/// `EngineHandle::send_graph_batch` publishes the live ones — the fence
/// is what the drain counts, so the ledger's batch numbers only line up
/// when the test fences too.
pub(in crate::commands::graph::tests) fn send_mapped(
    renderer: &mut OfflineRenderer,
    ops: Vec<GraphCommand>,
) {
    renderer
        .push(GraphCommand::BeginBatch {
            commands: ops.len(),
        })
        .expect("the fence fits");
    for op in ops {
        renderer.push(op).expect("the batch fits");
    }
}

/// The full admission cycle of one live batch, driven synchronously:
/// release what the echo proves landed, map against a working clone,
/// send behind a fence, commit the clone.
pub(in crate::commands::graph::tests) fn admit_and_send(
    registry: &mut GraphRegistry,
    renderer: &mut OfflineRenderer,
    commands: Value,
    samples: &TimelineSamplePool,
) -> Result<(), String> {
    registry.release_landed(renderer.graph_progress());
    let mut working = registry.clone();
    let mapped = map_unbound_batch(&batch(commands), &mut working, samples, 48_000.0)?;
    send_mapped(renderer, mapped.ops);
    *registry = working;
    Ok(())
}

/// How many fences a drain would meet on this ring, leaving it empty for
/// the next batch. `GraphCommand` carries no `Debug`, so the ring is
/// counted rather than printed.
pub(in crate::commands::graph::tests) fn drain_counting_fences(
    commands: &mut rtrb::Consumer<GraphCommand>,
) -> usize {
    let mut fences = 0;
    while let Ok(command) = commands.pop() {
        if matches!(command, GraphCommand::BeginBatch { .. }) {
            fences += 1;
        }
    }
    fences
}

// ── Immediate device parameters ────────────────────────────

/// The effect id every built-in device below is registered under.
pub(in crate::commands::graph::tests) const IMMEDIATE_PARAM_EFFECT_ID: usize = 7;

// ── Scheduled MIDI ─────────────────────────────────────────────────────

/// The engine plugin id the hosted device below is registered under.
pub(in crate::commands::graph::tests) const MIDI_DEVICE_EFFECT_ID: usize = 42;

pub(in crate::commands::graph::tests) fn midi_batch(commands: Value) -> GraphBatchPayload {
    serde_json::from_value(json!({ "schemaVersion": 1, "commands": commands }))
        .expect("the MIDI batch should deserialize")
}

/// The project seed the fixtures below schedule with. It is the seed of
/// the `0xdecafbad` rows in the cross-runtime corpus
/// ([`a_scheduled_chance_note_is_decided_as_the_web_carrier_decides_it`]),
/// so a fixture note and a pinned decision speak of the same project.
pub(in crate::commands::graph::tests) const MIDI_PROBABILITY_SEED: u32 = 0xdeca_fbad;

pub(in crate::commands::graph::tests) fn schedule_midi_batch(
    track_id: &str,
    device_id: &str,
    notes: Value,
) -> GraphBatchPayload {
    midi_batch(json!([{
        "kind": "schedule-midi",
        "trackId": track_id,
        "deviceId": device_id,
        "probabilitySeed": MIDI_PROBABILITY_SEED,
        "notes": notes,
    }]))
}

/// One note, spelled the way a producer spells the mandatory half of one.
pub(in crate::commands::graph::tests) fn note_at(time: f64, note: u8, channel: u8) -> Value {
    json!({
        "time": time,
        "note": note,
        "velocity": 100,
        "channel": channel,
        "isNoteOn": true,
    })
}

// ── Live MIDI ──────────────────────────────────────────────────────────

/// One `send-midi-note` batch, spelled the way a producer spells one.
pub(in crate::commands::graph::tests) fn send_midi_note_batch(
    track_id: &str,
    device_id: &str,
    note: u8,
    velocity: u8,
    channel: i16,
    is_note_on: bool,
) -> GraphBatchPayload {
    midi_batch(json!([{
        "kind": "send-midi-note",
        "trackId": track_id,
        "deviceId": device_id,
        "note": note,
        "velocity": velocity,
        "channel": channel,
        "isNoteOn": is_note_on,
    }]))
}

/// The one op a `send-midi-note` batch maps to, or a panic naming what it
/// mapped to instead.
pub(in crate::commands::graph::tests) fn only_note_op(
    ops: &[GraphCommand],
) -> (usize, MidiNoteEvent) {
    assert_eq!(ops.len(), 1, "a live note is one op and nothing else");
    match &ops[0] {
        GraphCommand::SendMidiNote(plugin_id, event) => (*plugin_id, *event),
        _ => panic!("a live note must map onto SendMidiNote"),
    }
}

/// One `send-midi-control` batch, spelled the way a producer spells one.
pub(in crate::commands::graph::tests) fn send_midi_control_batch(
    track_id: &str,
    device_id: &str,
    controller: u8,
    value: u8,
    channel: i16,
) -> GraphBatchPayload {
    midi_batch(json!([{
        "kind": "send-midi-control",
        "trackId": track_id,
        "deviceId": device_id,
        "controller": controller,
        "value": value,
        "channel": channel,
    }]))
}

/// The one op a `send-midi-control` batch maps to, or a panic naming what
/// it mapped to instead.
pub(in crate::commands::graph::tests) fn only_control_op(
    ops: &[GraphCommand],
) -> (usize, MidiControlEvent) {
    assert_eq!(ops.len(), 1, "a live controller is one op and nothing else");
    match &ops[0] {
        GraphCommand::SendMidiControl(plugin_id, event) => (*plugin_id, *event),
        _ => panic!("a live controller must map onto SendMidiControl"),
    }
}

// ── The live producer's batch, against the real mapper ─────────────────

pub(in crate::commands::graph::tests) fn replacing_batch(commands: Value) -> GraphBatchPayload {
    serde_json::from_value(
        json!({ "schemaVersion": 1, "replaceTopology": true, "commands": commands }),
    )
    .expect("the test batch should deserialize")
}

/// A contributing strip carrying one device of the named type, spelled the
/// way a project spells a built-in.
pub(in crate::commands::graph::tests) fn strip_with_device(
    device_id: &str,
    device_type: &str,
    parameter_values: Value,
) -> Value {
    json!([{
        "kind": "create-track-strip",
        "trackId": "t1",
        "name": "Lead",
        "state": strip_state(1.0),
        "devices": [ { "id": device_id, "type": device_type, "bypassed": false,
                       "parameterValues": parameter_values } ],
        "honorMuted": true,
        "contributesAudio": true
    }])
}

/// The effect ids a mapping registered a body under, in the order it
/// registered them. `GraphCommand` carries no `Debug`, so the ids are what
/// a spec compares two mappings by.
pub(in crate::commands::graph::tests) fn registered_effect_ids(ops: &[GraphCommand]) -> Vec<usize> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::AddDetachedEffect(effect_id, _, _) => Some(*effect_id),
            _ => None,
        })
        .collect()
}
