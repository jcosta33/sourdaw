//! Shared fixtures for the owning module.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::effects::proof::ProofBody;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// The rate every Proof spec here builds its body at, which is the rate
/// [`Harness::new`] builds its scheduler at. The limiter's look-ahead line
/// is sized in frames from a figure written in milliseconds, and every
/// filter design in the chain is derived from the rate too, so a body built
/// at another rate is a different device declaring a different figure.
pub(in crate::scheduler) const PROOF_RATE: f32 = 48_000.0;

/// `MasteringEq`'s `LowShelf` band type (`crates/daw-dsp/src/proof/eq.rs`).
pub(in crate::scheduler) const PROOF_LOW_SHELF: f32 = 1.0;

/// Frames the limiter's look-ahead line holds at a look-ahead of `ms`
/// milliseconds — `lookahead_samples_for`
/// (`crates/daw-dsp/src/proof/limiter.rs`), which truncates rather than
/// rounds. Written as the arithmetic rather than as literals so a spec's
/// pinned figure cannot drift from the line the limiter really delays
/// through.
pub(in crate::scheduler) fn proof_lookahead_frames(ms: f32) -> usize {
    (ms * 0.001 * PROOF_RATE) as usize
}

/// One of the mastering chain's own parameter names, as the mapper resolves
/// it.
pub(in crate::scheduler) fn proof_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// Engine-spelled Proof names in the carrier
/// [`PluginCore::proof_with_patch`] takes.
pub(in crate::scheduler) fn proof_patch(entries: &[(&str, f32)]) -> Vec<(BuiltinParamName, f32)> {
    entries
        .iter()
        .map(|(name, value)| (proof_name(name), *value))
        .collect()
}

/// The body [`PluginCore::proof_with_patch`] built, unwrapped so a spec can
/// render through it directly.
pub(in crate::scheduler) fn proof_body(patch: &[(&str, f32)]) -> Box<ProofBody> {
    let PluginCore::Proof(body) = PluginCore::proof_with_patch(PROOF_RATE, &proof_patch(patch))
    else {
        unreachable!("proof_with_patch builds the proof variant");
    };
    body
}

/// A decaying two-partial burst inside unity, `frames` long — the same
/// material shape the Bacteria specs above use, kept inside unity because
/// a shelving boost of 12 dB over a signal already at full scale would pin
/// the limiter at its ceiling from the first sample and say nothing about
/// where in the chain the limiter stands.
pub(in crate::scheduler) fn proof_burst_material(frames: usize) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            let t = frame as f32 / PROOF_RATE;
            let decay = (-2.0 * t).exp();
            let fundamental = (2.0 * std::f32::consts::PI * 220.0 * t).sin();
            let partial = 0.5 * (2.0 * std::f32::consts::PI * 1_100.0 * t).sin();
            decay * (fundamental + partial) / 3.0
        })
        .collect()
}

/// `material` rendered through `body` in one call, both channels fed the
/// same signal.
pub(in crate::scheduler) fn proof_render(body: &mut ProofBody, material: &[f32]) -> Vec<f32> {
    let mut left = material.to_vec();
    let mut right = material.to_vec();
    body.process(&mut left, &mut right);
    left
}

/// What the A/B compare returns dry: `material` held back by `body`'s own
/// [`ProofBody::latency_samples`] — a zero prefix of that length, then
/// `material`, truncated back to `material`'s length.
///
/// `2016c9002` moved the compare from returning the undelayed input to
/// returning it at the delay the chain reports, so a forwarded compare no
/// longer equals the raw input either — comparing against this delayed
/// line rather than `material` is what still tells a forwarded compare
/// from a refused one. `PROOF_SHELF_INTO_CEILING` engages the limiter, so
/// a body built from it always reports a nonzero delay; the assertion
/// below is what stops a regression to zero delay quietly turning this
/// helper back into the identity and the equalities that use it
/// degenerate to comparing against the raw input.
pub(in crate::scheduler) fn delayed_dry(body: &ProofBody, material: &[f32]) -> Vec<f32> {
    let delay = body.latency_samples() as usize;
    assert_ne!(
        delay, 0,
        "PROOF_SHELF_INTO_CEILING engages the limiter, so the chain reports a nonzero delay"
    );
    let mut delayed = vec![0.0; delay];
    delayed.extend_from_slice(material);
    delayed.truncate(material.len());
    delayed
}

/// The largest absolute sample in a render.
pub(in crate::scheduler) fn proof_peak(rendered: &[f32]) -> f32 {
    rendered
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
}

/// One of the mastering chain's names in the carrier a `SetParam` travels
/// in.
pub(in crate::scheduler) fn proof_write(name: &str) -> DeviceParam {
    DeviceParam::BuiltinNamed(proof_name(name))
}

/// A Proof placed the way `commands/graph.rs` places one: registered
/// detached, its opening figure declared with no dry line, then spliced at
/// the head of a track's chain.
///
/// The declared figure is checked against the body's own reading, so a
/// spec's pinned literal cannot drift away from what the chain reports for
/// the same patch.
pub(in crate::scheduler) fn declare_proof_on_track(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    patch: &[(&str, f32)],
    latency_frames: usize,
) {
    let core = PluginCore::proof_with_patch(PROOF_RATE, &proof_patch(patch));
    assert_eq!(
        core.declared_latency_frames(),
        Some(latency_frames),
        "the fixture declares the figure the body really reports"
    );
    harness.send(GraphCommand::AddDetachedEffect(effect_id, core, None));
    harness.send(GraphCommand::SetEffectLatency {
        effect_id,
        latency_frames,
        dry_delay: None,
    });
    harness.send(insert_track_device(track_id, effect(effect_id), 0));
}

/// A silent strip carrying a declared Proof, beside which another strip's
/// arrival is readable as exact numbers.
///
/// The strip holds no clip, so the mix is whatever the *other* strips
/// deliver — which is what a compensation claim is about: the graph holds
/// every route meeting this strip back by the figure this device declares.
/// A strip rendering the chain's own output could not be read that way.
/// Every stage of the chain is multiplicative or a filter over the block it
/// is handed and the ditherer is off by default, so a Proof over silence is
/// silence and the insert contributes nothing to the sum.
pub(in crate::scheduler) fn silent_track_declaring_proof(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    patch: &[(&str, f32)],
    latency_frames: usize,
) {
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    declare_proof_on_track(harness, track_id, effect_id, patch, latency_frames);
}

/// The two stages the reorder swaps, engaged, with everything standing
/// between them held out of the path.
///
/// A +12 dB low shelf at 500 Hz sits the whole boost on the burst's 220 Hz
/// fundamental, and a −6 dB ceiling is a brickwall the boosted signal
/// really reaches. The dynamics, imager and exciter are bypassed by name
/// so the only two things that touch the signal are the two whose relative
/// order is under test: with the default dynamics left in, its own
/// 2:1 compression and +5 dB auto-makeup would sit between them and the
/// peak difference below would be partly its doing.
pub(in crate::scheduler) const PROOF_SHELF_INTO_CEILING: &[(&str, f32)] = &[
    ("dyn_bypass", 1.0),
    ("img_bypass", 1.0),
    ("exc_bypass", 1.0),
    ("eq_band0_type", PROOF_LOW_SHELF),
    ("eq_band0_freq", 500.0),
    ("eq_band0_q", 0.7),
    ("eq_band0_gain", 12.0),
    ("eq_band0_enabled", 1.0),
    ("lim_ceiling", -6.0),
];

/// The order that puts the limiter first and the EQ behind it, spelled the
/// way project truth persists it: one key per slot, holding the module id
/// that stands there.
pub(in crate::scheduler) const PROOF_LIMITER_FIRST: &[(&str, f32)] = &[
    ("chain_order_0", 4.0),
    ("chain_order_1", 0.0),
    ("chain_order_2", 1.0),
    ("chain_order_3", 2.0),
    ("chain_order_4", 3.0),
];
