mod reports;

use crate::block_on_test;
use crate::commands::graph::probe::*;
use crate::commands::graph::tests::support::{
    batch, hosted_plugin_strip, map_offline_against, note_at, state_attaching, strip_state,
    track_strip, MIDI_PROBABILITY_SEED,
};
use crate::commands::graph::wire::*;
use crate::commands::offline_plugins::OFFLINE_NOTE_EVENT_CEILING;
use crate::state::AppState;
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use serde_json::Value;

fn session_key(session_id: &str, revision: u64) -> Option<Value> {
    Some(json!({ "sessionId": session_id, "revision": revision }))
}

fn fader_step(track_id: &str) -> Value {
    json!({ "kind": "write-parameter",
            "target": { "kind": "track-fader", "trackId": track_id },
            "write": { "shape": "step", "value": 0.5, "time": 0.25 } })
}

fn batch_of(commands: Value) -> Value {
    json!({ "schemaVersion": 1, "commands": commands })
}

/// The mapping session's reason to exist (#2225): the second apply names
/// the session with an **empty** prior, and still maps against the strip
/// the first apply built — only the kept registry can know it. Without
/// the session (revert the resume path) this refuses "unknown strip".
#[test]
fn a_mapping_session_resumes_the_prior_graph_without_resending_it() {
    let state = AppState::default();

    let first = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([track_strip("t1")])),
        48_000.0,
        session_key("s1", 0),
        &state,
    ))
    .expect("establishing apply resolves");
    assert_eq!(first["acceptance"], "accepted");

    let second = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        session_key("s1", 1),
        &state,
    ))
    .expect("resumed apply resolves");
    // The acceptance is the discriminating fact: a fader write on "t1"
    // maps only against a registry that still holds the first apply's
    // strip, so without the resume this is `rejected: unknown strip`.
    assert_eq!(second["acceptance"], "accepted", "got: {second}");
    assert_eq!(second["application"], "applied");
}

/// Whole-or-nothing across the session: a rejected batch advances
/// nothing, so the next apply resumes at the same revision — and an apply
/// claiming the rejected batch's revision faults instead of resuming a
/// history that was never committed.
#[test]
fn a_rejected_batch_does_not_advance_the_mapping_session() {
    let state = AppState::default();

    block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([track_strip("t1")])),
        48_000.0,
        session_key("s1", 0),
        &state,
    ))
    .expect("establishing apply resolves");

    let refused = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([fader_step("missing")])),
        48_000.0,
        session_key("s1", 1),
        &state,
    ))
    .expect("a refusal resolves to a result");
    assert_eq!(refused["acceptance"], "rejected");

    let fault = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        session_key("s1", 2),
        &state,
    ))
    .expect_err("a revision the session never reached is not resumable");
    assert!(fault.starts_with("mapping session unknown"), "got: {fault}");

    let resumed = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        session_key("s1", 1),
        &state,
    ))
    .expect("the committed revision still resumes");
    assert_eq!(resumed["acceptance"], "accepted");
}

/// The recovery leg the TS backend drives on a session fault: an unknown
/// session with a nonzero revision faults with the seam's prefix, and the
/// retry carrying the full prior at that revision re-establishes it —
/// after which the empty-prior resume works again.
#[test]
fn an_evicted_session_faults_and_a_full_prior_reestablishes_it() {
    let state = AppState::default();

    let fault = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        session_key("s1", 1),
        &state,
    ))
    .expect_err("an unheld session at a nonzero revision faults");
    assert!(fault.starts_with("mapping session unknown"), "got: {fault}");

    let reestablished = block_on_test(map_graph_batch(
        json!([track_strip("t1")]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        session_key("s1", 1),
        &state,
    ))
    .expect("a full prior at the stated revision re-establishes");
    assert_eq!(reestablished["acceptance"], "accepted");

    let resumed = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        session_key("s1", 2),
        &state,
    ))
    .expect("the re-established session resumes without a prior");
    assert_eq!(resumed["acceptance"], "accepted");
}

/// The cap is the boundedness claim: sessions past
/// [`MAX_MAPPING_SESSIONS`] evict least-recently-used, and the evicted
/// caller lands on the recoverable fault, never on silent growth.
#[test]
fn mapping_sessions_evict_least_recently_used_past_the_cap() {
    let state = AppState::default();

    for index in 0..=MAX_MAPPING_SESSIONS {
        block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([track_strip("t1")])),
            48_000.0,
            session_key(&format!("s{index}"), 0),
            &state,
        ))
        .expect("establishing apply resolves");
    }

    let fault = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        session_key("s0", 1),
        &state,
    ))
    .expect_err("the least-recently-used session was evicted");
    assert!(fault.starts_with("mapping session unknown"), "got: {fault}");

    let survivor = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        session_key(&format!("s{MAX_MAPPING_SESSIONS}"), 1),
        &state,
    ))
    .expect("the most recent session survives the cap");
    assert_eq!(survivor["acceptance"], "accepted");
}

/// Stateless callers are untouched: no `session` (or an explicit null) is
/// exactly the pre-session behaviour, and a session key that does not
/// deserialize is a named transport error rather than a silent stateless
/// fallback.
#[test]
fn an_absent_or_null_session_stays_stateless_and_a_malformed_one_errors() {
    let state = AppState::default();

    let with_null = block_on_test(map_graph_batch(
        json!([track_strip("t1")]),
        batch_of(json!([fader_step("t1")])),
        48_000.0,
        Some(Value::Null),
        &state,
    ))
    .expect("a null session maps statelessly");
    assert_eq!(with_null["acceptance"], "accepted");

    let malformed = block_on_test(map_graph_batch(
        json!([]),
        batch_of(json!([])),
        48_000.0,
        Some(json!({ "sessionId": 7 })),
        &state,
    ))
    .expect_err("a malformed session key errors by name");
    assert!(
        malformed.contains("Invalid mapping session key"),
        "got: {malformed}"
    );
}

/// One decision for both offline seams: the probe `map_graph_batch`
/// admits and refuses exactly the hosted devices the render's mapping
/// does, with the same reason. Mutation: map the probe against an empty
/// lookup again — the attached rows diverge.
#[test]
fn the_offline_probe_admits_and_refuses_exactly_what_the_render_maps() {
    let cases = [
        (hosted_plugin_strip(true, false), AppState::default()),
        (
            hosted_plugin_strip(true, false),
            state_attaching("inst-1", 1_007, DeviceKind::Effect),
        ),
        (
            hosted_plugin_strip(false, false),
            state_attaching("inst-1", 1_007, DeviceKind::Effect),
        ),
        (
            hosted_plugin_strip(true, false),
            state_attaching("inst-1", 1_007, DeviceKind::Generator),
        ),
    ];
    let mut admitted = 0;
    for (commands, state) in cases {
        let render = map_offline_against(&batch(commands.clone()), &state).map(|_| ());
        let probe = block_on_test(map_graph_batch(
            json!([]),
            json!({ "schemaVersion": 1, "commands": commands }),
            48_000.0,
            None,
            &state,
        ))
        .expect("the probe answers");
        let probe = match probe["acceptance"].as_str() {
            Some("accepted") => Ok(()),
            _ => Err(probe["reason"].as_str().unwrap_or_default().to_string()),
        };
        assert_eq!(probe, render, "the probe and the render decide alike");
        admitted += usize::from(probe.is_ok());
    }
    assert_eq!(
        admitted, 3,
        "the attached effect, its silent strip and the attached instrument map"
    );
}

/// Session-replay concatenation packs already-accepted history into one
/// `GraphBatchPayload`. Each original batch can sit under the ceiling
/// while the concatenated prior does not — that is a transport fault for
/// commands the process already took. Chunking the replay under the
/// per-batch ceiling maps them; raising the ceiling to cover all history
/// would unbounded-size the process-lifetime rings.
#[test]
fn map_graph_batch_replays_a_prior_past_the_command_ceiling() {
    let state = AppState::default();
    let transport = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
    let strip_id = "t-remainder";
    let mut prior: Vec<Value> = (0..MAX_BATCH_COMMANDS).map(|_| transport.clone()).collect();
    prior.push(track_strip(strip_id));

    let result = block_on_test(map_graph_batch(
        json!(prior),
        json!({ "schemaVersion": 1, "commands": [fader_step(strip_id)] }),
        48_000.0,
        None,
        &state,
    ))
    .expect("a prior one command past the ceiling must still replay");

    assert_eq!(result["acceptance"], "accepted", "got: {result}");
    assert_eq!(result["application"], "applied", "got: {result}");
}

/// A resumed mapping session carries the note events its earlier batches
/// scheduled, so the probe refuses a total past the ceiling exactly as a
/// fresh replay of the same history does, and accepts one at the ceiling.
#[test]
fn a_resumed_mapping_session_counts_the_note_events_its_earlier_batches_scheduled() {
    const FIRST_EVENTS: usize = OFFLINE_NOTE_EVENT_CEILING / 2;
    let schedule = |count: usize, first_index: usize| {
        let notes: Vec<Value> = (first_index..first_index + count)
            .map(|index| note_at(index as f64 / 48_000.0, 60, 0))
            .collect();
        json!({ "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
                "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": notes })
    };
    let strip = json!({
        "kind": "create-track-strip",
        "trackId": "t1",
        "name": "Lead",
        "state": strip_state(1.0),
        "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                       "parameterValues": {} } ],
        "honorMuted": true,
        "contributesAudio": true
    });
    let resumed_probe = |second_events: usize| {
        let state = AppState::default();
        let first = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([strip.clone(), schedule(FIRST_EVENTS, 0)])),
            48_000.0,
            session_key("s1", 0),
            &state,
        ))
        .expect("establishing apply resolves");
        assert_eq!(first["acceptance"], "accepted", "{first}");
        block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([schedule(second_events, FIRST_EVENTS)])),
            48_000.0,
            session_key("s1", 2),
            &state,
        ))
        .expect("a refusal resolves to a result")
    };
    let fresh_probe = |second_events: usize| {
        let state = AppState::default();
        block_on_test(map_graph_batch(
            json!([strip.clone(), schedule(FIRST_EVENTS, 0)]),
            batch_of(json!([schedule(second_events, FIRST_EVENTS)])),
            48_000.0,
            None,
            &state,
        ))
        .expect("a refusal resolves to a result")
    };

    let at_ceiling = resumed_probe(OFFLINE_NOTE_EVENT_CEILING - FIRST_EVENTS);
    assert_eq!(at_ceiling["acceptance"], "accepted", "{at_ceiling}");

    let over = resumed_probe(OFFLINE_NOTE_EVENT_CEILING - FIRST_EVENTS + 1);
    assert_eq!(over["acceptance"], "rejected", "{over}");
    let fresh = fresh_probe(OFFLINE_NOTE_EVENT_CEILING - FIRST_EVENTS + 1);
    assert_eq!(fresh["acceptance"], "rejected", "{fresh}");
    assert_eq!(
        over["reason"], fresh["reason"],
        "resumed: {over}; fresh: {fresh}"
    );
}
