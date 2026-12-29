use crate::commands::graph::registry::*;
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use serde_json::json;
use crate::commands::graph::tests::support::{admit_and_send, pan_step, sample_pool, track_strip};


/// A loop region two render blocks long, so a pass is exactly two blocks
/// and its seam falls on a block boundary.
const LOOP_END_FRAME: u64 = 1_024;


/// Install the region as a loose command, the way `engine_transport_set_maps`
/// does: the loop is not part of a graph batch, so it must not advance the
/// fence horizon the ledger numbers against.
fn install_loop(renderer: &mut OfflineRenderer) {
    renderer
        .push(GraphCommand::SetLoopRegion(
            daw_engine::transport_map::LoopRegion {
                enabled: true,
                start_frame: 0,
                end_frame: LOOP_END_FRAME,
            },
        ))
        .expect("the loose loop command fits");
}


/// The release proof's loop half. A stamp inside the loop region is
/// consumed on every pass, but the echoed playhead is pinned below the
/// region's end forever, so the playhead proof alone charges that stamp for
/// the life of the session — the starvation that makes a looping session's
/// parameter edits refuse. The seam proves what the playhead cannot, and
/// only a *whole* pass does: one seam after the stamp is known queued ends
/// the pass it arrived in, which says nothing about a stamp the playhead
/// was already past.
///
/// Both of the proof's bounds are strict, and the region's own end is where
/// that matters: the closing pass walks *to* `last_wrap_frame` without
/// rendering it, so a stamp sitting exactly there is one the engine has
/// never popped and never will while the region holds. It stays charged
/// forever, and that is the correct answer — the ledger over-refuses rather
/// than freeing a slot the engine still owes.
#[test]
fn a_stamp_a_whole_loop_pass_walked_past_releases_on_the_seam() {
    const STAMP: u64 = 768;
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 64);
    install_loop(&mut renderer);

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
    renderer.render(512);

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            pan_step("t1", 0.1, STAMP as f64 / 48_000.0),
            pan_step("t1", 0.2, LOOP_END_FRAME as f64 / 48_000.0),
        ]),
        &samples,
    )
    .expect("the writes admit");

    // The block that drains it is the one that closes the seam, so the
    // engine walks past the stamp and reports a playhead below it.
    renderer.render(512);
    let closed = renderer.graph_progress();
    assert_eq!(closed.loop_wraps, 1);
    assert!(
        closed.playhead_frame < STAMP,
        "the pinned playhead is what makes this stamp unprovable without the seam"
    );

    let charged = |registry: &GraphRegistry| -> usize {
        registry.automation_pending().values().map(Vec::len).sum()
    };

    registry.release_landed(closed);
    assert_eq!(
        charged(&registry),
        2,
        "the first echo proving the batch drained only anchors the seam count"
    );

    renderer.render(LOOP_END_FRAME as usize);
    assert_eq!(renderer.graph_progress().loop_wraps, 2);
    registry.release_landed(renderer.graph_progress());
    assert_eq!(
        charged(&registry),
        2,
        "one seam after the anchor only ends the pass the stamp arrived in"
    );

    renderer.render(LOOP_END_FRAME as usize);
    let walked = renderer.graph_progress();
    assert_eq!(walked.loop_wraps, 3);
    assert_eq!(
        walked.last_wrap_frame, LOOP_END_FRAME,
        "the pass walked to the region's end, so a stamp there is the boundary case"
    );
    registry.release_landed(walked);
    let left: Vec<u64> = registry
        .automation_pending()
        .values()
        .flatten()
        .map(|stamp| stamp.at_frame)
        .collect();
    assert_eq!(
        left,
        vec![LOOP_END_FRAME],
        "a whole pass ran with both stamps queued, but it only popped the one below its walk"
    );
}
