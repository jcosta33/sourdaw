//! Tests for the owned built-in body.

// @generated-imports-begin
use assert_no_alloc::assert_no_alloc;

use crate::scheduler::devices::effects::proof::ProofBody;
use crate::timeline::BuiltinParamName;
// @generated-imports-end

/// The rate every Proof guard below builds its body at, and the rate
/// the burst material is written against — the mastering chain's
/// filter designs, crossover corners, look-ahead line and loudness
/// windows are all derived from it, so a body and a signal built at
/// different rates would not be the pair the guard means to run.
const PROOF_GUARD_RATE: f32 = 48_000.0;

/// `MasteringEq`'s `LowShelf` band type
/// (`crates/daw-dsp/src/proof/eq.rs`), the shape whose whole boost
/// lands on the burst's fundamental rather than on one partial of it.
const PROOF_LOW_SHELF: f32 = 1.0;

/// Engine-spelled Proof names in the carrier a patch and a `SetParam`
/// both travel in.
///
/// Built here, outside every guard, for the reason
/// [`bacteria_guard_writes`] gives: [`BuiltinParamName::parse`] is a
/// copy into a fixed buffer and the `Vec` that holds the results is
/// not, so a name parsed inside a guard would be the allocation the
/// guard exists to catch rather than anything the body did.
fn proof_guard_writes(entries: &[(&str, f32)]) -> Vec<(BuiltinParamName, f32)> {
    entries
        .iter()
        .map(|(name, value)| {
            (
                BuiltinParamName::parse(name)
                    .expect("the fixture spells a well-shaped parameter name"),
                *value,
            )
        })
        .collect()
}

/// A decaying two-partial burst inside unity, `frames` long — the same
/// material shape the Bacteria guards use, and bounded for the same
/// reason: the patches below drive a shelving EQ, a compressor, a
/// saturator and a brickwall limiter, and the bare index ramp the
/// earlier guards feed their amp would pin all four at their extremes
/// where a signal inside unity walks their whole curves.
fn proof_guard_material(frames: usize) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            let t = frame as f32 / PROOF_GUARD_RATE;
            let decay = (-2.0 * t).exp();
            let fundamental = (2.0 * std::f32::consts::PI * 220.0 * t).sin();
            let partial = 0.5 * (2.0 * std::f32::consts::PI * 1_100.0 * t).sin();
            decay * (fundamental + partial) / 3.0
        })
        .collect()
}

/// A hosted Proof processes a callback without allocating.
///
/// The patch is chosen for coverage rather than for a sound: a shelving
/// band on the mastering EQ, the multiband compressor's own threshold
/// brought down onto the burst, the exciter's saturator engaged on
/// band 0, and the limiter given a ceiling the material really reaches
/// with a look-ahead line to reach it through — the four stages that
/// keep state of their own, and so the ones an allocation could hide
/// in. The five `chain_order_{n}` keys are in the patch too, at the
/// permutation that puts the limiter first, because installing an
/// order is `ProofChain::reorder`'s own copy over the array this body
/// holds and that copy runs on this thread as readily as on the
/// callback.
///
/// Eight 512-frame callbacks: the limiter's 5 ms look-ahead is 240
/// frames at this rate, so the first block is mostly the delay line
/// filling and a single callback would leave the assertions below
/// reading it rather than the chain's output.
///
/// The guard is the oracle. The two assertions only refuse a vacuous
/// pass: a render that came out silent covered no per-sample path, and
/// one carrying a non-finite sample would mean the chain left state the
/// sanitize pass had to scrub rather than state it kept coherent.
#[test]
fn a_proof_body_processes_a_callback_without_allocating() {
    const FRAMES: usize = 512;
    const CALLBACKS: usize = 8;
    const RENDERED: usize = FRAMES * CALLBACKS;

    let patch = proof_guard_writes(&[
        ("eq_band0_type", PROOF_LOW_SHELF),
        ("eq_band0_freq", 500.0),
        ("eq_band0_q", 0.7),
        ("eq_band0_gain", 12.0),
        ("eq_band0_enabled", 1.0),
        ("dyn_band0_threshold", -30.0),
        ("exc_band0_enabled", 1.0),
        ("exc_band0_drive", 0.8),
        ("lim_ceiling", -6.0),
        ("lim_lookahead", 5.0),
        ("chain_order_0", 4.0),
        ("chain_order_1", 0.0),
        ("chain_order_2", 1.0),
        ("chain_order_3", 2.0),
        ("chain_order_4", 3.0),
    ]);
    let material = proof_guard_material(RENDERED);
    // Built and patched outside the guard, where the chain's stages,
    // FIR workspaces, look-ahead rings and loudness histories are
    // legitimately allocated (ADR 0020).
    let mut body = ProofBody::new(PROOF_GUARD_RATE);
    body.load_patch(&patch);
    let mut left = material.clone();
    let mut right = material.clone();

    assert_no_alloc(|| {
        for callback in 0..CALLBACKS {
            let span = callback * FRAMES..(callback + 1) * FRAMES;
            body.process(&mut left[span.clone()], &mut right[span]);
        }
    });

    assert!(
        left.iter().any(|sample| *sample != 0.0),
        "the guarded callbacks rendered silence, so they covered no processing"
    );
    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "the guarded callbacks left the chain producing non-finite samples"
    );
}

/// Named writes reach the mastering chain on the audio thread without
/// allocating, including the ones that rebuild state.
///
/// These are the arms that do more than store a number: every EQ and
/// dynamic-EQ design arm re-derives a biquad and re-aims its ramp, the
/// two crossover writes rebuild a four-band splitter's coefficients in
/// place, `lim_release` recomputes both release coefficients, and
/// `lim_lookahead` resizes both delay lines and rebuilds the monotonic
/// peak window over them — inside the capacity `LookaheadLimiter::new`
/// took for the longest look-ahead the control admits, which is the
/// claim this guard is here to hold. Every prefix family
/// `ProofChain::set_param` routes by is named, so a family that grows
/// an allocating arm is caught here rather than in the field.
///
/// `chain_order_2` is written twice on purpose, because the order key
/// has two answers and both run on the callback: the first value
/// leaves the array short of a permutation and `ProofChain::reorder`
/// returns without touching the chain, and the second restores one it
/// installs.
///
/// The guard is the oracle. The two assertions only refuse a vacuous
/// pass, exactly as in the guard above.
///
/// The callback is 4096 frames because the writes leave the limiter at
/// its 10 ms look-ahead, which is 480 frames at this rate: a shorter
/// render would be the delay line filling, and the non-silence
/// assertion would fail on a body that behaved perfectly.
#[test]
fn a_proof_body_takes_named_writes_on_the_audio_thread_without_allocating() {
    const FRAMES: usize = 4096;

    let writes = proof_guard_writes(&[
        ("input_gain", 3.0),
        ("output_gain", -2.0),
        ("eq_linear_phase", 1.0),
        ("eq_band0_type", PROOF_LOW_SHELF),
        ("eq_band0_freq", 320.0),
        ("eq_band0_gain", 6.0),
        ("eq_band0_enabled", 1.0),
        ("dyneq_band0_enabled", 1.0),
        ("dyneq_band0_threshold", -24.0),
        ("dyneq_band0_freq", 3_000.0),
        ("match_enabled", 1.0),
        ("match_amount", 0.5),
        ("dyn_xover0", 180.0),
        ("dyn_band0_threshold", -30.0),
        ("img_width1", 1.4),
        ("img_mono_bass_freq", 120.0),
        ("exc_band0_enabled", 1.0),
        ("exc_band0_drive", 0.7),
        ("lim_ceiling", -3.0),
        ("lim_release", 250.0),
        ("dither_bits", 16.0),
        ("dither_mode", 1.0),
        ("chain_order_2", 4.0),
        ("chain_order_2", 2.0),
        ("lim_lookahead", 1.0),
        ("lim_lookahead", 10.0),
    ]);
    let material = proof_guard_material(FRAMES);
    let mut body = ProofBody::new(PROOF_GUARD_RATE);
    let mut left = material.clone();
    let mut right = material.clone();

    assert_no_alloc(|| {
        for (name, value) in &writes {
            body.set_param(name.as_str().unwrap(), *value);
        }
        assert!(!body.set_param("eq_band0Xfreq", 800.0));
        assert!(!body.set_param("input_gain", f32::NAN));
        assert_eq!(body.chain.get_module_order(), [0, 1, 2, 3, 4]);
        body.process(&mut left, &mut right);
    });

    assert!(
        left.iter().any(|sample| *sample != 0.0),
        "the guarded render is silent, so it covered no per-sample path"
    );
    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a write left the chain producing non-finite samples"
    );
}
