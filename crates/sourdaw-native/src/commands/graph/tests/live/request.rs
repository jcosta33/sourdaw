use crate::commands::graph::live::*;
use crate::commands::graph::mapping::*;
use crate::block_on_test;
use crate::commands::crumbs::{self, CrumbsState};
use crate::state::AppState;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use crate::commands::graph::tests::support::{drain_counting_fences, track_strip};


/// The honesty slice (#3635): an `EngineHandle` can outlive its output
/// stream. A stalled render callback leaves `state.engine` still holding
/// `Some`, so a batch reaching this engine must be refused before the
/// dormant-crumbs attach runs and before anything is mapped or pushed —
/// otherwise the attach would take the dormant instance's fence onto a
/// ring nobody is left to drain, and hand it a slot the stream will never
/// render through.
/// Mutation: move the `engine.is_rendering()` guard back below
/// `crumbs::attach_dormant_crumbs` in `apply_graph_commands` — this goes
/// red because the attach's fence would land and the instance's slot
/// would read `Attached` instead of `Dormant`.
#[test]
fn a_batch_for_a_stalled_engine_is_refused_before_anything_is_pushed() {
    let state = AppState::default();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    engine.mark_render_stalled(Some(
        daw_engine::engine_events::StreamErrorKind::DeviceChanged,
    ));
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let crumbs = CrumbsState::default();
    crumbs
        .instances
        .lock()
        .expect("crumbs state lock should be available")
        .insert(
            "instance-1".to_string(),
            crumbs::CrumbsInstanceData {
                samples: HashMap::new(),
                metering: Arc::new(daw_dsp::crumbs::engine::CrumbsMetering::default()),
                engine_slot: crumbs::CrumbsEngineSlot::Dormant(
                    crumbs::DormantCrumbsWrites::default(),
                ),
                next_sample_id: 1,
                pending_mirror: Vec::new(),
            },
        );

    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
        &state,
        &crumbs,
    ))
    .expect("a refusal resolves to a result");

    assert_eq!(result["acceptance"], "rejected");
    let reason = result["reason"]
        .as_str()
        .expect("a rejection names a reason");
    assert!(
        reason.starts_with("engine-not-rendering:"),
        "unexpected reason: {reason}"
    );
    assert!(
        reason.contains("DeviceChanged"),
        "the refusal should name the fault the stream last reported: {reason}"
    );
    assert_eq!(
        drain_counting_fences(&mut command_rx),
        0,
        "a stalled engine's ring must never receive this batch's fence"
    );

    let instances = crumbs
        .instances
        .lock()
        .expect("crumbs state lock should be available");
    let instance = instances
        .get("instance-1")
        .expect("the dormant instance should still own its map entry");
    assert!(
        matches!(instance.engine_slot, crumbs::CrumbsEngineSlot::Dormant(_)),
        "a refused batch must not attach the dormant instance to a stalled engine"
    );
}


/// Debt 3, refusal ordering: a batch that lost its revision race rejects
/// with the contract's semantics — refused before the graph changed —
/// and before the lazy bootstrap, so a lost batch never starts an
/// engine. A correlation this side cannot read refuses the same way.
#[test]
fn a_stale_or_unreadable_correlation_rejects_before_the_engine_bootstraps() {
    let state = AppState::default();
    let stale = json!({ "schemaVersion": 1,
        "correlation": { "appRevision": 5, "projectRevision": "p1" },
        "commands": [] });

    let result = block_on_test(apply_graph_commands(stale, &state, &CrumbsState::default()))
        .expect("a stale correlation resolves to a result, not a throw");
    assert_eq!(result["acceptance"], "rejected");
    assert_eq!(result["application"], "not-applied");
    let reason = result["reason"]
        .as_str()
        .expect("the reason names the race");
    assert!(reason.contains("correlation-stale"), "got: {reason}");
    assert!(reason.contains("revision 5"), "got: {reason}");

    let malformed = json!({ "schemaVersion": 1,
        "correlation": { "appRevision": "not-a-revision" },
        "commands": [] });
    let result = block_on_test(apply_graph_commands(
        malformed,
        &state,
        &CrumbsState::default(),
    ))
    .expect("an unreadable correlation resolves to a result");
    assert_eq!(result["acceptance"], "rejected");
    assert!(result["reason"]
        .as_str()
        .expect("the reason names the parse")
        .contains("correlation-malformed"));

    // Both refusals preceded the lazy bootstrap: no engine was started
    // for a batch that could not apply.
    assert!(state.engine.lock().expect("engine lock").is_none());
}


/// The correlation contract's other two legs: a claim matching the live
/// revision passes, and an absent correlation means "not correlated" —
/// no validation, exactly what the uncorrelated offline bounce sends.
#[test]
fn a_current_correlation_passes_and_an_absent_one_skips_validation() {
    assert!(validate_correlation(None, 7).is_ok());
    let current = json!({ "appRevision": 7, "projectRevision": "p1" });
    assert!(validate_correlation(Some(&current), 7).is_ok());
    let stale = json!({ "appRevision": 7, "projectRevision": "p1" });
    let reason = validate_correlation(Some(&stale), 8).expect_err("a passed-by claim refuses");
    assert!(
        reason.to_string().contains("correlation-stale"),
        "got: {reason}"
    );
}
