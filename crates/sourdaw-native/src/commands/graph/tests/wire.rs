use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::live::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{batch, map_unbound_batch, sample_pool};
use crate::commands::graph::wire::*;
use crate::state::AppState;
use daw_engine::timeline::{
    AUTOMATION_QUEUE_CAPACITY, DEVICE_PARAM_QUEUE_CAPACITY, MAX_TIMELINE_BUSES,
    MAX_TIMELINE_TRACKS, MAX_TRACK_CLIPS, MAX_TRACK_DEVICES, MAX_TRACK_SENDS,
};
use serde_json::json;
use serde_json::Value;

/// A payload that does not deserialize resolves to the contract's
/// `rejected` result — one failure vocabulary, not a thrown transport
/// error beside it. `index: -1` is the likeliest live trigger: the
/// contract's `number` admits what `u32` refuses.
#[test]
fn a_batch_that_fails_to_parse_resolves_rejected_rather_than_throwing() {
    let state = AppState::default();
    let malformed = json!({ "schemaVersion": 1, "commands": [
        { "kind": "insert-device", "trackId": "t1", "index": -1,
          "device": { "id": "d1", "type": "knead", "bypassed": false,
                      "parameterValues": {} } }
    ]});

    let result = block_on_test(apply_graph_commands(
        malformed,
        &state,
        &CrumbsState::default(),
    ))
    .expect("a parse failure must resolve to a result, not throw");

    assert_eq!(result["acceptance"], "rejected");
    assert_eq!(result["application"], "not-applied");
    assert!(result["reason"]
        .as_str()
        .expect("the reason is the serde message")
        .contains("Invalid graph command batch"));
    // Refused before the lazy bootstrap: a batch that cannot be read must
    // not start an engine.
    assert!(state.engine.lock().expect("engine lock").is_none());
}

/// The wire result is a hand-maintained mirror of `AudioGraphApplyResult`;
/// pin its spellings the way `engine_diagnostics` pins its own payload.
#[test]
fn the_result_payload_serializes_with_the_contract_spellings() {
    let rejected = serde_json::to_string(&GraphApplyResultPayload::rejected(
        "engine-not-running: no device".to_string(),
    ))
    .expect("rejected serializes");
    assert_eq!(
        rejected,
        r#"{"acceptance":"rejected","application":"not-applied","reason":"engine-not-running: no device"}"#
    );

    // `attachedCrumbs` follows the attach pass rather than the outcome,
    // so a refusal past the pass carries it and a refusal before the pass
    // (the one above) does not. Empty says the pass ran and took nothing.
    let refused_past_the_attach = serde_json::to_string(
        &GraphApplyResultPayload::rejected("previously applied commands no longer map".to_string())
            .reporting_attached_crumbs(vec!["d-crumbs".to_string()]),
    )
    .expect("a refusal past the attach serializes");
    assert_eq!(
        refused_past_the_attach,
        concat!(
            r#"{"acceptance":"rejected","application":"not-applied","#,
            r#""reason":"previously applied commands no longer map","#,
            r#""attachedCrumbs":[{"instanceId":"d-crumbs"}]}"#
        )
    );

    let took_nothing = serde_json::to_string(
        &GraphApplyResultPayload::rejected("engine-not-running: no device".to_string())
            .reporting_attached_crumbs(Vec::new()),
    )
    .expect("an empty report serializes");
    assert_eq!(
        took_nothing,
        concat!(
            r#"{"acceptance":"rejected","application":"not-applied","#,
            r#""reason":"engine-not-running: no device","attachedCrumbs":[]}"#
        )
    );

    let applied = serde_json::to_string(
        &GraphApplyResultPayload::applied(
            None,
            3,
            5,
            vec![StripReportPayload {
                kind: "track",
                id: "t1".to_string(),
                device_ids: vec!["d1".to_string()],
                grand_boule_preview_targets: Vec::new(),
            }],
            vec![AttachedPluginPayload {
                instance_id: "i1".to_string(),
            }],
        )
        .reporting_attached_crumbs(vec!["d-crumbs".to_string()]),
    )
    .expect("applied serializes");
    assert_eq!(
        applied,
        concat!(
            r#"{"acceptance":"accepted","application":"applied","runtimeRevision":3,"#,
            r#""admittedBatch":5,"reports":[{"kind":"track","id":"t1","deviceIds":["d1"]}],"#,
            r#""attachedPlugins":[{"instanceId":"i1"}],"#,
            r#""attachedCrumbs":[{"instanceId":"d-crumbs"}]}"#
        )
    );

    // A mapped result is `applied` with no `runtimeRevision` at all —
    // the TS backend must never read a revision out of a mapping.
    let mapped = serde_json::to_string(&GraphApplyResultPayload::mapped(
        Some(json!({ "appRevision": 1, "projectRevision": "p1" })),
        vec![StripReportPayload {
            kind: "track",
            id: "t1".to_string(),
            device_ids: vec!["d1".to_string()],
            grand_boule_preview_targets: Vec::new(),
        }],
    ))
    .expect("mapped serializes");
    assert_eq!(
        mapped,
        concat!(
            r#"{"acceptance":"accepted","application":"applied","#,
            r#""correlation":{"appRevision":1,"projectRevision":"p1"},"#,
            r#""reports":[{"kind":"track","id":"t1","deviceIds":["d1"]}]}"#
        )
    );

    let needs_reconcile = serde_json::to_string(&GraphApplyResultPayload::needs_reconcile(
        "the engine refused command 2 of 3".to_string(),
        Some(json!({ "documentRevision": 9 })),
        7,
        vec![StripReportPayload {
            kind: "track",
            id: "t1".to_string(),
            device_ids: Vec::new(),
            grand_boule_preview_targets: Vec::new(),
        }],
    ))
    .expect("needs-reconcile serializes");
    assert_eq!(
        needs_reconcile,
        concat!(
            r#"{"acceptance":"accepted","application":"needs-reconcile","#,
            r#""reason":"the engine refused command 2 of 3","#,
            r#""compensation":"not-attempted","correlation":{"documentRevision":9},"#,
            r#""runtimeRevision":7,"reports":[{"kind":"track","id":"t1","deviceIds":[]}]}"#
        )
    );

    let stalled_past_the_attach = serde_json::to_string(
        &GraphApplyResultPayload::needs_reconcile(
            "the engine refused command 2 of 3".to_string(),
            None,
            7,
            Vec::new(),
        )
        .reporting_attached_crumbs(vec!["d-crumbs".to_string()]),
    )
    .expect("needs-reconcile past the attach serializes");
    assert_eq!(
        stalled_past_the_attach,
        concat!(
            r#"{"acceptance":"accepted","application":"needs-reconcile","#,
            r#""reason":"the engine refused command 2 of 3","#,
            r#""compensation":"not-attempted","runtimeRevision":7,"reports":[],"#,
            r#""attachedCrumbs":[{"instanceId":"d-crumbs"}]}"#
        )
    );
}

/// The batch sizes rings that live as long as the process, so its length is
/// bounded by what a project can hold rather than by what a caller sends.
#[test]
fn a_batch_past_the_command_ceiling_refuses_whole() {
    let samples = sample_pool();
    let commands: Vec<Value> = (0..=MAX_BATCH_COMMANDS)
        .map(|_| json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 }))
        .collect();

    let refusal = map_unbound_batch(
        &batch(json!(commands)),
        &mut GraphRegistry::default(),
        &samples,
        48_000.0,
    )
    .expect_err("a batch past the ceiling must refuse");
    assert!(
        refusal.contains("past the ceiling"),
        "the refusal names the ceiling, got: {refusal}"
    );
}

/// The ceiling is a ceiling, not a limit one command below it. The refusal
/// above holds identically whether the guard reads `>` or `>=`, so without
/// this the bound could silently tighten and reject the largest batch a
/// full project is entitled to send.
#[test]
fn a_batch_exactly_at_the_command_ceiling_maps() {
    let samples = sample_pool();
    let commands: Vec<Value> = (0..MAX_BATCH_COMMANDS)
        .map(|_| json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 }))
        .collect();

    let mapped = map_unbound_batch(
        &batch(json!(commands)),
        &mut GraphRegistry::default(),
        &samples,
        48_000.0,
    )
    .expect("a batch exactly at the ceiling must map");
    assert!(
        mapped.ops.len() >= MAX_BATCH_COMMANDS,
        "every admitted command owes at least its own op, got {}",
        mapped.ops.len()
    );
}

/// A maximal honest batch also carries mixer and device automation — one
/// queue fill of `write-parameter` / `write-device-parameter` per strip
/// target — so the ceiling is that product, not topology commands alone.
#[test]
fn max_batch_commands_includes_one_automation_fill_per_strip() {
    let topology = 2 + MAX_TRACK_SENDS + MAX_TRACK_DEVICES + MAX_TRACK_CLIPS;
    let automation = (4 + MAX_TRACK_SENDS) * AUTOMATION_QUEUE_CAPACITY
        + MAX_TRACK_DEVICES * DEVICE_PARAM_QUEUE_CAPACITY;
    assert_eq!(
        MAX_BATCH_COMMANDS,
        (MAX_TIMELINE_TRACKS + MAX_TIMELINE_BUSES) * (topology + automation)
    );
}
