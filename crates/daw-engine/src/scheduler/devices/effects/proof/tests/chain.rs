//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::effects::proof::ProofBody;
use crate::scheduler::devices::parameters::apply_builtin_param;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::DeviceParam;
// @generated-imports-end

use super::*;

#[test]
fn proof_body_registry_refuses_bad_targets_without_mutating_order_or_audio() {
    let patch = proof_patch(&[("input_gain", 3.0), ("lim_ceiling", -3.0)]);
    let mut actual = ProofBody::new(PROOF_RATE);
    actual.load_patch(&patch);
    assert!(!actual.set_param("chain_order_0", 4.5));
    assert!(!actual.set_param("eq_band0Xfreq", 800.0));
    assert!(!actual.set_param("input_gain", f32::NAN));
    assert!(!actual.set_param("bypass", 1.0));
    assert!(!actual.set_param("target_lufs", -14.0));
    assert_eq!(actual.chain.get_module_order(), [0, 1, 2, 3, 4]);
    let mut reference = ProofBody::new(PROOF_RATE);
    reference.load_patch(&patch);
    let material = proof_burst_material(4096);
    let rendered = proof_render(&mut actual, &material);
    assert!(rendered.iter().any(|value| *value != 0.0));
    assert_eq!(rendered, proof_render(&mut reference, &material));
    assert!(actual.set_param("input_gain", -6.0));
}

#[test]
fn proof_order_staging_is_admitted_before_a_permutation_is_installed() {
    let mut instance = PluginCore::proof_with_patch(PROOF_RATE, &[]);
    assert!(apply_builtin_param(
        &mut instance,
        DeviceParam::BuiltinNamed(proof_name("chain_order_0")),
        4.0
    ));
    let PluginCore::Proof(body) = &instance else {
        unreachable!()
    };
    assert_eq!(body.chain.get_module_order(), [0, 1, 2, 3, 4]);
    assert!(apply_builtin_param(
        &mut instance,
        DeviceParam::BuiltinNamed(proof_name("chain_order_4")),
        0.0
    ));
    let PluginCore::Proof(body) = &instance else {
        unreachable!()
    };
    assert_eq!(body.chain.get_module_order(), [4, 1, 2, 3, 0]);
    assert!(!apply_builtin_param(
        &mut instance,
        DeviceParam::BuiltinNamed(proof_name("chain_order_0")),
        1.5
    ));
}

/// The persisted module order really moves the limiter across the EQ,
/// which is the whole of what this body adds over a chain the web twin
/// already reorders through a message of its own.
///
/// A differential: two bodies carrying the identical patch, one at the
/// default order and one at `[4, 0, 1, 2, 3]`. At the default the shelf
/// boosts and the limiter then holds the result at its ceiling; reordered,
/// the limiter holds the raw burst first and the shelf lifts what comes out
/// of it clear of the ceiling. So the reordered render peaks *above* the
/// one whose limiter runs last, and by about the shelf's own boost.
///
/// The latency is held equal as a precondition rather than assumed. Both
/// bodies run the same limiter at the same look-ahead, so the peaks are
/// measured over renders delayed by the same number of frames and the
/// comparison is about level rather than about alignment — and a future
/// order key that did move the figure would fail here rather than quietly
/// turn this into a comparison of two differently delayed signals.
///
/// 3 dB is the threshold rather than the ~12 dB the shelf is worth: the
/// claim is that the limiter moved across the EQ at all, and pinning the
/// exact figure would weld this spec to the shelf's design and the burst's
/// spectrum rather than to the reorder.
#[test]
fn a_proof_chain_order_write_moves_the_limiter_across_the_eq() {
    const FRAMES: usize = 4096;
    const MINIMUM_LIFT_DB: f32 = 3.0;

    let reordered_patch: Vec<(&str, f32)> = PROOF_SHELF_INTO_CEILING
        .iter()
        .chain(PROOF_LIMITER_FIRST.iter())
        .copied()
        .collect();

    let material = proof_burst_material(FRAMES);
    let mut default_order = proof_body(PROOF_SHELF_INTO_CEILING);
    let mut limiter_first = proof_body(&reordered_patch);

    assert_eq!(
        default_order.latency_samples(),
        limiter_first.latency_samples(),
        "the two orders report different delay, so the peaks below would be measured over \
         renders aligned differently instead of over the same signal"
    );

    let held = proof_render(&mut default_order, &material);
    let lifted = proof_render(&mut limiter_first, &material);
    let held_peak = proof_peak(&held);
    let lifted_peak = proof_peak(&lifted);

    assert!(
        held_peak > 0.0 && held_peak.is_finite(),
        "the default-order render peaks at {held_peak}, so a ratio against it proves nothing"
    );
    assert!(
        lifted_peak > 0.0 && lifted_peak.is_finite(),
        "the reordered render peaks at {lifted_peak}, so a ratio against it proves nothing"
    );

    let lift_db = 20.0 * (lifted_peak / held_peak).log10();
    assert!(
        lift_db >= MINIMUM_LIFT_DB,
        "the reordered render peaks {lift_db} dB above the default one, so the persisted \
         order never moved the limiter across the EQ (held {held_peak}, lifted {lifted_peak})"
    );
}

/// A Proof's group delay follows its look-ahead, so a write to it is a
/// latency declaration as much as a sound change — and the write lands on
/// the callback, where nothing else is going to tell the graph. Left
/// unread, every route the graph held back to meet this strip stays aimed
/// at the figure the record opened with for the rest of the session.
///
/// The insert sits on a silent strip so the mix reads as the bare strip's
/// hold and nothing else, which is what makes it exact numbers: the claim
/// is about the figure every route meeting this strip is held back by, not
/// about the chain's own output. 1 ms against 10 ms because they are the
/// ends of the control's own declared range
/// (`crates/daw-dsp/src/proof/limiter.rs`), and 512-frame blocks because
/// the wider of the two figures is 480 frames and a block shorter than the
/// hold would read as silence either way.
#[test]
fn a_proof_lookahead_write_that_moves_its_latency_realigns_the_mix_within_one_block() {
    const BLOCK: usize = 512;
    let first = proof_lookahead_frames(1.0);
    let second = proof_lookahead_frames(10.0);

    let mut harness = Harness::new(32);
    harness.playing();
    silent_track_declaring_proof(&mut harness, 1, 7, &[("lim_lookahead", 1.0)], first);
    track_with_ramp_clip(&mut harness, 2, 102, 2_048);

    harness.render(BLOCK);

    harness.send(GraphCommand::SetParam(
        7,
        proof_write("lim_lookahead"),
        10.0,
    ));

    let (left, _) = harness.render(BLOCK);
    assert_eq!(
        left,
        delayed_ramp(BLOCK, BLOCK, second),
        "the bare strip arrives at the mastering chain's new figure from the first block \
         after the write"
    );
}

/// A bypassed Proof declares nothing, and the routes held back to meet it
/// are released with it.
///
/// The law [`ActiveEffect::refresh_declared_latency`] states for every body
/// the engine reads a figure off: both carriers read a bypassed device as
/// delaying nothing, so a native declaration standing through bypass would
/// hold this strip's whole mix back by a look-ahead no signal in it is
/// waiting for, and flam every web strip beside it by exactly that. The
/// bare strip's arrival is what says the pass was re-aimed, and the
/// un-bypass is what says the figure came back.
///
/// The slot holds no dry line on either footing. A line is read on the
/// bypassed pass alone, and this body declares 0 there, so a line would be
/// fed on every block the body ran and read on none of them.
#[test]
fn a_bypassed_proof_declares_no_latency() {
    const BLOCK: usize = 512;
    let declared = proof_lookahead_frames(5.0);

    let mut harness = Harness::new(32);
    harness.playing();
    silent_track_declaring_proof(&mut harness, 1, 7, &[("lim_lookahead", 5.0)], declared);
    track_with_ramp_clip(&mut harness, 2, 102, 2_048);

    let (left, _) = harness.render(BLOCK);
    assert_eq!(
        left,
        delayed_ramp(0, BLOCK, declared),
        "the bare strip was not held back to meet the declared figure"
    );
    assert!(
        harness.scheduler.effects[0].dry_delay.is_none(),
        "the registration left a dry line on a slot no pass of this body reads one from"
    );

    harness.send(GraphCommand::SetBypass(7, true));

    let (left, _) = harness.render(BLOCK);
    assert_eq!(
        left,
        delayed_ramp(BLOCK, BLOCK, 0),
        "the bare strip is still held back by a figure the bypassed insert no longer delays"
    );
    let effect = &harness.scheduler.effects[0];
    assert_eq!(
        effect.latency_frames, 0,
        "the bypassed body goes on declaring its look-ahead to the graph"
    );
    assert!(
        effect.dry_delay.is_none(),
        "the bypass left a dry line on the very pass this body hands the block on untouched"
    );

    harness.send(GraphCommand::SetBypass(7, false));

    let (left, _) = harness.render(BLOCK);
    assert_eq!(
        left,
        delayed_ramp(2 * BLOCK, BLOCK, declared),
        "the hold did not come back with the un-bypassed body's figure"
    );
    assert_eq!(
        harness.scheduler.effects[0].latency_frames, declared,
        "the un-bypassed body did not declare the figure it reports again"
    );
}
