//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::scheduler::devices::effects::proof::ProofBody;
// @generated-imports-end

use super::*;

/// The name the graph owns never reaches the chain, whichever door it
/// arrives at, and the A/B compare beside it does.
///
/// Sample-exact against a twin rather than merely "close": the claim is
/// that the `bypass` write never reached the chain at all, and any figure
/// short of equality would admit a write that landed and barely moved the
/// sound. It landing would be plainly audible — the chain returns the block
/// untouched — so the equality is what says it did not.
///
/// `ab_bypass` is the opposite claim on the same door. Engaged, the chain
/// bypasses input gain, all processing stages, dither, and output gain,
/// returning the raw input delayed by the latency the chain reports at
/// unity gain. Comparing against [`delayed_dry`] rather than the raw input
/// is what still tells a forwarded compare from a refused one, because a
/// forwarded compare no longer equals the raw input either. Released, it
/// processes again.
/// Both directions are asserted because a body that dropped the name
/// would satisfy neither.
///
/// The pass-through assertion is what stops the equalities passing
/// vacuously: the patch has to make the chain change the signal, or a body
/// that was already a pass-through would satisfy an equality against a
/// bypassed twin without the refusal doing anything.
#[test]
fn a_proof_body_drops_the_name_the_graph_owns_and_takes_the_ab_compare() {
    const FRAMES: usize = 4096;

    let material = proof_burst_material(FRAMES);
    let mut written = proof_body(PROOF_SHELF_INTO_CEILING);
    let mut untouched = proof_body(PROOF_SHELF_INTO_CEILING);

    written.set_param("bypass", 1.0);

    let written_render = proof_render(&mut written, &material);
    let untouched_render = proof_render(&mut untouched, &material);

    assert!(
        untouched_render.iter().any(|sample| *sample != 0.0),
        "the twin rendered silence, so an equality against it proves nothing"
    );
    assert_ne!(
        untouched_render, material,
        "the patch leaves the chain a pass-through, so an equality against a bypassed twin \
         would hold whether or not the refusal did anything"
    );
    assert_eq!(
        written_render, untouched_render,
        "the name the graph owns reached the chain and moved the render"
    );

    let mut compared = proof_body(PROOF_SHELF_INTO_CEILING);
    compared.set_param("ab_bypass", 1.0);
    let dry_render = proof_render(&mut compared, &material);
    let delayed = delayed_dry(&compared, &material);

    assert_eq!(
        dry_render, delayed,
        "the A/B compare never reached the chain, so the body went on processing while the \
         panel's chip read dry"
    );

    compared.set_param("ab_bypass", 0.0);
    let wet_render = proof_render(&mut compared, &material);

    assert_ne!(
        wet_render, material,
        "releasing the A/B compare left the body still returning its input"
    );
    assert_ne!(
        wet_render, delayed,
        "releasing the A/B compare left the body still returning the delayed dry line"
    );
}

/// [`PROOF_RECORD_REFUSED`] refuses `ab_bypass` only at the record door
/// [`ProofBody::load_patch`] crosses; a live [`ProofBody::set_param`]
/// still takes the same name.
///
/// The engaged fixture is what makes a refused load distinguishable from
/// a forwarded one: if `load_patch` had not refused the name, `loaded`'s
/// first render would return the dry input at the delay the chain
/// reports (the A/B compare answers before any module runs, so a body
/// that has never processed a block returns its input delayed but at
/// unity gain), and the first assertion below would fail. That delayed
/// line, not the raw input, is what the assertion compares against —
/// `2016c9002` moved the compare onto it, so a forwarded compare no
/// longer equals the raw input either and only [`delayed_dry`] still
/// discriminates a refused load from a forwarded one.
///
/// The live write is proven on a second body built the same way — through
/// `proof_body`, which is `load_patch` again — keeping the record-refusal
/// and live-write checks isolated on separate bodies. `live` returns the
/// raw input delayed by the latency the chain reports at unity gain,
/// matching [`delayed_dry`].
#[test]
fn a_proof_body_refuses_a_persisted_ab_bypass_but_a_live_write_still_engages_it() {
    const FRAMES: usize = 4096;

    let material = proof_burst_material(FRAMES);
    let record: Vec<(&str, f32)> = PROOF_SHELF_INTO_CEILING
        .iter()
        .copied()
        .chain(std::iter::once(("ab_bypass", 1.0)))
        .collect();

    let mut loaded = proof_body(&record);
    let loaded_render = proof_render(&mut loaded, &material);
    let loaded_delayed = delayed_dry(&loaded, &material);

    assert_ne!(
        loaded_render, loaded_delayed,
        "a persisted ab_bypass reached the chain through load_patch, mapping the body dry"
    );

    let mut live = proof_body(PROOF_SHELF_INTO_CEILING);
    live.set_param("ab_bypass", 1.0);
    let live_render = proof_render(&mut live, &material);
    let live_delayed = delayed_dry(&live, &material);

    assert_eq!(
        live_render, live_delayed,
        "a live set_param on a load_patch-built body did not engage the A/B compare"
    );
}

#[test]
fn a_proof_body_ab_compare_bypasses_chain_and_output_gain_after_wet_processing() {
    const BLOCK: usize = 512;
    const SETTLE_BLOCKS: usize = 96; // 49_152 frames (> 1.0 s at 48 kHz)
    const TONE_L_HZ: f64 = 440.0;
    const TONE_R_HZ: f64 = 1_000.0;
    const AMPLITUDE_L: f32 = 0.05;
    const AMPLITUDE_R: f32 = 0.08;

    let tone_l = |n: usize| -> f32 {
        AMPLITUDE_L
            * (2.0 * std::f64::consts::PI * TONE_L_HZ * n as f64 / PROOF_RATE as f64).sin()
                as f32
    };
    let tone_r = |n: usize| -> f32 {
        AMPLITUDE_R
            * (2.0 * std::f64::consts::PI * TONE_R_HZ * n as f64 / PROOF_RATE as f64).sin()
                as f32
    };

    let patch: Vec<(&str, f32)> = PROOF_SHELF_INTO_CEILING
        .iter()
        .copied()
        .chain([("output_gain", -24.0), ("input_gain", -12.0)])
        .collect();
    let mut body = proof_body(&patch);
    let latency = body.latency_samples() as usize;
    assert!(
        latency > 0,
        "PROOF_SHELF_INTO_CEILING reports nonzero latency"
    );

    let render_tone_block = |body: &mut ProofBody, n: usize| -> (Vec<f32>, Vec<f32>) {
        let mut left: Vec<f32> = (0..BLOCK).map(|i| tone_l(n + i)).collect();
        let mut right: Vec<f32> = (0..BLOCK).map(|i| tone_r(n + i)).collect();
        body.process(&mut left, &mut right);
        (left, right)
    };

    let mut n = 0usize;
    let mut settled_wet_peak = 0.0f32;
    for _ in 0..SETTLE_BLOCKS {
        let (left, right) = render_tone_block(&mut body, n);
        settled_wet_peak = proof_peak(&left).max(proof_peak(&right));
        n += BLOCK;
    }
    assert!(
        settled_wet_peak < 0.015,
        "settled attenuated wet block peaked at {settled_wet_peak}, expected < 0.015 vs ({AMPLITUDE_L}, {AMPLITUDE_R}) input"
    );

    body.set_param("ab_bypass", 1.0);
    let (dry_l, dry_r) = render_tone_block(&mut body, n);
    for i in 0..BLOCK {
        let expected_l = tone_l(n + i - latency);
        let expected_r = tone_r(n + i - latency);
        assert!(
            (dry_l[i] - expected_l).abs() < 1e-4 && (dry_r[i] - expected_r).abs() < 1e-4,
            "ab_bypass after wet processing: sample {i} read ({}, {}) against expected unity delayed raw input ({expected_l}, {expected_r})",
            dry_l[i],
            dry_r[i]
        );
    }
    n += BLOCK;

    body.set_param("output_gain", 24.0);
    let (dry2_l, dry2_r) = render_tone_block(&mut body, n);
    for i in 0..BLOCK {
        let expected_l = tone_l(n + i - latency);
        let expected_r = tone_r(n + i - latency);
        assert!(
            (dry2_l[i] - expected_l).abs() < 1e-4 && (dry2_r[i] - expected_r).abs() < 1e-4,
            "ab_bypass with +24 dB output_gain: sample {i} read ({}, {}) against expected unity delayed raw input ({expected_l}, {expected_r})",
            dry2_l[i],
            dry2_r[i]
        );
    }
    n += BLOCK;

    body.set_param("ab_bypass", 0.0);
    let mut resumed_peak = 0.0f32;
    for _ in 0..4 {
        let (left, right) = render_tone_block(&mut body, n);
        resumed_peak = proof_peak(&left).max(proof_peak(&right));
        n += BLOCK;
    }
    assert!(
        resumed_peak > AMPLITUDE_R * 2.0,
        "releasing ab_bypass with +24 dB output_gain peaked at {resumed_peak}, expected hotter than {AMPLITUDE_R} dry input"
    );
}

/// A callback whose input carries non-finite samples comes back finite.
///
/// `ProofChain` has no scrub of its own — `ProofInstance::process`
/// (`crates/daw-dsp/src/proof/mod.rs`) is where the web path scrubs, and
/// this body is not on that path — so the sanitize pass in
/// [`ProofBody::process`] is the whole of what stands between a poisoned
/// input block and every route downstream of this strip. A NaN reaching the
/// device summing bus is not one bad sample: it silences the mix from there
/// on, and the limiter's own look-ahead ring would carry it for the length
/// of the line.
///
/// Both channels are poisoned and both are read, because the pass runs
/// twice and one call going missing would leave one channel unscrubbed.
///
/// The finiteness assertion is the oracle. The two beside it are what stop
/// it passing vacuously, because an all-zero block is finite: the clean twin
/// says the fixture sounds at all, and the difference between the two says
/// the poison really reached this block's output rather than sitting in the
/// limiter's look-ahead line where no scrub would have been needed.
#[test]
fn a_proof_body_returns_finite_samples_from_a_poisoned_block() {
    const FRAMES: usize = 1024;

    let material = proof_burst_material(FRAMES);
    let mut clean = proof_body(PROOF_SHELF_INTO_CEILING);
    let clean_render = proof_render(&mut clean, &material);

    let mut left = material.clone();
    left[8] = f32::NAN;
    left[FRAMES / 2] = f32::INFINITY;
    let mut right = material.clone();
    right[9] = f32::NEG_INFINITY;
    right[FRAMES - 1] = f32::NAN;

    let mut poisoned = proof_body(PROOF_SHELF_INTO_CEILING);
    poisoned.process(&mut left, &mut right);

    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a non-finite sample left the callback, so every route downstream of this strip is \
         poisoned from here on"
    );
    assert!(
        clean_render.iter().any(|sample| *sample != 0.0),
        "the clean twin rendered silence, so the finiteness above says nothing"
    );
    assert_ne!(
        left, clean_render,
        "the poisoned block rendered exactly as the clean one did, so the non-finite input \
         never reached the output and the scrub had nothing to catch"
    );
}
