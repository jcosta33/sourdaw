mod fader_parity;

mod instances;

mod mix;

mod render_invariance;

mod sectioned;

mod vca;

mod vca_automation;

mod vca_mapping;

use crate::commands::graph::device::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::samples::*;
use crate::commands::graph::wire::*;
use crate::block_on_test;
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::OFFLINE_NOTE_EVENT_CEILING;
use crate::state::AppState;
use daw_engine::midi::note_store::MIDI_NOTE_STORE_CAPACITY;
use serde_json::json;
use serde_json::Value;
use crate::commands::graph::tests::support::{MIDI_PROBABILITY_SEED, batch, midi_batch, note_at, sample_pool, strip_state};


fn clip_and_gain_batch() -> GraphBatchPayload {
    batch(json!([
        {
            "kind": "create-track-strip",
            "trackId": "track-1",
            "name": "Vox",
            "state": strip_state(0.5),
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true
        },
        {
            "kind": "schedule-clip",
            "playback": {
                "trackId": "track-1",
                "source": { "sourceId": "source-a" },
                "startTime": 0,
                "sourceOffsetSeconds": 0,
                "durationSeconds": 0.1,
                "playbackRate": 1,
                "gain": 1,
                "fade": { "microFadeSeconds": 0 }
            }
        }
    ]))
}


#[test]
fn an_offline_render_is_deterministic_and_a_clip_through_a_fader_is_audible() {
    let samples = sample_pool();

    let first = render_offline_batch(
        &clip_and_gain_batch(),
        &samples,
        &mut LevainBankStore::default(),
        4_800,
        48_000.0,
    )
    .expect("the render should succeed");
    let second = render_offline_batch(
        &clip_and_gain_batch(),
        &samples,
        &mut LevainBankStore::default(),
        4_800,
        48_000.0,
    )
    .expect("the render should succeed");

    assert_eq!(first, second, "same batch, same frames, same bits");
    assert!(first.iter().any(|sample| *sample != 0.0));
    // 0.5 material through the 0.5 fader the strip state asked for.
    assert_eq!(first[0], 0.25);
    assert_eq!(first[1], 0.25);
}


#[test]
fn a_refused_offline_batch_renders_nothing() {
    let samples = sample_pool();
    let refused = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(0.5),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "schedule-clip", "playback": {
            "trackId": "t1", "source": { "sourceId": "source-a" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
            "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } },
        { "kind": "set-track-output", "trackId": "missing", "target": { "kind": "master" } }
    ]));

    let refusal = render_offline_batch(
        &refused,
        &samples,
        &mut LevainBankStore::default(),
        4_800,
        48_000.0,
    )
    .expect_err("the whole batch must refuse before any application");
    assert!(refusal.contains("commands[2]"));

    // And the refusal really did precede application: a fresh render of
    // an empty batch over the same pool is silence, bit for bit.
    let silence = render_offline_batch(
        &batch(json!([])),
        &samples,
        &mut LevainBankStore::default(),
        4_800,
        48_000.0,
    )
    .expect("an empty batch renders");
    assert!(silence.iter().all(|sample| *sample == 0.0));
}


/// An offline render holds the whole arrangement at once, so a built-in
/// instrument's store is sized from the notes the batch sends it: two
/// batches that together pass the live store's reserve print whole, where
/// a store built at the live reserve would refuse the second on the render
/// thread and the render would be refused for the rests it would carry.
#[test]
fn an_offline_render_sizes_a_builtins_note_store_from_the_notes_it_is_sent() {
    const SAMPLE_RATE: f32 = 48_000.0;
    // Five frames apart: no block holds more than its event buffer does.
    let filling: Vec<Value> = (0..3 * MIDI_NOTE_STORE_CAPACITY)
        .map(|index| note_at((480 + 5 * index) as f64 / f64::from(SAMPLE_RATE), 60, 0))
        .collect();
    let commands = |second: Value| {
        json!([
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
            { "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
              "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": filling },
            second,
        ])
    };
    let second_batch = |notes: Value| {
        json!({ "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
                "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": notes })
    };
    let render = |second: Value| {
        render_offline_batch(
            &midi_batch(commands(second)),
            &sample_pool(),
            &mut LevainBankStore::default(),
            40_000,
            SAMPLE_RATE,
        )
    };

    render(second_batch(json!([note_at(0.005, 62, 0)])))
        .expect("a store sized from both batches takes the second");
}


/// The offline ceiling is the one an offline mapping refuses by: more
/// events than the live store holds map, one past the offline ceiling is
/// refused by name.
#[test]
fn an_offline_mapping_refuses_a_batch_past_the_offline_note_ceiling() {
    let map = |count: usize| {
        let notes: Vec<Value> = (0..count)
            .map(|index| note_at(index as f64 / 48_000.0, 60, 0))
            .collect();
        let commands = json!([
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
            { "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
              "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": notes },
        ]);
        map_offline_batch(
            &midi_batch(commands),
            &sample_pool(),
            &mut LevainBankStore::default(),
            48_000.0,
            &mut HostedInstances::default(),
        )
        .map(|ops| ops.len())
        .map_err(|refusal| refusal.to_string())
    };

    map(MIDI_NOTE_STORE_CAPACITY + 1).expect("past the live reserve, within the offline one");
    map(OFFLINE_NOTE_EVENT_CEILING).expect("exactly the offline ceiling fits");
    let refusal = map(OFFLINE_NOTE_EVENT_CEILING + 1)
        .expect_err("one event past the offline ceiling is refused");
    assert!(
        refusal.contains(&format!(
            "past the store's ceiling of {OFFLINE_NOTE_EVENT_CEILING}"
        )),
        "{refusal}"
    );
}


/// More notes at one frame than a block's event buffer holds: the buffer
/// refuses the rest, and a print without them is not the batch.
#[test]
fn an_offline_render_refuses_notes_past_the_blocks_event_buffer() {
    const SAMPLE_RATE: f32 = 48_000.0;
    let chord: Vec<Value> = (0..200u32)
        .map(|index| note_at(0.01, (index % 128) as u8, (index / 128) as u8))
        .collect();

    let refusal = render_offline_batch(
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
            { "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
              "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": chord },
        ])),
        &sample_pool(),
        &mut LevainBankStore::default(),
        1_440,
        SAMPLE_RATE,
    )
    .expect_err("the block's event buffer cannot hold the chord");

    assert!(
        refusal.starts_with("offline-render-dropped-midi:")
            && refusal.contains("note-store batch refusals: 0, event-buffer overflows: ")
            && !refusal.contains("event-buffer overflows: 0"),
        "{refusal}"
    );
}


fn register_constant_sample(state: &AppState, source_id: &str, value: f32, frames: usize) {
    let pcm: Vec<f32> = vec![value; frames * 2];
    let mut bytes = Vec::with_capacity(pcm.len() * 4);
    for sample in pcm {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    block_on_test(register_timeline_sample(
        source_id.to_string(),
        48_000.0,
        2,
        bytes,
        state,
    ))
    .expect("register constant sample");
}


fn decode_interleaved_stereo(bytes: &[u8]) -> (Vec<f32>, Vec<f32>) {
    let mut left = Vec::with_capacity(bytes.len() / 8);
    let mut right = Vec::with_capacity(bytes.len() / 8);
    for chunk in bytes.as_chunks::<8>().0 {
        left.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        right.push(f32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]));
    }
    (left, right)
}


fn schedule_clip_json(track_id: &str, clip_id: &str, source_id: &str) -> Value {
    json!({
        "kind": "schedule-clip",
        "playback": {
            "trackId": track_id,
            "clipId": clip_id,
            "source": { "kind": "sample", "sourceId": source_id },
            "startTime": 0.0,
            "sourceOffsetSeconds": 0.0,
            "durationSeconds": 256.0 / 48_000.0,
            "gain": 1.0,
            "playbackRate": 1.0,
            "fade": { "microFadeSeconds": 0.0 }
        }
    })
}
