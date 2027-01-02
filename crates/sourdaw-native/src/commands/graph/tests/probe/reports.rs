use crate::block_on_test;
use crate::commands::graph::device::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::probe::*;
use crate::commands::graph::tests::live::preparation::prepare_versioned_native_test_sample;
use crate::commands::graph::tests::support::{
    knead_insert, midi_batch, note_at, sample_pool, strip_state, track_strip, MIDI_PROBABILITY_SEED,
};
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::OFFLINE_NOTE_EVENT_CEILING;
use crate::state::AppState;
use serde_json::json;
use serde_json::Value;

/// Debt 4's report wire: `map_graph_batch` answers the incoming batch's
/// touched-strip reports against the graph the prior commands built —
/// with nothing rendered and no `runtimeRevision`, which the TS backend
/// owns.
#[test]
fn map_graph_batch_reports_the_incoming_batches_touched_strips() {
    let state = AppState::default();
    let prior = json!([track_strip("t1"), knead_insert("t1", "d1")]);
    let incoming = json!({ "schemaVersion": 1,
        "correlation": { "appRevision": 3, "projectRevision": "p1" },
        "commands": [
            { "kind": "insert-device", "trackId": "t1", "index": 1,
              "device": { "id": "d2", "type": "knead", "bypassed": false,
                          "parameterValues": {} } },
            track_strip("t2"),
        ] });

    let result = block_on_test(map_graph_batch(prior, incoming, 48_000.0, None, &state))
        .expect("a mappable batch resolves");

    assert_eq!(result["acceptance"], "accepted");
    assert_eq!(result["application"], "applied");
    // No runtime ran, so no runtime revision may be claimed.
    assert!(result.get("runtimeRevision").is_none());
    // And no fence was published, so there is no batch number for a
    // transport reading to be held against either.
    assert!(result.get("admittedBatch").is_none());
    // The correlation is echoed, not validated: a mapping races nothing.
    assert_eq!(result["correlation"]["appRevision"], 3);
    // Reports cover exactly the strips the *incoming* batch touched —
    // and t1's chain is the realized one the prior built plus this
    // batch's insert, which only the carried registry can know.
    assert_eq!(
        result["reports"],
        json!([
            { "kind": "track", "id": "t1", "deviceIds": ["d1", "d2"] },
            { "kind": "track", "id": "t2", "deviceIds": [] },
        ])
    );
}

/// The two failure vocabularies of the mapping wire: an incoming batch
/// that cannot map is the contract's `rejected` result naming its own
/// command indices; a prior sequence that no longer replays is a
/// transport error — those commands were accepted once, so blaming the
/// incoming batch would name the wrong commands.
#[test]
fn map_graph_batch_rejects_the_incoming_batch_and_faults_a_broken_prior() {
    let state = AppState::default();

    let result = block_on_test(map_graph_batch(
        json!([track_strip("t1")]),
        json!({ "schemaVersion": 1, "commands": [
            { "kind": "set-track-output", "trackId": "missing",
              "target": { "kind": "master" } }
        ] }),
        48_000.0,
        None,
        &state,
    ))
    .expect("a refusal resolves to a result");
    assert_eq!(result["acceptance"], "rejected");
    assert!(result["reason"]
        .as_str()
        .expect("the reason names the command")
        .contains("commands[0]"));

    let fault = block_on_test(map_graph_batch(
        json!([track_strip("t1"), track_strip("t1")]),
        json!({ "schemaVersion": 1, "commands": [] }),
        48_000.0,
        None,
        &state,
    ))
    .expect_err("a prior that no longer maps is a transport fault");
    // Leading, not merely present: the TS consumer keys its rethrow off
    // the prefix, so the marker has to open the message.
    assert!(
        fault.starts_with("previously applied commands no longer map"),
        "got: {fault}"
    );
}

/// The probe refuses what the render refuses: note events at one device
/// across the replayed prior and the incoming batch share one render store,
/// so each part under the ceiling can still pass it together.
#[test]
fn map_graph_batch_counts_note_events_across_the_prior_and_the_batch() {
    const PRIOR_EVENTS: usize = OFFLINE_NOTE_EVENT_CEILING / 2;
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
    let probe = |batch_events: usize| {
        let state = AppState::default();
        block_on_test(map_graph_batch(
            json!([strip.clone(), schedule(PRIOR_EVENTS, 0)]),
            json!({ "schemaVersion": 1,
                    "commands": [schedule(batch_events, PRIOR_EVENTS)] }),
            48_000.0,
            None,
            &state,
        ))
        .expect("a refusal resolves to a result")
    };

    let at_ceiling = probe(OFFLINE_NOTE_EVENT_CEILING - PRIOR_EVENTS);
    assert_eq!(at_ceiling["acceptance"], "accepted", "{at_ceiling}");

    let over = probe(OFFLINE_NOTE_EVENT_CEILING - PRIOR_EVENTS + 1);
    assert_eq!(over["acceptance"], "rejected", "{over}");
    // The refusal one batch holding every event gets from the render
    let single = map_offline_batch(
        &midi_batch(json!([
            strip.clone(),
            schedule(OFFLINE_NOTE_EVENT_CEILING + 1, 0)
        ])),
        &sample_pool(),
        &mut LevainBankStore::default(),
        48_000.0,
        &mut HostedInstances::default(),
    )
    .map(|ops| ops.len())
    .expect_err("one batch past the offline ceiling is refused")
    .to_string();
    // (it also names the command it indexes, which a total has none to name).
    assert!(
        single.ends_with(
            over["reason"]
                .as_str()
                .expect("a rejection names its reason")
        ),
        "probe: {over}; render: {single}"
    );
}

#[test]
fn map_graph_batch_advertises_fractional_fades_only_on_correlated_stateless_empty_probe() {
    let state = AppState::default();
    let correlation = json!({ "appRevision": 0, "projectRevision": "probe" });
    let probe = json!({ "schemaVersion": 1, "correlation": correlation, "commands": [] });
    let run = |prior: Value, batch: Value, session: Option<Value>| {
        block_on_test(map_graph_batch(prior, batch, 48_000.0, session, &state))
            .expect("mapping resolves")
    };
    let accepted = run(json!([]), probe.clone(), None);
    assert_eq!(accepted["acceptance"], "accepted");
    assert_eq!(accepted["application"], "applied");
    assert_eq!(accepted["correlation"], correlation);
    assert_eq!(
        accepted["graphCapabilities"],
        json!({ "fractionalClipFadeIntervals": true })
    );
    for (prior, batch, session) in [
        (
            json!([]),
            json!({ "schemaVersion": 1, "commands": [] }),
            None,
        ),
        (json!([track_strip("t1")]), probe.clone(), None),
        (
            json!([]),
            json!({ "schemaVersion": 1, "correlation": correlation, "commands": [track_strip("t1")] }),
            None,
        ),
        (
            json!([]),
            json!({ "schemaVersion": 2, "correlation": correlation, "commands": [] }),
            None,
        ),
        (
            json!([]),
            json!({ "schemaVersion": 1, "correlation": correlation, "replaceTopology": true, "commands": [] }),
            None,
        ),
        (
            json!([]),
            json!({ "schemaVersion": 1, "correlation": correlation, "timelineLease": "unknown", "commands": [] }),
            None,
        ),
        (
            json!([]),
            probe.clone(),
            Some(json!({ "sessionId": "probe", "revision": 0 })),
        ),
    ] {
        assert!(run(prior, batch, session)
            .get("graphCapabilities")
            .is_none());
    }
}

#[test]
fn map_graph_batch_advertises_on_warm_material_runtime() {
    use crate::commands::timeline_sample_lifecycle::timeline_sample_lifecycle;

    let state = AppState::default();
    let correlation =
        json!({ "appRevision": 0, "projectRevision": "8d978bbf-604c-4b18-9102-d4322145f050" });
    let probe = json!({ "schemaVersion": 1, "correlation": correlation, "commands": [] });
    let run = || {
        block_on_test(map_graph_batch(
            json!([]),
            probe.clone(),
            48_000.0,
            None,
            &state,
        ))
        .expect("mapping resolves")
    };
    let assert_probe = |reply: &Value| {
        assert_eq!(reply["acceptance"], "accepted", "reply: {reply:#}");
        assert_eq!(reply["application"], "applied", "reply: {reply:#}");
        assert_eq!(reply["correlation"], correlation, "reply: {reply:#}");
        assert_eq!(
            reply["graphCapabilities"],
            json!({ "fractionalClipFadeIntervals": true }),
            "reply: {reply:#}"
        );
    };
    assert_probe(&run());

    let opened = block_on_test(timeline_sample_lifecycle(
        json!({ "action": "open" }),
        &state,
    ))
    .expect("timeline owner opens");
    let owner = opened["owner"].as_str().expect("owner returned");
    let lease = prepare_versioned_native_test_sample(&state, owner, 1.0);
    let prepared = block_on_test(timeline_sample_lifecycle(
        json!({ "action": "prepare", "owner": owner, "materials": [{
            "sourceId": "take", "version": "v1", "frames": 4,
            "channels": 1, "sampleRate": 48000
        }] }),
        &state,
    ))
    .expect("resident material is reusable");
    assert_eq!(prepared["missing"], json!([]));
    let samples = state.timeline_samples.lock().unwrap();
    assert_eq!(samples.timeline_lease_owner(&lease).unwrap(), owner);
    let before_bytes = samples.total_bytes();
    let (material, _) = samples
        .resolve_timeline_sample(Some(&lease), "take", Some("v1"))
        .unwrap();
    let before_left = material.left.clone();
    let before_right = material.right.clone();
    let before_rate = material.sample_rate;
    drop(samples);
    let before_revision = state.graph.lock().unwrap().runtime_revision;
    let before_sessions = {
        let sessions = state.graph_mapping_sessions.lock().unwrap();
        (sessions.sessions.len(), sessions.touch_counter)
    };

    assert_probe(&run());

    let operational = |batch: Value| {
        block_on_test(map_graph_batch(json!([]), batch, 48_000.0, None, &state))
            .expect("mapping resolves")
    };
    let leased = operational(
        json!({ "schemaVersion": 1, "timelineLease": lease, "commands": [track_strip("t1")] }),
    );
    assert_eq!(leased["acceptance"], "accepted", "reply: {leased:#}");
    assert_eq!(leased["application"], "applied", "reply: {leased:#}");
    assert!(leased.get("graphCapabilities").is_none());
    let unleased = operational(json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }));
    assert_eq!(unleased["acceptance"], "rejected", "reply: {unleased:#}");
    assert_eq!(
        unleased["application"], "not-applied",
        "reply: {unleased:#}"
    );
    assert_eq!(
        unleased["reason"],
        "Graph batch requires a timeline material lease"
    );
    assert!(unleased.get("graphCapabilities").is_none());
    for invalid in [
        json!(null),
        json!({"appRevision": 1, "projectRevision": "p"}),
        json!({"appRevision": 0, "projectRevision": ""}),
        json!({"appRevision": "0", "projectRevision": "p"}),
    ] {
        let reply =
            operational(json!({ "schemaVersion": 1, "correlation": invalid, "commands": [] }));
        assert!(reply.get("graphCapabilities").is_none(), "reply: {reply:#}");
        assert_eq!(reply["acceptance"], "rejected", "reply: {reply:#}");
    }
    let samples = state.timeline_samples.lock().unwrap();
    assert_eq!(samples.total_bytes(), before_bytes);
    assert_eq!(samples.timeline_lease_owner(&lease).unwrap(), owner);
    let (material, _) = samples
        .resolve_timeline_sample(Some(&lease), "take", Some("v1"))
        .unwrap();
    assert_eq!(material.left, before_left);
    assert_eq!(material.right, before_right);
    assert_eq!(material.sample_rate, before_rate);
    drop(samples);
    assert_eq!(
        state.graph.lock().unwrap().runtime_revision,
        before_revision
    );
    let sessions = state.graph_mapping_sessions.lock().unwrap();
    assert_eq!(
        (sessions.sessions.len(), sessions.touch_counter),
        before_sessions
    );
}

#[test]
fn map_graph_batch_capability_probe_echoes_engine_incarnation_when_present() {
    let state = AppState::default();
    let expected_incarnation = state
        .graph
        .lock()
        .unwrap()
        .engine_incarnation()
        .expect("default graph registry witnesses initial incarnation");
    let correlation = json!({ "appRevision": 0, "projectRevision": "probe-incarnation" });
    let probe = json!({ "schemaVersion": 1, "correlation": correlation, "commands": [] });

    let with_incarnation = block_on_test(map_graph_batch(
        json!([]),
        probe.clone(),
        48_000.0,
        None,
        &state,
    ))
    .expect("probe resolves");
    assert_eq!(with_incarnation["acceptance"], "accepted");
    assert_eq!(with_incarnation["engineIncarnation"], expected_incarnation);

    state.graph.lock().unwrap().engine_epoch = u64::MAX;
    let without_incarnation =
        block_on_test(map_graph_batch(json!([]), probe, 48_000.0, None, &state))
            .expect("probe resolves");
    assert_eq!(without_incarnation["acceptance"], "accepted");
    assert!(without_incarnation.get("engineIncarnation").is_none());
}
