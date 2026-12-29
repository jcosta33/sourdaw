mod channel_messages;

mod live;

use crate::commands::graph::registry::*;
use crate::state::TimelineSamplePool;
use daw_engine::midi::note_store::MIDI_NOTE_STORE_CAPACITY;
use daw_engine::midi_fx::{probability_percent_to_cutoff, PROBABILITY_CUTOFF_RANGE};
use daw_engine::scheduler::GraphCommand;
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;
use crate::commands::graph::tests::support::{MIDI_DEVICE_EFFECT_ID, MIDI_PROBABILITY_SEED, batch, map_unbound_batch, midi_batch, note_at, registry_with_hosted_device, sample_pool, schedule_midi_batch, strip_state};


#[test]
fn schedule_midi_maps_seconds_to_frames_on_the_devices_engine_plugin() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    let samples = TimelineSamplePool::default();
    // Written out of frame order: the producer's order is not the store's,
    // and the store refuses a batch that arrives unordered.
    let batch = schedule_midi_batch(
        "t1",
        "d1",
        json!([
            { "time": 0.5, "note": 64, "velocity": 100, "channel": 3, "isNoteOn": false },
            note_at(0.25, 60, 1),
        ]),
    );

    let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
        .expect("a schedule-midi on a registered hosted device maps");

    assert_eq!(mapped.ops.len(), 1);
    let GraphCommand::ScheduleMidiNotes { plugin_id, notes } = &mapped.ops[0] else {
        panic!("schedule-midi must map onto ScheduleMidiNotes");
    };
    assert_eq!(*plugin_id, MIDI_DEVICE_EFFECT_ID);
    let frames: Vec<u64> = notes.iter().map(|note| note.at_frame).collect();
    assert_eq!(frames, vec![12_000, 24_000]);

    assert_eq!(notes[0].event.note, 60);
    assert_eq!(notes[0].event.channel, 1);
    assert!(notes[0].event.is_note_on);
    assert_eq!(notes[1].event.note, 64);
    assert_eq!(notes[1].event.channel, 3);
    assert!(!notes[1].event.is_note_on);

    for note in notes.iter() {
        assert_eq!(
            note.event.frame_offset, 0,
            "delivery stamps the offset; the store carries zero"
        );
        assert_eq!(
            note.event.probability_cutoff, PROBABILITY_CUTOFF_RANGE,
            "an unstated probability always plays"
        );
        assert_eq!(
            note.event.project_probability_seed, MIDI_PROBABILITY_SEED,
            "the command's project seed is stamped on every note it maps"
        );
    }
}


/// A stated articulation reaches the note the store holds, and a note that
/// states none carries none.
///
/// Both halves are claims. A mapper that dropped the field would leave
/// every articulated clip note sounding on whatever articulation its
/// instrument happened to stand on; one that filled an absence with a
/// default would pin every other note to articulation 0, which is a sound
/// of its own rather than the absence the wire means.
#[test]
fn schedule_midi_carries_a_stated_articulation_and_nothing_for_an_unstated_one() {
    /// `pizzicato` in the project's own articulation table.
    const ARTICULATION: u16 = 10;

    let mut registry = registry_with_hosted_device("t1", "d1");
    let samples = TimelineSamplePool::default();
    let batch = schedule_midi_batch(
        "t1",
        "d1",
        json!([
            {
                "time": 0.0, "note": 60, "velocity": 100, "channel": 0, "isNoteOn": true,
                "articulationId": ARTICULATION,
            },
            note_at(0.25, 62, 0),
        ]),
    );

    let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
        .expect("a schedule-midi on a registered hosted device maps");
    let GraphCommand::ScheduleMidiNotes { notes, .. } = &mapped.ops[0] else {
        panic!("schedule-midi must map onto ScheduleMidiNotes");
    };

    assert_eq!(
        notes[0].event.articulation_id,
        Some(ARTICULATION),
        "the stated articulation must reach the stored note"
    );
    assert_eq!(
        notes[1].event.articulation_id, None,
        "a note stating no articulation must carry none, not a default"
    );
}


/// The web carrier's twin is `matches the fixed cross-runtime tuple corpus`
/// in `src/modules/MIDI/useCases/__tests__/shouldPlayMidiEvent.spec.ts`, and
/// `daw_engine::midi_fx`'s `matches_the_cross_runtime_tuple_corpus` holds
/// the same rows as bare rolls. The pair below is that corpus's
/// `0xdecafbad` pair, which differs in the event identity alone.
///
/// Here the tuple travels the wire instead of being called directly: the
/// seed, the two hashes and the occurrence reach the store through
/// `schedule-midi`, and the stated chance becomes the cutoff — so a note
/// this command schedules sounds exactly when `shouldPlayMidiEvent` says
/// the same note sounds in the browser.
#[test]
fn a_scheduled_chance_note_is_decided_as_the_web_carrier_decides_it() {
    use daw_engine::midi_fx::{deterministic_probability_roll, hash_probability_id};

    let samples = TimelineSamplePool::default();

    for (event_id, corpus_roll, web_carrier_plays_it) in [
        ("event-alpha", 283_418_835_u32, true),
        ("event-beta", 3_377_534_636_u32, false),
    ] {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = schedule_midi_batch(
            "t1",
            "d1",
            json!([{
                "time": 0.0,
                "note": 60,
                "velocity": 100,
                "channel": 0,
                "isNoteOn": true,
                "probability": 0.5,
                "clipIdHash": hash_probability_id("clip-1"),
                "eventIdHash": hash_probability_id(event_id),
                "absoluteOccurrenceIndex": 0,
            }]),
        );

        let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
            .expect("a chance note on a registered hosted device maps");
        let GraphCommand::ScheduleMidiNotes { notes, .. } = &mapped.ops[0] else {
            panic!("schedule-midi must map onto ScheduleMidiNotes");
        };
        let event = &notes[0].event;

        let roll = deterministic_probability_roll(
            event.project_probability_seed,
            event.clip_id_hash,
            event.event_id_hash,
            event.absolute_occurrence_index,
        );
        assert_eq!(
            roll, corpus_roll,
            "the mapped note must roll the corpus stream for {event_id}"
        );
        assert_eq!(
            u64::from(roll) < event.probability_cutoff,
            web_carrier_plays_it,
            "the wire must decide {event_id} as the web carrier decides it"
        );
    }
}


/// A stated chance is a `0..=1` fraction on the wire and a percentage to
/// the shared converter, which is the only spelling a MIDI FX chain knows.
#[test]
fn schedule_midi_maps_a_stated_probability_onto_the_shared_cutoff() {
    let samples = TimelineSamplePool::default();
    let chance_note = |probability: Value| -> Value {
        json!([{
            "time": 0.0, "note": 60, "velocity": 100, "channel": 0,
            "isNoteOn": true, "probability": probability,
        }])
    };

    let mut registry = registry_with_hosted_device("t1", "d1");
    let batch = schedule_midi_batch("t1", "d1", chance_note(json!(0.5)));
    let mapped =
        map_unbound_batch(&batch, &mut registry, &samples, 48_000.0).expect("a stated chance maps");
    let GraphCommand::ScheduleMidiNotes { notes, .. } = &mapped.ops[0] else {
        panic!("schedule-midi must map onto ScheduleMidiNotes");
    };
    assert_eq!(
        notes[0].event.probability_cutoff,
        probability_percent_to_cutoff(50.0),
        "half a chance is fifty percent to the shared converter"
    );

    for outside in [1.5_f64, -0.1_f64] {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = schedule_midi_batch("t1", "d1", chance_note(json!(outside)));

        let refusal = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
            .expect_err("a chance outside the fraction is refused");

        assert!(
            refusal.contains(&format!(
                "schedule-midi: probability {outside} is outside 0..=1"
            )),
            "refusal must name the chance it read: {refusal}"
        );
    }
}


/// A built-in device is registered the way the topology fixtures register a
/// Knead — through the `create-track-strip` that carries it — which is what
/// puts it in the registry as a device the engine does not own, and so
/// holding no note store.
#[test]
fn schedule_midi_refuses_a_device_holding_no_note_store() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-knead", "type": "knead", "bypassed": false,
                           "parameterValues": {} } ],
            "honorMuted": true,
            "contributesAudio": true
        }])),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect("a strip carrying a built-in maps");

    // Both commands refuse whole, which is this module's law: an `Err` is
    // the absence of a `MappedBatch`, so no op reached the engine and the
    // working registry clone the mapper was handed is discarded with it.
    let mut working = registry.clone();
    let refusal = map_unbound_batch(
        &schedule_midi_batch("t1", "d-knead", json!([note_at(0.0, 60, 0)])),
        &mut working,
        &samples,
        48_000.0,
    )
    .expect_err("a built-in has no note store to schedule into");
    assert!(
        refusal.contains("schedule-midi: device 'd-knead' holds no note store"),
        "refusal must name the device holding no note store: {refusal}"
    );

    let mut working = registry.clone();
    let refusal = map_unbound_batch(
        &midi_batch(json!([{
            "kind": "clear-midi",
            "trackId": "t1",
            "deviceId": "d-knead",
            "fromTime": 0.0,
            "toTime": Value::Null,
        }])),
        &mut working,
        &samples,
        48_000.0,
    )
    .expect_err("a built-in has no note store to clear");
    assert!(
        refusal.contains("clear-midi: device 'd-knead' holds no note store"),
        "refusal must name the device holding no note store: {refusal}"
    );
}


#[test]
fn schedule_midi_refuses_a_note_the_store_cannot_address() {
    let samples = TimelineSamplePool::default();

    for (notes, expected) in [
        (
            json!([note_at(0.0, 60, 16)]),
            "channel 16 has no address in the note store",
        ),
        (
            json!([note_at(0.0, 128, 0)]),
            "note 128 has no address in the note store",
        ),
    ] {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = schedule_midi_batch("t1", "d1", notes);

        let refusal = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
            .expect_err("a note the store cannot address is refused");

        assert!(
            refusal.contains(expected),
            "refusal must name the address: {refusal}"
        );
    }
}


#[test]
fn schedule_midi_refuses_more_notes_than_the_store_holds() {
    let samples = TimelineSamplePool::default();
    let notes = |count: usize| -> Value {
        Value::Array(
            (0..count)
                .map(|index| note_at(index as f64 / 48_000.0, 60, 0))
                .collect(),
        )
    };

    let mut registry = registry_with_hosted_device("t1", "d1");
    let full = schedule_midi_batch("t1", "d1", notes(MIDI_NOTE_STORE_CAPACITY));
    let mapped = map_unbound_batch(&full, &mut registry, &samples, 48_000.0)
        .expect("a batch of exactly the store's capacity fits");
    assert_eq!(mapped.ops.len(), 1);

    let mut registry = registry_with_hosted_device("t1", "d1");
    let over = schedule_midi_batch("t1", "d1", notes(MIDI_NOTE_STORE_CAPACITY + 1));
    let refusal = map_unbound_batch(&over, &mut registry, &samples, 48_000.0)
        .expect_err("one note past the store's capacity is refused");
    assert!(
        refusal.contains(&format!(
            "past the store's ceiling of {MIDI_NOTE_STORE_CAPACITY}"
        )),
        "refusal must name the ceiling: {refusal}"
    );
}


#[test]
fn schedule_midi_refuses_a_device_on_another_strip() {
    let mut registry = registry_with_hosted_device("t1", "d1");
    registry.strips.insert(
        "t2".to_string(),
        StripEntry {
            native_id: 2,
            kind: StripKind::Track,
            vca_multiplier: 1.0,
            soloed: false,
            solo_safe: false,
            vca_id: None,
            contributes_audio: true,
            device_ids: Vec::new(),
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    let samples = TimelineSamplePool::default();
    let batch = schedule_midi_batch("t2", "d1", json!([note_at(0.0, 60, 0)]));

    let refusal = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
        .expect_err("a device held on another strip is refused");

    assert!(
        refusal.contains("schedule-midi: device 'd1' is not on strip 't2'"),
        "refusal must name the strip the device is not on: {refusal}"
    );
}
