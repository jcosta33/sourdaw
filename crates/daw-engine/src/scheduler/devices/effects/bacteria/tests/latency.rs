//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::DeviceParamTarget;
// @generated-imports-end

use super::*;

/// A Bacteria's group delay follows its parameters, so a write to one is a
/// latency declaration as much as a sound change — and the write lands on
/// the callback, where nothing else is going to tell the graph. Left
/// unread, every route the graph held back to meet this strip stays aimed
/// at the figure the record opened with for the rest of the session.
///
/// The insert sits on a silent strip so the mix reads as the bare strip's
/// hold and nothing else, which is what makes it exact numbers: the claim
/// is about the figure every route meeting this strip is held back by, not
/// about the multi-effect's own output. 2x oversampling against 8x because
/// their delivered delays are pinned in daw-dsp and both fit inside one
/// 16-frame block, where the spectral stage's window would not.
#[test]
fn a_bacteria_write_that_moves_its_latency_realigns_the_mix_within_one_block() {
    const FIRST: usize = 7;
    const SECOND: usize = 11;

    let mut harness = Harness::new(32);
    harness.playing();
    silent_track_declaring_bacteria(&mut harness, 1, 7, &[("band0_oversampling", 2.0)], FIRST);
    track_with_ramp_clip(&mut harness, 2, 102, 128);

    harness.render(16);

    harness.send(GraphCommand::SetParam(
        7,
        bacteria_write("band0_oversampling"),
        8.0,
    ));

    let (left, _) = harness.render(16);
    assert_eq!(
        left,
        delayed_ramp(16, 16, SECOND),
        "the bare strip arrives at the multi-effect's new figure from the first block after the write"
    );
}

/// The same declaration through the automation queue, which is the route a
/// written envelope takes.
///
/// A stamp lands inside `process_block`, past that block's own
/// `update_graph`, so the pass it dirties is the next block's: the graph
/// stays aimed at the previous figure for one block and re-aims on the
/// one after. The spec renders the block the stamp lands on, then takes
/// the callback's `update_graph`, and reads the block after it — the same
/// one-block bound a hosted plugin's republished figure takes.
#[test]
fn a_bacteria_automation_stamp_that_moves_its_latency_dirties_the_pass() {
    const FIRST: usize = 7;
    const SECOND: usize = 11;

    let mut harness = Harness::new(32);
    harness.playing();
    silent_track_declaring_bacteria(&mut harness, 1, 7, &[("band0_oversampling", 2.0)], FIRST);
    track_with_ramp_clip(&mut harness, 2, 102, 128);

    harness.render(16);
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id: 7,
        param: DeviceParamTarget::Builtin(bacteria_write("band0_oversampling")),
        value: 8.0,
        at_frame: 20,
    });

    harness.render(16);
    harness.scheduler.update_graph();

    let (left, _) = harness.render(16);
    assert_eq!(
        left,
        delayed_ramp(32, 16, SECOND),
        "the stamped write left the mix flammed by the difference between the two figures"
    );
}

/// A bypassed Bacteria declares nothing, and the routes held back to meet
/// it are released with it.
///
/// Both carriers read a bypassed device as delaying nothing — the
/// renderer's own reading drops one on every carrier and the web body's
/// bypass hands the block on untouched — so a native declaration that
/// stood through bypass would hold this strip's whole mix back by a window
/// no signal in it is waiting for, and flam every web strip beside it by
/// exactly that. The bare strip's arrival is what says the pass was
/// re-aimed, and the un-bypass is what says the figure came back.
///
/// The slot holds no dry line on either footing. A line is read on the
/// bypassed pass alone, and this body declares 0 there, so a line would be
/// fed on every block the body ran and read on none of them — dead
/// audio-thread work, and a hold the strip's signal is not waiting for if
/// the figure ever reached it.
#[test]
fn a_bypassed_bacteria_declares_no_latency_and_releases_the_mix() {
    const DECLARED: usize = 7;

    let mut harness = Harness::new(32);
    harness.playing();
    silent_track_declaring_bacteria(
        &mut harness,
        1,
        7,
        &[("band0_oversampling", 2.0)],
        DECLARED,
    );
    track_with_ramp_clip(&mut harness, 2, 102, 128);

    let (left, _) = harness.render(16);
    assert_eq!(
        left,
        delayed_ramp(0, 16, DECLARED),
        "the bare strip was not held back to meet the declared figure"
    );
    assert!(
        harness.scheduler.effects[0].dry_delay.is_none(),
        "the registration left a dry line on a slot no pass of this body reads one from"
    );

    harness.send(GraphCommand::SetBypass(7, true));

    let (left, _) = harness.render(16);
    assert_eq!(
        left,
        delayed_ramp(16, 16, 0),
        "the bare strip is still held back by a figure the bypassed insert no longer delays"
    );
    let effect = &harness.scheduler.effects[0];
    assert_eq!(
        effect.latency_frames, 0,
        "the bypassed body goes on declaring its window to the graph"
    );
    assert!(
        effect.dry_delay.is_none(),
        "the bypass left a dry line on the very pass this body hands the block on untouched"
    );

    harness.send(GraphCommand::SetBypass(7, false));

    let (left, _) = harness.render(16);
    assert_eq!(
        left,
        delayed_ramp(32, 16, DECLARED),
        "the hold did not come back with the un-bypassed body's figure"
    );
    assert_eq!(
        harness.scheduler.effects[0].latency_frames, DECLARED,
        "the un-bypassed body did not declare the figure it reports again"
    );
}
