use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::live::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::ledger::device_step;
use crate::commands::graph::tests::support::{
    admit_and_send, batch, drain_counting_fences, knead_insert, map_unbound_batch, pan_step,
    sample_pool, track_strip,
};
use crate::state::AppState;
use daw_engine::offline::OfflineRenderer;
use daw_engine::timeline::{AUTOMATION_QUEUE_CAPACITY, DEVICE_PARAM_QUEUE_CAPACITY};
use serde_json::json;
use serde_json::Value;

/// Debt 1+2's discriminating case: more sequential single-write batches
/// than either fixed queue holds, against one device parameter and one
/// automation parameter, with the engine draining between batches. Every
/// batch admits, because the progress echo releases what landed — under
/// the old monotonic ledger the first device write past the window refused
/// for the life of the session.
#[test]
fn landed_writes_release_the_ledger_for_later_batches() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 64);

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            track_strip("t1"),
            knead_insert("t1", "d1"),
            { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
        ]),
        &samples,
    )
    .expect("the setup batch maps");
    renderer.render(512);

    for round in 0..=(DEVICE_PARAM_QUEUE_CAPACITY + AUTOMATION_QUEUE_CAPACITY) {
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                device_step("t1", "d1", round as f64, 0.0),
                pan_step("t1", 0.1, 0.0),
            ]),
            &samples,
        )
        .unwrap_or_else(|reason| {
            panic!("write round {round} must admit once earlier writes landed: {reason}")
        });
        renderer.render(512);
    }

    // Everything sent has landed and the last echo covers it: the ledger
    // drains to empty, not merely below capacity.
    registry.release_landed(renderer.graph_progress());
    assert!(registry.device_param_pending().is_empty());
    assert!(registry.automation_pending().is_empty());
}

/// The release law's other half: the ledger subtracts nothing the echo
/// has not proven. A stale echo (taken before the writes rendered)
/// releases nothing and the next write refuses; the fresh echo then
/// frees the window. A landed batch whose stamp is still ahead of the
/// playhead stays charged too — both halves of the proof are required.
#[test]
fn the_ledger_never_releases_ahead_of_the_echo() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    // The largest batch this test sends is a full device-parameter window
    // behind its batch fence, and `OfflineRenderer::render` drains the ring
    // before that batch is pushed — so the strip setup ahead of it has
    // already left. A literal would silently cap the batch the moment the
    // window grows, and the test would then fail on the ring rather than on
    // the ledger it is about.
    let mut renderer = OfflineRenderer::new(48_000.0, DEVICE_PARAM_QUEUE_CAPACITY + 1);

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            track_strip("t1"),
            knead_insert("t1", "d1"),
            { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
        ]),
        &samples,
    )
    .expect("the setup batch maps");
    renderer.render(512);
    // The echo the fill batch will lag behind: batch 1 applied, one
    // block rendered.
    let stale = renderer.graph_progress();

    let fill: Vec<Value> = (0..DEVICE_PARAM_QUEUE_CAPACITY)
        .map(|index| device_step("t1", "d1", index as f64, 0.0))
        .collect();
    admit_and_send(&mut registry, &mut renderer, Value::Array(fill), &samples)
        .expect("filling the window exactly maps");

    // The fill batch is sent but its echo has not arrived: releasing
    // against the stale snapshot must free nothing — its stamps sit at
    // frame 0, behind the stale playhead, so only the batch horizon
    // stands between this ledger and an under-refusal.
    registry.release_landed(stale);
    let mut working = registry.clone();
    let refusal = map_unbound_batch(
        &batch(json!([device_step("t1", "d1", 9.0, 0.0)])),
        &mut working,
        &samples,
        48_000.0,
    )
    .expect_err("a write past the unproven window must refuse");
    assert!(refusal.contains("device-param-queue-capacity"));

    // The engine drains the fill; the fresh echo proves it landed.
    renderer.render(512);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([device_step("t1", "d1", 9.0, 0.0)]),
        &samples,
    )
    .expect("the write admits once the echo proves the window landed");
    renderer.render(512);

    // A write stamped ahead of the playhead is applied but not landed:
    // its batch is behind the echoed horizon, its stamp is not, so it
    // stays charged.
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([device_step("t1", "d1", 10.0, 100.0)]),
        &samples,
    )
    .expect("a future-stamped write admits into a freed window");
    renderer.render(512);
    registry.release_landed(renderer.graph_progress());
    let pending: usize = registry.device_param_pending().values().map(Vec::len).sum();
    assert_eq!(
        pending, 1,
        "the unreached future stamp must stay charged after every landed one released"
    );
}

/// The release proof's boundary, pinned on the frame it turns on. Both
/// other ledger tests stamp far from the playhead, so the `<` in
/// [`GraphRegistry::release_landed`] could be `<=` and go unnoticed — and
/// `<=` under-releases by exactly one block: a write stamped at the echoed
/// playhead is due in the block that has not run yet, so it still occupies
/// its engine slot, and freeing its ledger slot would let a later batch
/// overflow the queue the engine drops render-side with only a counter.
#[test]
fn a_stamp_at_the_echoed_playhead_stays_charged_until_the_next_block() {
    const BLOCK: u64 = 512;
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 64);

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            track_strip("t1"),
            knead_insert("t1", "d1"),
            { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
        ]),
        &samples,
    )
    .expect("the setup batch maps");
    renderer.render(BLOCK as usize);

    // Stamped at the frame the *next* render will leave the playhead on,
    // so the echo that proves this batch applied echoes a playhead equal
    // to the stamp — the one frame the two predicates disagree about.
    let boundary = BLOCK * 2;
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([device_step("t1", "d1", 1.0, boundary as f64 / 48_000.0)]),
        &samples,
    )
    .expect("the boundary write admits");
    renderer.render(BLOCK as usize);

    let progress = renderer.graph_progress();
    assert_eq!(
        progress.playhead_frame, boundary,
        "the echo must land exactly on the stamp for this test to discriminate"
    );
    registry.release_landed(progress);
    let charged: usize = registry.device_param_pending().values().map(Vec::len).sum();
    assert_eq!(
        charged, 1,
        "a stamp at the echoed playhead is due in the block that has not run: it stays charged"
    );

    // One more block carries the playhead past the stamp — the engine pops
    // it, and only now may the ledger.
    renderer.render(BLOCK as usize);
    registry.release_landed(renderer.graph_progress());
    assert!(
        registry.device_param_pending().is_empty(),
        "the stamp releases once the echoed playhead is strictly past it"
    );
}

/// The number a batch reports is the number its own writes were charged
/// against, and it counts *every* fence this process publishes — including
/// the transport maps install, which sends its own batch from
/// `commands::engine_transport` rather than through `map_batch`. A caller
/// compares it against the engine's `batches_applied`, which numbers
/// fences without caring who sent them, so a fence this counter skipped
/// would leave every later batch numbered below the count it is held
/// against.
#[test]
fn a_batchs_reported_number_is_the_one_its_writes_were_charged_against() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 64);

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            track_strip("t1"),
            { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
        ]),
        &samples,
    )
    .expect("the setup batch maps");
    assert_eq!(registry.batches_sent(), 1);

    // The maps install's fence, published outside `map_batch`.
    let maps_batch = registry.record_fenced_batch();
    assert_eq!(maps_batch, 2);

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([pan_step("t1", 0.1, 1.0)]),
        &samples,
    )
    .expect("the write admits");

    assert_eq!(
        registry.batches_sent(),
        3,
        "the write's batch is numbered after the maps fence, not over it"
    );
    let charged: Vec<u64> = registry
        .automation_pending()
        .values()
        .flatten()
        .map(|stamp| stamp.admitted_batch)
        .collect();
    assert_eq!(
        charged,
        vec![registry.batches_sent()],
        "the reported number and the ledger's stamps are one number"
    );
}

/// The number an applied batch reports is the fence it actually published
/// on the engine's ring, taken from the ledger that stamped its writes.
/// The three have to be one number: the caller holds the report against the
/// engine's `batches_applied`, which counts drained fences, and releases
/// the ledger's stamps by the same count. A report drawn from anywhere else
/// — the revision, the previous count — would let a poll taken before this
/// batch drained pass for one taken after it, which is exactly the reading
/// the live automation writer refuses to act on.
#[test]
fn an_applied_batch_reports_the_fence_it_published() {
    let state = AppState::default();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    // Filling the slot first is what makes this a capture engine: the
    // lazy bootstrap in `apply_graph_commands` starts one only into an
    // empty slot, so it reuses this handle rather than opening a device.
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let first = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1"), pan_step("t1", 0.1, 1.0)] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");
    assert_eq!(first["application"], "applied");
    let reported = first["admittedBatch"]
        .as_u64()
        .expect("an applied batch names the fence it published");
    assert_eq!(
        drain_counting_fences(&mut command_rx),
        1,
        "one fence reached the engine, and the report is about that fence"
    );

    {
        let registry = state.graph.lock().expect("the registry is readable");
        assert_eq!(
            reported,
            registry.batches_sent(),
            "the reported number is the ledger's own count of fences sent"
        );
        let charged: Vec<u64> = registry
            .automation_pending()
            .values()
            .flatten()
            .map(|stamp| stamp.admitted_batch)
            .collect();
        assert!(
            !charged.is_empty(),
            "the batch carried writes, so the ledger holds stamps for them"
        );
        assert_eq!(
            charged,
            vec![reported; charged.len()],
            "every write is released against the number the caller was told"
        );
    }

    let second = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [pan_step("t1", 0.2, 2.0)] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the second batch resolves to a result");
    assert_eq!(second["application"], "applied");
    assert_eq!(
        second["admittedBatch"].as_u64(),
        Some(reported + 1),
        "each applied batch reports the next fence, never the one before it"
    );
    assert_eq!(drain_counting_fences(&mut command_rx), 1);
}
