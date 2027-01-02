//! Allocation guards for every `#[wasm_bindgen]` render export in this crate.
//!
//! The RT contract is that the audio path allocates nothing and locks nothing;
//! these `assert_no_alloc` tests prove the allocation half. On `wasm32` an
//! allocation that grows linear memory calls `memory.grow()` on the audio
//! thread.
//!
//! Each render-export guard here drives its engine into a *configured, audibly
//! active* state (asserted by a non-silence / signal-changed check outside the
//! guard) and then runs the real block loop inside `assert_no_alloc`. Driving
//! the engine matters: several engines early-return when every stage is at its
//! default, so a guard around an unconfigured instance would pass without
//! executing the DSP it claims to cover.
//!
//! The interceptor only exists in debug builds — `assert_no_alloc`'s
//! `disable_release` feature is on by default, so in release
//! `assert_no_alloc(f)` is literally `f()`. Everything here is therefore
//! `#[cfg(debug_assertions)]`, and `alloc_interceptor_aborts_...` below proves
//! the interceptor is installed rather than assumed.

#![cfg(debug_assertions)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping"
)]

use assert_no_alloc::{assert_no_alloc, AllocDisabler};

#[global_allocator]
static ALLOCATOR: AllocDisabler = AllocDisabler;

const SAMPLE_RATE: f32 = 48_000.0;
const BLOCK: usize = 128;
const GUARDED_BLOCKS: usize = 32;

/// Deterministic non-trivial stereo excitation. Two partials plus a DC-free
/// transient so gates, compressors and detectors all see something to act on.
fn excitation(frame: usize) -> (f32, f32) {
    let t = frame as f32 / SAMPLE_RATE;
    let fundamental = (t * 220.0 * std::f32::consts::TAU).sin();
    let harmonic = (t * 1_760.0 * std::f32::consts::TAU).sin() * 0.35;
    let left = (fundamental + harmonic) * 0.5;
    let right = (fundamental - harmonic) * 0.5;
    (left, right)
}

/// Write `frames` of excitation through the raw input pointers an
/// AudioWorklet would write through. Pointer stores never allocate, so this is
/// safe to call from inside a guarded region and mirrors the real block loop.
///
/// # Safety
/// `left` and `right` must each point to at least `frames` writable `f32`s,
/// which is what every `get_input_*_ptr` on these instances returns.
unsafe fn fill_input(left: *mut f32, right: *mut f32, frames: usize, offset: usize) {
    for i in 0..frames {
        let (l, r) = excitation(offset + i);
        // SAFETY: `i < frames` and this function's `# Safety` contract says
        // `left` points to at least `frames` writable `f32`s, so the offset
        // stays inside that allocation.
        let left_slot = unsafe { left.add(i) };
        // SAFETY: `left_slot` is in bounds of the `frames`-sample buffer
        // (above), is aligned for `f32`, and the caller owns the buffer
        // exclusively for this call, so the write is unaliased.
        unsafe { *left_slot = l };
        // SAFETY: `i < frames` and the `# Safety` contract says `right` points
        // to at least `frames` writable `f32`s.
        let right_slot = unsafe { right.add(i) };
        // SAFETY: `right_slot` is in bounds of the `frames`-sample buffer
        // (above), is aligned for `f32`, and the caller owns it exclusively
        // for this call.
        unsafe { *right_slot = r };
    }
}

/// Read `frames` samples back out of a render export's returned pointer.
///
/// # Safety
/// `ptr` must point to at least `frames` readable `f32`s. Every export here
/// returns its own output buffer, sized at or above `frames`.
unsafe fn read_output(ptr: *const f32, frames: usize) -> Vec<f32> {
    assert!(!ptr.is_null(), "render export returned a null buffer");
    (0..frames)
        .map(|i| {
            // SAFETY: `i < frames` and this function's `# Safety` contract
            // says `ptr` points to at least `frames` readable `f32`s (it is
            // also asserted non-null above), so the offset stays in bounds.
            let slot = unsafe { ptr.add(i) };
            // SAFETY: `slot` is in bounds of that initialised `frames`-sample
            // buffer and aligned for `f32`; the caller does not mutate the
            // instance while this function runs.
            unsafe { *slot }
        })
        .collect()
}

fn peak(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0_f32, |acc, s| acc.max(s.abs()))
}

fn assert_all_finite(samples: &[f32], what: &str) {
    for (i, s) in samples.iter().enumerate() {
        assert!(
            s.is_finite(),
            "{what} produced a non-finite sample at {i}: {s}"
        );
    }
}

/// The whole file is worthless if the interceptor is not installed, so prove
/// it rather than trust it. A violation calls `std::alloc::handle_alloc_error`,
/// which aborts the process instead of unwinding, so `#[should_panic]` cannot
/// observe it — the check has to happen in a child process.
#[test]
fn alloc_interceptor_aborts_the_process_on_a_forbidden_allocation() {
    const CHILD_ENV: &str = "DAW_DSP_RT_CANARY_CHILD";
    const TEST_NAME: &str = "alloc_interceptor_aborts_the_process_on_a_forbidden_allocation";

    if std::env::var_os(CHILD_ENV).is_some() {
        // Allocate where allocation is forbidden. If the interceptor is live
        // this aborts and the parent observes a failing status; if it has been
        // stubbed out, this returns and the child exits 0, failing the parent.
        assert_no_alloc(|| {
            let leaked: Vec<f32> = Vec::with_capacity(1_024);
            std::hint::black_box(&leaked);
        });
        return;
    }

    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([TEST_NAME, "--exact", "--nocapture", "--test-threads=1"])
        .env(CHILD_ENV, "1")
        .output()
        .expect("failed to re-invoke the test binary as a child process");

    assert!(
        !child.status.success(),
        "the allocation interceptor is not live: a child process completed a \
         forbidden 1024-element allocation inside assert_no_alloc and exited \
         {:?}. Every other guard in this file is vacuous until this passes.",
        child.status.code(),
    );
}

#[test]
fn bacteria_process_does_not_allocate_with_codec_and_distortion_engaged() {
    use daw_dsp::bacteria::BacteriaInstance;

    let mut instance = BacteriaInstance::new(SAMPLE_RATE);
    // Multiband + distortion + the FHT codec path, which is the one stage in
    // this engine that runs a transform over a scratch frame every 256 samples.
    instance.set_param("bandCount", 3.0);
    instance.set_param("band0_distortionEnabled", 1.0);
    instance.set_param("band0_distortionDrive", 0.8);
    // `lofiEnabled` is the gate on the whole lo-fi stage. Without it the codec
    // transform never runs and this test would pass without executing the one
    // path in this engine it exists to cover.
    instance.set_param("lofiEnabled", 1.0);
    instance.set_param("lofiAmount", 60.0);
    instance.set_param("codecArtifact", 0.65);
    instance.set_param("mix", 1.0);

    // SAFETY: both pointers are `BacteriaInstance`'s input buffers, which
    // `BacteriaInstance::new` allocates at 4096 samples and nothing resizes;
    // `BLOCK` (128) is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            0,
        );
    }
    // SAFETY: `process` returns the output-left buffer, allocated at 4096
    // samples in `BacteriaInstance::new` and never resized; `BLOCK` (128) is
    // within it and nothing touches the instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "bacteria");

    assert_no_alloc(|| {
        for block in 0..GUARDED_BLOCKS {
            // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // 32 blocks x 128 frames = 4096 samples, so the 256-sample codec frame
    // boundary was crossed 16 times per channel inside the guard above.
    //
    // The measured block is refilled, and the reference below runs to the same
    // block index. Without that the two render *different* blocks of
    // excitation and diverge whatever the codec setting is, which left the
    // engagement assertion at the bottom of this test unable to fail.
    const MEASURE_BLOCK: usize = GUARDED_BLOCKS;
    // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`), never
    // resized, and `BLOCK` (128) is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            MEASURE_BLOCK * BLOCK,
        );
    }
    // SAFETY: `process` returns the 4096-sample output-left buffer
    // (`BacteriaInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "bacteria");
    assert!(
        peak(&out) > 1e-4,
        "bacteria fell silent, so the guarded region did not exercise its DSP"
    );

    // Prove the codec stage was actually engaged rather than gated off. An
    // identically-driven instance with the codec disabled must produce a
    // different signal; if the two match, the guard above ran over a stage
    // that was never switched on and this test would pass for the wrong reason.
    let mut without_codec = BacteriaInstance::new(SAMPLE_RATE);
    without_codec.set_param("bandCount", 3.0);
    without_codec.set_param("band0_distortionEnabled", 1.0);
    without_codec.set_param("band0_distortionDrive", 0.8);
    without_codec.set_param("lofiEnabled", 1.0);
    without_codec.set_param("lofiAmount", 60.0);
    without_codec.set_param("codecArtifact", 0.0);
    without_codec.set_param("mix", 1.0);
    let mut reference = Vec::new();
    for block in 0..=MEASURE_BLOCK {
        // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
        // never resized, and `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                without_codec.get_input_left_ptr(),
                without_codec.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        // SAFETY: `process` returns the 4096-sample output-left buffer
        // (`BacteriaInstance::new`); `BLOCK` (128) is within it and nothing
        // touches the instance until the read finishes.
        reference = unsafe { read_output(without_codec.process(BLOCK as u32), BLOCK) };
    }
    let divergence = out
        .iter()
        .zip(reference.iter())
        .fold(0.0_f32, |acc, (a, b)| acc.max((a - b).abs()));
    assert!(
        divergence > 1e-5,
        "bacteria output is identical with codecArtifact at 0.65 and at 0.0 \
         (max divergence {divergence:.3e}), so the codec stage never ran and \
         the allocation guard above covered nothing"
    );
}

#[test]
fn bacteria_granular_process_does_not_allocate_with_grains_sounding() {
    use daw_dsp::bacteria::BacteriaInstance;

    let mut instance = BacteriaInstance::new(SAMPLE_RATE);
    instance.set_param("bandCount", 1.0);
    instance.set_param("band0_granularEnabled", 1.0);
    instance.set_param("band0_grainSize", 80.0);
    instance.set_param("band0_grainDensity", 100.0);
    instance.set_param("band0_grainPosOffset", 0.0);
    instance.set_param("band0_grainPitch", 0.0);
    instance.set_param("band0_grainMix", 1.0);
    instance.set_param("mix", 1.0);

    for block in 0..8 {
        // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
        // never resized, and `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        instance.process(BLOCK as u32);
    }

    assert_no_alloc(|| {
        for block in 8..8 + GUARDED_BLOCKS {
            // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the 4096-sample output-left buffer
    // (`BacteriaInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let output = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&output, "bacteria granular");
    assert!(
        peak(&output) > 1e-4,
        "Bacteria granular output was silent, so the allocation guard covered no sounding grain"
    );
}

/// The drawn Custom curve rebuilds its lookup table on the render thread, on
/// the first sample after a handle moves.
#[test]
fn bacteria_custom_curve_rebuilds_without_allocating() {
    use daw_dsp::bacteria::BacteriaInstance;

    let mut instance = BacteriaInstance::new(SAMPLE_RATE);
    instance.set_param("bandCount", 1.0);
    instance.set_param("band0_distortionEnabled", 1.0);
    instance.set_param("band0_distortionMode", 8.0);
    instance.set_param("band0_drive", 40.0);
    instance.set_param("band0_driveCurveDrawn", 1.0);
    instance.set_param("band0_driveCurveY1", 1.0);
    instance.set_param("mix", 1.0);
    instance.process(BLOCK as u32);

    let mut outputs = [0.0_f32; 2];
    assert_no_alloc(|| {
        for (pass, handle_y) in [1.0_f32, -1.0].into_iter().enumerate() {
            instance.set_param("band0_driveCurveY1", handle_y);
            instance.set_param("band0_driveCurveY2", handle_y);
            for block in 0..GUARDED_BLOCKS {
                // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
                // never resized, and `BLOCK` (128) is within them.
                unsafe {
                    fill_input(
                        instance.get_input_left_ptr(),
                        instance.get_input_right_ptr(),
                        BLOCK,
                        block * BLOCK,
                    );
                }
                let out = instance.process(BLOCK as u32);
                // SAFETY: `out` is the 4096-sample output-left buffer and
                // `BLOCK - 1` is within it.
                let last = unsafe { out.add(BLOCK - 1) };
                // SAFETY: `last` is in bounds of that initialised buffer and
                // nothing has written the instance since `process` returned.
                outputs[pass] = unsafe { *last };
            }
        }
    });

    assert!(
        (outputs[0] - outputs[1]).abs() > 1e-4,
        "both curves rendered {outputs:?}, so the change of curve never reached the table"
    );
}

/// The Smudge distortion mode is the second transform in this engine that runs
/// over a scratch frame — a 2048-point overlap-add STFT per channel, firing
/// every 512 samples — and it is not reached by the test above, which leaves
/// `distortionMode` on its `soft-clip` default. Its buffers are sized in
/// `SmudgeProcessor::new`; anything that made the render path resize one would
/// call `memory.grow()` on the audio thread.
#[test]
fn bacteria_smudge_mode_does_not_allocate() {
    use daw_dsp::bacteria::BacteriaInstance;

    /// Enough guarded blocks to cross the 512-sample hop several times per
    /// channel: 48 x 128 = 6144 samples, so 12 frames.
    const SMUDGE_BLOCKS: usize = 48;

    let mut instance = BacteriaInstance::new(SAMPLE_RATE);
    instance.set_param("bandCount", 1.0);
    instance.set_param("band0_distortionEnabled", 1.0);
    instance.set_param("band0_distortionMode", 7.0);
    instance.set_param("band0_drive", 40.0);
    instance.set_param("mix", 1.0);

    // Warm the overlap-add path past its `ready` gate before the guard, so the
    // guarded region runs the transform rather than the dry passthrough.
    for block in 0..8 {
        // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
        // never resized, and `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        instance.process(BLOCK as u32);
    }

    assert_no_alloc(|| {
        for block in 8..(8 + SMUDGE_BLOCKS) {
            // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // The measured block is refilled like every other one. Leaving the stale
    // input in place would compare this block against a *different* block of
    // the reference below, and the two would then diverge whatever mode ran.
    const MEASURE_BLOCK: usize = 8 + SMUDGE_BLOCKS;
    // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`), never
    // resized, and `BLOCK` (128) is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            MEASURE_BLOCK * BLOCK,
        );
    }
    // SAFETY: `process` returns the 4096-sample output-left buffer
    // (`BacteriaInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "bacteria smudge");
    assert!(
        peak(&out) > 1e-4,
        "bacteria fell silent under smudge, so the guarded region did not \
         exercise its DSP"
    );

    // Prove the guarded region ran *smudge* and not the soft-clip fallback. An
    // identically-driven instance left on soft-clip must produce a different
    // signal.
    let mut soft_clip = BacteriaInstance::new(SAMPLE_RATE);
    soft_clip.set_param("bandCount", 1.0);
    soft_clip.set_param("band0_distortionEnabled", 1.0);
    soft_clip.set_param("band0_distortionMode", 0.0);
    soft_clip.set_param("band0_drive", 40.0);
    soft_clip.set_param("mix", 1.0);
    let mut reference = Vec::new();
    for block in 0..=MEASURE_BLOCK {
        // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
        // never resized, and `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                soft_clip.get_input_left_ptr(),
                soft_clip.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        // SAFETY: `process` returns the 4096-sample output-left buffer
        // (`BacteriaInstance::new`); `BLOCK` (128) is within it and nothing
        // touches the instance until the read finishes.
        reference = unsafe { read_output(soft_clip.process(BLOCK as u32), BLOCK) };
    }
    let divergence = out
        .iter()
        .zip(reference.iter())
        .fold(0.0_f32, |acc, (a, b)| acc.max((a - b).abs()));
    assert!(
        divergence > 1e-5,
        "bacteria renders identically on distortionMode 7 and 0 (max \
         divergence {divergence:.3e}), so the smudge transform never ran and \
         the allocation guard above covered nothing"
    );
}

#[test]
fn bacteria_multiband_smudge_mode_does_not_allocate() {
    use daw_dsp::bacteria::BacteriaInstance;

    const SMUDGE_BLOCKS: usize = 48;

    let mut instance = BacteriaInstance::new(SAMPLE_RATE);
    instance.set_param("bandCount", 3.0);
    instance.set_param("mix", 1.0);
    for band in 0..3 {
        instance.set_param(&format!("band{band}_distortionEnabled"), 1.0);
        instance.set_param(&format!("band{band}_distortionMode"), 7.0);
        instance.set_param(&format!("band{band}_drive"), 40.0);
    }

    for block in 0..8 {
        // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
        // never resized, and `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        instance.process(BLOCK as u32);
    }

    assert_no_alloc(|| {
        for block in 8..(8 + SMUDGE_BLOCKS) {
            // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    const MEASURE_BLOCK: usize = 8 + SMUDGE_BLOCKS;
    // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`), never
    // resized, and `BLOCK` (128) is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            MEASURE_BLOCK * BLOCK,
        );
    }
    // SAFETY: `process` returns the 4096-sample output-left buffer
    // (`BacteriaInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "bacteria multiband smudge");
    assert!(
        peak(&out) > 1e-4,
        "bacteria multiband smudge fell silent, so the guarded region did not exercise its DSP"
    );

    let render_reference = |band_count: usize, mode: f32| -> Vec<f32> {
        let mut ref_instance = BacteriaInstance::new(SAMPLE_RATE);
        ref_instance.set_param("bandCount", band_count as f32);
        ref_instance.set_param("mix", 1.0);
        for band in 0..band_count {
            ref_instance.set_param(&format!("band{band}_distortionEnabled"), 1.0);
            ref_instance.set_param(&format!("band{band}_distortionMode"), mode);
            ref_instance.set_param(&format!("band{band}_drive"), 40.0);
        }
        let mut rendered = Vec::new();
        for block in 0..=MEASURE_BLOCK {
            // SAFETY: input buffers are 4096 samples (`BacteriaInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    ref_instance.get_input_left_ptr(),
                    ref_instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            // SAFETY: `process` returns the 4096-sample output-left buffer
            // (`BacteriaInstance::new`); `BLOCK` (128) is within it and nothing
            // touches the instance until the read finishes.
            rendered = unsafe { read_output(ref_instance.process(BLOCK as u32), BLOCK) };
        }
        rendered
    };

    let soft_clip_3band = render_reference(3, 0.0);
    let soft_clip_div = out
        .iter()
        .zip(soft_clip_3band.iter())
        .fold(0.0_f32, |acc, (a, b)| acc.max((a - b).abs()));
    assert!(
        soft_clip_div > 1e-5,
        "3-band smudge rendered identically to 3-band soft-clip (max divergence {soft_clip_div:.3e})"
    );

    let smudge_1band = render_reference(1, 7.0);
    let band_count_div = out
        .iter()
        .zip(smudge_1band.iter())
        .fold(0.0_f32, |acc, (a, b)| acc.max((a - b).abs()));
    assert!(
        band_count_div > 1e-5,
        "3-band smudge rendered identically to 1-band smudge (max divergence {band_count_div:.3e})"
    );
}

/// `note_on` is not a render export, but it runs on the audio thread: the
/// native host drains its command ring inside the process callback, and the
/// worklet dispatches port messages on the render thread. A note routes through
/// `crumbs::modes` to build its trigger params, so an allocation
/// added to any of the three mapping functions would land there — a `Vec` for
/// a marker search, a clone of a `PadConfig` — and `process` guards would not
/// see it.
#[test]
fn crumbs_note_on_does_not_allocate_in_any_mode() {
    use std::sync::Arc;

    use daw_dsp::crumbs::engine::CrumbsEngine;
    use daw_dsp::crumbs::sample::SampleData;
    use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsMode};

    let frames = 4_800_usize;
    let pcm: Vec<f32> = (0..frames)
        .map(|i| (i as f32 / SAMPLE_RATE * 220.0 * std::f32::consts::TAU).sin() * 0.8)
        .collect();

    let mut engine = CrumbsEngine::new(SAMPLE_RATE);
    // Pooling is the only setup: pads are left unassigned and no markers are
    // set, so the guard covers the *default* kit and the computed default chop
    // — the paths a freshly loaded sample actually takes. A choke group on pad
    // 0 puts the choke pass inside the guard too; it is a field write, unlike
    // `set_pad_sample`/`set_markers_from_onsets`, which allocate and belong to
    // setup.
    let sample_id = engine.add_sample(Arc::new(SampleData::from_mono(pcm, SAMPLE_RATE as u32)));
    engine.set_active_sample(sample_id);
    engine.drum_mode_mut().set_pad_choke_group(0, 1);

    // Each mode must actually reach a voice, or the guard covers three
    // early returns. Checked before the guarded region so the assertions
    // themselves cannot allocate inside it.
    for (mode, note) in [
        (CrumbsMode::Quick, 60_u8),
        (CrumbsMode::Drum, 36),
        (CrumbsMode::Slice, 37),
    ] {
        let mut probe = CrumbsEngine::new(SAMPLE_RATE);
        let probe_id = probe.add_sample(Arc::new(SampleData::from_mono(
            vec![0.5_f32; frames],
            SAMPLE_RATE as u32,
        )));
        probe.set_active_sample(probe_id);
        probe.handle_command(CrumbsCommand::SetMode(mode));
        probe.handle_command(CrumbsCommand::NoteOn {
            note,
            velocity: 100,
        });
        let mut left = vec![0.0_f32; BLOCK];
        let mut right = vec![0.0_f32; BLOCK];
        probe.process_block(&mut left, &mut right);
        assert!(
            peak(&left) > 1e-6,
            "{mode:?} produced silence for note {note}, so the guarded region \
             below would cover a note that never triggered a voice"
        );
    }

    assert_no_alloc(|| {
        // More notes than the 128-voice pool holds, so voice stealing and the
        // choke pass are inside the guard as well as the mapping.
        // `SetActiveSample` is in the loop because selecting a sample
        // looks the frame count up in the pool and feeds both mode defaults.
        for round in 0..200_u8 {
            engine.handle_command(CrumbsCommand::SetActiveSample(sample_id));
            engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Quick));
            engine.handle_command(CrumbsCommand::NoteOn {
                note: 48 + (round % 24),
                velocity: 100,
            });
            engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Drum));
            engine.handle_command(CrumbsCommand::NoteOn {
                note: 36,
                velocity: 100,
            });
            engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Slice));
            engine.handle_command(CrumbsCommand::NoteOn {
                note: 37,
                velocity: 100,
            });
        }
    });

    // The guarded loop must have left voices sounding. Without this, a
    // `note_on` that returned early in every mode would be trivially
    // allocation-free and the guard would cover nothing.
    let mut left = vec![0.0_f32; BLOCK];
    let mut right = vec![0.0_f32; BLOCK];
    engine.process_block(&mut left, &mut right);
    assert!(
        peak(&left) > 1e-6,
        "the guarded note_on loop left no voice sounding, so it never reached \
         the voice path it claims to guard"
    );
}

#[test]
fn crumbs_pad_audition_attack_and_release_do_not_allocate() {
    use std::sync::Arc;

    use daw_dsp::crumbs::engine::CrumbsEngine;
    use daw_dsp::crumbs::sample::SampleData;
    use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsMode};

    let mut engine = CrumbsEngine::new(SAMPLE_RATE);
    let sample = Arc::new(SampleData::from_mono(
        vec![0.5_f32; 8 * BLOCK],
        SAMPLE_RATE as u32,
    ));
    let sample_id = engine.add_sample(sample);
    engine.set_active_sample(sample_id);
    engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Drum));

    let mut attack_left = [0.0_f32; BLOCK];
    let mut release_left = [0.0_f32; 2 * BLOCK];
    let mut settled_left = [0.0_f32; BLOCK];
    let mut right = [0.0_f32; 2 * BLOCK];
    assert_no_alloc(|| {
        engine.handle_command(CrumbsCommand::PadAuditionOn {
            note: 36,
            velocity: 127,
            audition_id: 1,
        });
        engine.process_block(&mut attack_left, &mut right[..BLOCK]);
        engine.handle_command(CrumbsCommand::PadAuditionOff { audition_id: 1 });
        right.fill(0.0);
        engine.process_block(&mut release_left, &mut right);
        right.fill(0.0);
        engine.process_block(&mut settled_left, &mut right[..BLOCK]);
    });

    assert!(peak(&attack_left) > 0.3, "guarded audition never sounded");
    assert!(peak(&release_left) > 0.3, "guarded de-click never sounded");
    assert_eq!(peak(&settled_left), 0.0, "guarded audition did not release");
}

/// `CrumbsCommand::AddSample` is drained inside the process callback — the
/// native host pops its command ring there, and the worklet dispatches port
/// messages on the render thread — so filing a sample in the pool is an
/// audio-thread operation whatever its name suggests.
///
/// Nothing else guards it: every other crumbs test in this file pools its
/// samples *before* arming the interceptor, which is exactly the shape that
/// would hide an allocation in a "management thread" path that the audio thread
/// reaches on every sample load.
///
/// The `Arc`s and their PCM are built outside the guard, because that half is
/// genuinely the sender's work: the command carries a pointer, and the audio
/// thread only files it. Ids are fresh, as the command side's monotonic
/// counter guarantees, so no slot is overwritten and nothing is dropped inside
/// the guarded region either.
#[test]
fn crumbs_add_sample_command_does_not_allocate() {
    use std::sync::Arc;

    use daw_dsp::crumbs::engine::CrumbsEngine;
    use daw_dsp::crumbs::sample::SampleData;
    use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsMode};

    const STAGED: usize = 8;

    let frames = 4_800_usize;
    let pcm: Vec<f32> = (0..frames)
        .map(|i| (i as f32 / SAMPLE_RATE * 220.0 * std::f32::consts::TAU).sin() * 0.8)
        .collect();

    let mut engine = CrumbsEngine::new(SAMPLE_RATE);
    engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Quick));

    let staged: Vec<Arc<SampleData>> = (0..STAGED)
        .map(|_| Arc::new(SampleData::from_mono(pcm.clone(), SAMPLE_RATE as u32)))
        .collect();
    let mut left = vec![0.0_f32; BLOCK];
    let mut right = vec![0.0_f32; BLOCK];

    assert_no_alloc(|| {
        for (id, sample) in staged.iter().enumerate() {
            engine.handle_command(CrumbsCommand::AddSample {
                id: id as u32,
                data: Arc::clone(sample),
            });
            engine.handle_command(CrumbsCommand::SetActiveSample(id as u32));
            engine.handle_command(CrumbsCommand::NoteOn {
                note: 60,
                velocity: 100,
            });
            engine.process_block(&mut left, &mut right);
        }
    });

    // The guarded loop must have actually filed the samples and played them,
    // or a `set` that silently dropped every write would be trivially
    // allocation-free.
    assert_eq!(
        engine.sample_pool().count(),
        STAGED,
        "the guarded AddSample commands did not reach the pool, so the guard covered a no-op"
    );
    assert!(
        peak(&left) > 1e-6,
        "the guarded region rendered silence, so the samples it filed never reached a voice"
    );
}

#[test]
fn crumbs_process_does_not_allocate_with_a_sample_playing() {
    use daw_dsp::crumbs::CrumbsInstance;

    let mut instance = CrumbsInstance::new(SAMPLE_RATE);

    // An empty pool makes `note_on` return before allocating a voice, so the
    // guard has to run against a loaded, selected sample or it covers nothing.
    let frame_count = 4_800_usize;
    let pcm: Vec<f32> = (0..frame_count)
        .map(|i| (i as f32 / SAMPLE_RATE * 220.0 * std::f32::consts::TAU).sin() * 0.8)
        .collect();
    let sample_id = instance.add_sample(pcm, 1, SAMPLE_RATE as u32);
    instance.set_active_sample(sample_id);
    // Forward looping so the voice is still sounding at the end of the guarded
    // region rather than having run off the end of a 100 ms sample.
    instance.set_param("loopMode", 1.0);
    // Engage the filter as well: it is bypassed at the shipped 20 kHz default,
    // so leaving it there would exclude the SVF from the guarded path.
    //
    // `filterResonance` is in Q; 8.3 is above the knob's 0.5 floor, so the
    // filter is engaged rather than pinned to its least resonant setting.
    instance.set_param("filterCutoff", 2_000.0);
    instance.set_param("filterResonance", 8.3);

    instance.note_on(60, 100);
    instance.note_on(67, 90);

    // SAFETY: `process` returns the start of `CrumbsInstance`'s output buffer,
    // allocated at `2 * MAX_BLOCK_SIZE` (8192) samples in `new` and never
    // resized; its left half is 4096 samples, so `BLOCK` (128) is in bounds,
    // and nothing touches the instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "crumbs");

    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the start of `CrumbsInstance`'s output buffer,
    // allocated at `2 * MAX_BLOCK_SIZE` (8192) samples in `new` and never
    // resized; its left half is 4096 samples, so `BLOCK` (128) is in bounds,
    // and nothing touches the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "crumbs");
    assert!(
        peak(&out) > 1e-6,
        "crumbs produced silence with two notes held, so the guarded region \
         did not exercise the sampler voice path"
    );
}

/// The voice-stealing path, held open deliberately.
///
/// Neither existing crumbs guard reaches it, which was checked rather than
/// assumed — a `Vec::with_capacity` planted in the tail render branch left both
/// of them passing:
///
/// - `crumbs_process_does_not_allocate_with_a_sample_playing` holds two notes
///   against a 128-slot pool, so nothing is ever stolen and no fade is ever
///   rendered;
/// - `crumbs_note_on_does_not_allocate_in_any_mode` does saturate the pool and
///   does cover the swap into a fade slot, but every one of its
///   `process_block` calls is *outside* the guarded region, so the rendering
///   half of the steal path is not in it.
///
/// This one saturates the pool by construction and asserts it *is* saturated
/// before the interceptor arms, so it cannot go blind if the note mapping or
/// the envelope defaults change. It then steals and renders inside the same
/// guarded region, and the closing burst starts more fades than there are slots
/// within one 3 ms fade so the slot-recycling branch is covered too.
#[test]
fn crumbs_voice_stealing_does_not_allocate() {
    use daw_dsp::crumbs::CrumbsInstance;

    let mut instance = CrumbsInstance::new(SAMPLE_RATE);

    let frame_count = 4_800_usize;
    let pcm: Vec<f32> = (0..frame_count)
        .map(|i| (i as f32 / SAMPLE_RATE * 220.0 * std::f32::consts::TAU).sin() * 0.8)
        .collect();
    let sample_id = instance.add_sample(pcm, 1, SAMPLE_RATE as u32);
    instance.set_active_sample(sample_id);
    // Forward looping so no voice runs off the end of a 100 ms sample and
    // quietly frees the slot the next note would otherwise steal.
    instance.set_param("loopMode", 1.0);
    // Long release so a stolen note's replacement stays in the pool: a voice
    // that retired between rounds would be a fill, not a steal.
    instance.set_param("release", 2.0);
    // Everything a steal touches, driven *off* its default.
    //
    // A steal hands the incoming note a voice that came fresh out of the pool
    // and `trigger` reconfigures it, so anything that sizes per-voice storage
    // from a parameter would allocate right there — and only at a value where
    // the setter has real work to do. A guard at the default sees the early
    // return and misses it.
    //
    // Crumbs has no such parameter today — `CrumbsVoice` owns no heap storage
    // at all, which `crumbs::engine`'s `needs_drop` assertion enforces at
    // compile time — so this is defence in depth rather than the load-bearing
    // check. It still costs nothing to steal with the filter engaged, the
    // envelope shaped and eight stacked voices per note-on instead of one.
    //
    // `filterResonance` is in Q; 8.3 is above the knob's 0.5 floor.
    instance.set_param("filterCutoff", 2_000.0);
    instance.set_param("filterResonance", 8.3);
    instance.set_param("attack", 0.05);
    instance.set_param("hold", 0.02);
    instance.set_param("decay", 0.3);
    instance.set_param("sustain", 0.6);
    instance.set_param("loopCrossfade", 512.0);
    instance.set_param("stackCount", 8.0);
    instance.set_param("detuneSpread", 25.0);
    instance.set_param("stackSpread", 0.8);

    // Saturate the 128-slot pool outside the guard, so every guarded note-on is
    // a steal rather than a fill. Sixteen notes at a stack of eight fill it
    // exactly: one more note-on here would steal *before* the interceptor arms
    // and leave fades outstanding, which the occupancy assertion below would
    // then read as an over-full pool.
    for step in 0..16_u8 {
        instance.note_on(step * 7, 100);
    }
    // SAFETY: `process` returns the start of `CrumbsInstance`'s output buffer,
    // allocated at `2 * MAX_BLOCK_SIZE` (8192) samples in `new` and never
    // resized; its left half is 4096 samples, so `BLOCK` (128) is in bounds,
    // and nothing touches the instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "crumbs steal");
    assert_eq!(
        instance.active_voices(),
        128,
        "the pool is not full, so the guarded blocks would allocate free slots \
         instead of stealing"
    );

    let mut note = 0_u8;
    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            for _ in 0..8 {
                instance.note_on(note, 100);
                note = note.wrapping_add(7);
            }
            instance.process(BLOCK as u32);
        }
        // 200 steals with nothing rendered in between: all 128 fade slots are
        // in flight before the first of them has decayed, which is the only way
        // to reach the recycle branch.
        for _ in 0..200 {
            instance.note_on(note, 100);
            note = note.wrapping_add(7);
        }
        instance.process(BLOCK as u32);
    });

    // SAFETY: `process` returns the start of `CrumbsInstance`'s output buffer,
    // allocated at `2 * MAX_BLOCK_SIZE` (8192) samples in `new` and never
    // resized; its left half is 4096 samples, so `BLOCK` (128) is in bounds,
    // and nothing touches the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "crumbs steal");
    assert!(
        peak(&out) > 1e-6,
        "crumbs produced silence under sustained stealing, so the guarded \
         region did not exercise the steal path"
    );
}

#[test]
fn crumbs_resampling_budget_bounds_max_pitch_process_without_allocating() {
    use daw_dsp::crumbs::CrumbsInstance;

    let mut instance = CrumbsInstance::new(SAMPLE_RATE);
    let frame_count = 4_800_usize;
    let pcm: Vec<f32> = (0..frame_count)
        .map(|i| (i as f32 / SAMPLE_RATE * 220.0 * std::f32::consts::TAU).sin() * 0.8)
        .collect();
    let sample_id = instance.add_sample(pcm, 1, SAMPLE_RATE as u32);
    instance.set_active_sample(sample_id);
    instance.set_param("loopMode", 1.0);
    instance.set_param("loopEnd", frame_count as f32);
    instance.set_param("stackCount", 8.0);
    instance.set_param("tune", 24.0);

    for _ in 0..16 {
        instance.note_on(127, 100);
    }
    instance.process(BLOCK as u32);
    assert_eq!(instance.active_voices(), 24);

    instance.all_sound_off();
    for _ in 0..16 {
        instance.note_on(127, 100);
    }

    let mut output_ptr = std::ptr::null();
    assert_no_alloc(|| {
        output_ptr = instance.process(BLOCK as u32);
    });
    // SAFETY: `output_ptr` is the start of `CrumbsInstance`'s output buffer
    // returned by `process` above, allocated at `2 * MAX_BLOCK_SIZE` (8192)
    // samples in `new` and never resized; its left half is 4096 samples, so
    // `BLOCK` (128) is in bounds, and `instance` was not touched since.
    let output = unsafe { read_output(output_ptr, BLOCK) };
    assert_all_finite(&output, "crumbs max-pitch full pool");
    assert_eq!(instance.active_voices(), 24);
    assert!(peak(&output) > 1.0e-6);
}

/// Crust drives more stages per sample than any other effect here — five band
/// limiters, an oversampled saturator, the LR-4 splitter, dither and the full
/// EBU R 128 meter set — and each of them owns a buffer sized at construction.
/// The band count, the oversampling factor and the look-ahead are all runtime
/// switches, so this drives the *widest* configuration: anything that sized a
/// buffer from a parameter rather than from its maximum would grow it here.
#[test]
fn crust_process_does_not_allocate_while_limiting() {
    use daw_dsp::crust::CrustInstance;

    let mut instance = CrustInstance::new(SAMPLE_RATE);
    instance.set_param("gain", 12.0);
    instance.set_param("ceiling", -1.0);
    instance.set_param("lookahead", 5.0);
    instance.set_param("true_peak", 1.0);
    instance.set_param("multi_band", 2.0);
    instance.set_param("stereo_mode", 1.0);
    instance.set_param("sat_enabled", 1.0);
    instance.set_param("sat_algorithm", 2.0);
    instance.set_param("sat_drive", 9.0);
    instance.set_param("sat_mix", 60.0);
    instance.set_param("oversampling", 32.0);
    instance.set_param("sc_hpf_enabled", 1.0);
    instance.set_param("dither", 3.0);
    instance.set_param("output_bit_depth", 16.0);

    // SAFETY: both pointers are `CrustInstance`'s input buffers, which
    // `CrustInstance::new` allocates at 4096 samples and nothing resizes;
    // `BLOCK` (128) is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            0,
        );
    }
    // SAFETY: `process` returns the output-left buffer, allocated at 4096
    // samples in `CrustInstance::new` and never resized; `BLOCK` (128) is
    // within it and nothing touches the instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "crust");

    assert_no_alloc(|| {
        instance.set_param("reset_loudness", 1.0);
        for block in 0..GUARDED_BLOCKS {
            // SAFETY: input buffers are 4096 samples (`CrustInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the 4096-sample output-left buffer
    // (`CrustInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "crust");
    assert!(
        peak(&out) > 1e-4,
        "crust fell silent, so the guarded region did not exercise the limiter"
    );
    assert!(
        instance.get_gr_db() < -0.5,
        "crust applied {:.2} dB of gain reduction, so the guarded region ran a \
         limiter that was never limiting",
        instance.get_gr_db()
    );
}

#[test]
fn crust_scheduled_mix_process_does_not_allocate() {
    use daw_dsp::crust::CrustInstance;
    let mut instance = CrustInstance::new(SAMPLE_RATE);
    instance.set_param("sat_enabled", 1.0);
    instance.set_param("sat_drive", 12.0);
    instance.set_param("sat_mix", 50.0);
    // SAFETY: the input pointers each reference 4096 frames; BLOCK is 128.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            0,
        );
    }
    // SAFETY: the mix pointer references 4096 frames; BLOCK is 128, and
    // the resulting slice is used before the instance is accessed again.
    unsafe {
        std::slice::from_raw_parts_mut(instance.get_sat_mix_automation_ptr(), BLOCK).fill(50.0);
    }
    instance.process_with_sat_mix_automation(BLOCK as u32, 0);
    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            instance.process_with_sat_mix_automation(BLOCK as u32, 0);
        }
    });
    // SAFETY: the returned output has 4096 frames and is not mutated while read.
    let out = unsafe {
        read_output(
            instance.process_with_sat_mix_automation(BLOCK as u32, 0),
            BLOCK,
        )
    };
    assert_all_finite(&out, "crust scheduled mix");
    assert!(
        peak(&out) > 1e-4,
        "scheduled processing must exercise audio"
    );
}

#[test]
fn fermenter_process_does_not_allocate_with_voices_sounding() {
    use daw_dsp::fermenter::FermenterInstance;

    let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
    instance.set_param("filter_model", 4.0);
    instance.set_param("cutoff", 1_500.0);
    instance.set_param("resonance", 4.0);
    instance.set_param("filter_drive", 2.0);
    instance.set_param("unison_spread", 0.3);
    instance.set_param("noise_level", 0.1);
    for note in [48_u8, 55, 60, 64] {
        instance.note_on(note, 100);
    }

    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "fermenter");

    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "fermenter");
    assert!(
        peak(&out) > 1e-4,
        "fermenter produced silence with four voices held, so the guarded \
         region did not exercise the synth"
    );
}

#[test]
fn fermenter_karplus_glide_does_not_allocate_while_sounding() {
    use daw_dsp::fermenter::FermenterInstance;

    let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
    instance.set_param("engine", 3.0);
    instance.set_param("ks_brightness", 0.8);
    instance.set_param("ks_damping", 0.5);
    instance.set_param("portamento_mode", 0.0);
    instance.set_param("portamento", 0.0);
    instance.note_on(48, 127);
    instance.process(BLOCK as u32);
    instance.note_off(48);
    for _ in 0..64 {
        instance.process(BLOCK as u32);
    }
    instance.set_param("portamento", 2.0);
    instance.note_on(72, 127);

    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "fermenter Karplus glide");
    assert!(
        peak(&out) > 1e-4,
        "Karplus glide fell silent, so the guarded region did not exercise the moving delay"
    );
}

/// The scheduled-note path: events are drained into a per-block list and the
/// render splits at each offset. Draining into a list is exactly where a `Vec`
/// creeps back in, so the guard covers the pushes *and* the split render — the
/// block above only covers `process` with an empty list.
#[test]
fn fermenter_scheduled_note_offsets_do_not_allocate() {
    use daw_dsp::fermenter::FermenterInstance;

    let mut instance = FermenterInstance::new(SAMPLE_RATE, 8);
    instance.set_param("cutoff", 4_000.0);
    instance.set_param("resonance", 0.4);
    instance.set_param("noise_level", 0.1);
    instance.set_param("layer_level", 0.75);
    instance.set_param("layer_pan", 0.4);

    // Warm up outside the guard so wavetable/voice-pool lazy work, if any,
    // happens before the interceptor is armed.
    instance.push_note_on(60, 100, 0, 37);
    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "fermenter scheduled");

    assert_no_alloc(|| {
        for block in 0..GUARDED_BLOCKS {
            let note = 48 + (block % 12) as u8;
            for offset in 0..BLOCK {
                if offset == 0 {
                    assert!(instance.push_note_off(note, 0));
                    assert!(instance.push_note_on(note, 100, 0, 0));
                } else {
                    assert!(instance.push_note_expression(note, 0, 1.5, 0.5, 0.25, offset as u32));
                    assert!(instance.push_note_off(1, offset as u32));
                }
            }
            assert!(!instance.push_note_on(60, 1, 0, (BLOCK - 1) as u32));

            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "fermenter scheduled");
    assert!(
        peak(&out) > 1e-4,
        "fermenter produced silence under scheduled notes, so the guarded \
         region did not exercise the split render"
    );
}

/// The voice-stealing path, held open deliberately.
///
/// `fermenter_process_does_not_allocate_with_voices_sounding` never reaches it:
/// `FermenterInstance::note_on` applies immediately, so its four notes are
/// allocated on the caller's thread before the interceptor is armed. The
/// worklet does not work that way — it queues note-ons and `process` applies
/// them, so the pool saturates and steals *inside* the render callback, where a
/// steal swaps the displaced voice into a preallocated crossfade slot.
///
/// `fermenter_scheduled_note_offsets_do_not_allocate` does reach it, but only
/// by accident: its release tails pile up under the default release time until
/// the pool happens to fill. Shorten that release, or change which notes it
/// cycles, and the steal path silently stops being covered while the test keeps
/// passing. This one saturates the pool by construction and asserts it *is*
/// saturated before the interceptor arms, so it cannot go blind the same way.
/// Eight steals per block also exhausts all 16 crossfade slots well inside the
/// first 10 ms fade, covering the slot-recycling branch.
///
/// Unison is set above 1 deliberately: a steal hands the incoming note a
/// `Voice` whose `UnisonOsc` starts with one voice, and `note_on` then calls
/// `set_unison(count, ..)` on it. `UnisonOsc::new` reserves capacity for the
/// whole accepted 1–16 range, so `set_voices` resizes within existing storage;
/// this guard pins that resize as allocation-free.
#[test]
fn fermenter_voice_stealing_does_not_allocate() {
    use daw_dsp::fermenter::FermenterInstance;

    let mut instance = FermenterInstance::new(SAMPLE_RATE, 16);
    instance.set_param("cutoff", 4_000.0);
    instance.set_param("resonance", 0.4);
    instance.set_param("amp_sustain", 1.0);
    instance.set_param("amp_release", 2.0);
    instance.set_param("unison_voices", 8.0);
    // Glide armed, so the guarded note-ons take the portamento branch. At the
    // default 0 this test never enters it; the glide path — which reads the
    // synth-level last-played pitch and seeds each stolen voice from it — would
    // stay outside the allocation interceptor.
    instance.set_param("portamento", 3.0);

    // Saturate the 16-slot pool outside the guard, so every guarded note-on is
    // a steal rather than a fill.
    for note in 36_u8..52 {
        instance.note_on(note, 100);
    }
    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "fermenter steal");
    assert_eq!(
        instance.active_voices(),
        16,
        "the pool is not full, so the guarded blocks would allocate free slots \
         instead of stealing"
    );

    let mut note = 52_u8;
    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            for slot in 0..8_u32 {
                assert!(instance.push_note_on(note, 100, 0, slot * 16));
                note = if note >= 96 { 52 } else { note + 1 };
            }
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "fermenter steal");
    assert!(
        peak(&out) > 1e-4,
        "fermenter produced silence under sustained stealing, so the guarded \
         region did not exercise the steal path"
    );
}

/// Raising the unison count while voices sound.
///
/// Automating or sweeping `unison_voices` reaches `UnisonOsc::set_voices` for
/// every sounding voice, and a `Vec` sized for the count it happens to hold has
/// to grow every time the knob goes up. Reserving the full `clamp(1, 16)` range
/// at construction closes that path, so it is pinned here rather than left to
/// be rediscovered.
#[test]
fn fermenter_unison_sweep_does_not_allocate() {
    use daw_dsp::fermenter::FermenterInstance;

    let mut instance = FermenterInstance::new(SAMPLE_RATE, 16);
    instance.set_param("amp_sustain", 1.0);
    instance.set_param("amp_release", 2.0);
    instance.set_param("unison_voices", 1.0);

    for note in 48_u8..56 {
        instance.note_on(note, 100);
    }
    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "fermenter unison sweep");

    assert_no_alloc(|| {
        for block in 0..GUARDED_BLOCKS {
            // Walk the whole accepted range, up and back down, so both the
            // growing and the already-large cases are covered.
            let count = 1 + (block % 16);
            instance.set_param("unison_voices", count as f32);
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new` and
    // never resized, which equals `BLOCK`; nothing touches the instance until
    // the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "fermenter unison sweep");
    assert!(
        peak(&out) > 1e-4,
        "fermenter produced silence under a unison sweep, so the guarded region \
         did not exercise the resize path"
    );
}

#[test]
fn fermenter_stereo_unison_and_granular_filtering_do_not_allocate() {
    use daw_dsp::fermenter::FermenterInstance;

    let mut unison = FermenterInstance::new(SAMPLE_RATE, 8);
    unison.set_param("unison_voices", 7.0);
    unison.set_param("unison_detune", 20.0);
    unison.set_param("unison_spread", 1.0);
    unison.set_param("cutoff", 400.0);
    unison.set_param("filter_drive", 1.5);
    unison.set_param("voice_drive", 0.5);
    unison.set_param("reverb_mix", 0.0);
    unison.note_on(45, 100);

    let mut granular = FermenterInstance::new(SAMPLE_RATE, 8);
    granular.set_param("engine", 4.0);
    granular.set_param("grain_pan_spread", 1.0);
    granular.set_param("cutoff", 400.0);
    granular.set_param("filter_drive", 1.5);
    granular.set_param("voice_drive", 0.5);
    granular.set_param("reverb_mix", 0.0);
    granular.note_on(60, 100);

    for _ in 0..511 {
        unison.process(BLOCK as u32);
        granular.process(BLOCK as u32);
    }
    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new`
    // and never resized, which equals `BLOCK`; nothing touches the instance
    // until the read finishes.
    let warmup_unison = unsafe { read_output(unison.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup_unison, "fermenter stereo unison");
    // SAFETY: `process` returns `left_buf`, allocated at
    // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new`
    // and never resized, which equals `BLOCK`; nothing touches the instance
    // until the read finishes.
    let warmup_granular = unsafe { read_output(granular.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup_granular, "fermenter stereo granular");

    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            unison.process(BLOCK as u32);
            granular.process(BLOCK as u32);
        }
    });

    for (label, instance) in [("unison", &mut unison), ("granular", &mut granular)] {
        // SAFETY: `process` returns `left_buf`, allocated at
        // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new`
        // and never resized, which equals `BLOCK`; nothing touches the instance
        // until the read finishes.
        let left = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        // SAFETY: `get_right_ptr` returns `right_buf`, allocated at
        // `FERMENTER_BLOCK_FRAMES` (128) samples in `FermenterInstance::new`
        // and never resized, which equals `BLOCK`; `process` just filled it and
        // nothing touches the instance until the read finishes.
        let right = unsafe { read_output(instance.get_right_ptr(), BLOCK) };

        assert_all_finite(&left, &format!("fermenter stereo {label} left"));
        assert_all_finite(&right, &format!("fermenter stereo {label} right"));
        assert!(
            peak(&left) > 1e-4 && peak(&right) > 1e-4,
            "fermenter stereo {label} fell silent, so the guarded region did \
             not exercise dual-channel filtering"
        );
        let stereo_diff = left
            .iter()
            .zip(right.iter())
            .fold(0.0_f32, |acc, (l, r)| acc.max((l - r).abs()));
        assert!(
            stereo_diff > 1e-4,
            "fermenter stereo {label} collapsed to mono (peak |L-R|={stereo_diff:.6})"
        );
    }
}

#[test]
fn gluten_process_does_not_allocate_while_compressing() {
    use daw_dsp::gluten::GlutenInstance;

    let mut instance = GlutenInstance::new(SAMPLE_RATE);
    instance.set_param("threshold", -24.0);
    instance.set_param("ratio", 8.0);
    instance.set_param("attack", 5.0);
    instance.set_param("release", 100.0);
    instance.set_param("makeup", 3.0);
    instance.set_param("sc_hpf_enabled", 1.0);
    instance.set_param("sc_lpf_enabled", 1.0);
    instance.set_param("sc_eq_enabled", 1.0);
    instance.set_param("sc_eq_gain", 6.0);
    instance.set_param("thrust", 2.0);

    // SAFETY: both pointers are `GlutenInstance`'s input buffers, which
    // `GlutenInstance::new` allocates at 4096 samples and nothing resizes;
    // `BLOCK` (128) is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            0,
        );
    }
    // SAFETY: `process` returns the output-left buffer, allocated at 4096
    // samples in `GlutenInstance::new` and never resized; `BLOCK` (128) is
    // within it and nothing touches the instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "gluten");

    assert_no_alloc(|| {
        for block in 0..GUARDED_BLOCKS {
            // SAFETY: input buffers are 4096 samples (`GlutenInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the 4096-sample output-left buffer
    // (`GlutenInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "gluten");
    assert!(
        peak(&out) > 1e-4,
        "gluten fell silent, so the guarded region did not exercise the compressor"
    );
}

/// Driven at a **non-default** stereo link on purpose, and across every
/// topology.
///
/// `stereo_link` defaults to 1, and at 1 the detector hands both channels the
/// same level and each topology takes a fast route that runs *one* gain path
/// and copies it — so the guard above, which sits at the default, never
/// executes the second channel's ballistics at all. The branch that only runs
/// below link 1 has two envelopes to keep, so it is the branch that needs the
/// allocation claim.
#[test]
fn gluten_process_does_not_allocate_with_an_unlinked_detector() {
    use daw_dsp::gluten::GlutenInstance;

    for topology in 0..4_u32 {
        let mut instance = GlutenInstance::new(SAMPLE_RATE);
        instance.set_param("topology", topology as f32);
        instance.set_param("threshold", -24.0);
        instance.set_param("ratio", 8.0);
        instance.set_param("attack", 5.0);
        instance.set_param("release", 100.0);
        instance.set_param("makeup", 3.0);
        // The two settings this guard exists for: an unlinked detector runs
        // both gain paths, and RMS detection runs both integrators.
        instance.set_param("stereo_link", 0.35);
        instance.set_param("detection", 0.0);

        // SAFETY: both pointers are `GlutenInstance`'s input buffers, which
        // `GlutenInstance::new` allocates at 4096 samples and nothing resizes;
        // `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                0,
            );
        }
        // SAFETY: `process` returns the output-left buffer, allocated at 4096
        // samples in `GlutenInstance::new` and never resized; `BLOCK` (128) is
        // within it and nothing touches the instance until the read finishes.
        let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        assert_all_finite(&warmup, "gluten unlinked");

        assert_no_alloc(|| {
            for block in 0..GUARDED_BLOCKS {
                // SAFETY: input buffers are 4096 samples (`GlutenInstance::new`),
                // never resized, and `BLOCK` (128) is within them.
                unsafe {
                    fill_input(
                        instance.get_input_left_ptr(),
                        instance.get_input_right_ptr(),
                        BLOCK,
                        block * BLOCK,
                    );
                }
                instance.process(BLOCK as u32);
            }
        });

        // SAFETY: `process` returns the 4096-sample output-left buffer
        // (`GlutenInstance::new`); `BLOCK` (128) is within it and nothing
        // touches the instance until the read finishes.
        let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        assert_all_finite(&out, "gluten unlinked");
        assert!(
            peak(&out) > 1e-4,
            "gluten topology {topology} fell silent, so the guarded region did not \
             exercise the unlinked detector"
        );
    }
}

/// Lookahead engaged on every topology, with a second stage behind it.
///
/// Lookahead off takes each topology's original detector route, so the guards
/// above never run the undelayed one that lookahead selects, nor the second
/// stage reading the first stage's output ahead of the delay.
#[test]
fn gluten_process_does_not_allocate_with_lookahead_on_every_topology() {
    use daw_dsp::gluten::GlutenInstance;

    for topology in 0..4_u32 {
        let mut instance = GlutenInstance::new(SAMPLE_RATE);
        instance.set_param("topology", topology as f32);
        instance.set_param("blend_topology", ((topology + 1) % 4) as f32);
        instance.set_param("blend_amount", 0.5);
        instance.set_param("threshold", -24.0);
        instance.set_param("ratio", 8.0);
        instance.set_param("lookahead", 5.0);

        // SAFETY: both pointers are `GlutenInstance`'s input buffers, which
        // `GlutenInstance::new` allocates at 4096 samples and nothing resizes;
        // `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                0,
            );
        }
        // SAFETY: `process` returns the output-left buffer, allocated at 4096
        // samples in `GlutenInstance::new` and never resized; `BLOCK` (128) is
        // within it and nothing touches the instance until the read finishes.
        let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        assert_all_finite(&warmup, "gluten lookahead");

        assert_no_alloc(|| {
            for block in 0..GUARDED_BLOCKS {
                // SAFETY: input buffers are 4096 samples (`GlutenInstance::new`),
                // never resized, and `BLOCK` (128) is within them.
                unsafe {
                    fill_input(
                        instance.get_input_left_ptr(),
                        instance.get_input_right_ptr(),
                        BLOCK,
                        (block + 1) * BLOCK,
                    );
                }
                instance.process(BLOCK as u32);
            }
        });

        // SAFETY: `process` returns the 4096-sample output-left buffer
        // (`GlutenInstance::new`); `BLOCK` (128) is within it and nothing
        // touches the instance until the read finishes.
        let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        assert_all_finite(&out, "gluten lookahead");
        assert!(
            peak(&out) > 1e-4,
            "gluten topology {topology} fell silent, so the guarded region did not \
             exercise the lookahead detector"
        );
        assert!(
            instance.get_gr_db() < -1.0,
            "gluten topology {topology} was not compressing, so the guarded region did \
             not exercise the lookahead detector"
        );
    }
}

/// Bypassed Gluten still meters the signal it passes through.
///
/// The guards above all run the compressor, so the early-return bypass branch
/// (and its gain-matched variant) was never inside `assert_no_alloc`. Bypass
/// reads the block to update its meters, so both branches carry the same
/// no-allocation claim.
#[test]
fn gluten_bypass_does_not_allocate() {
    use daw_dsp::gluten::GlutenInstance;

    let mut instance = GlutenInstance::new(SAMPLE_RATE);
    instance.set_param("threshold", -24.0);
    instance.set_param("ratio", 8.0);
    instance.set_param("attack", 5.0);
    instance.set_param("release", 100.0);
    instance.set_param("gain_match_bypass", 1.0);

    // A compressing block fills the loudness the gain-matched bypass reads, so
    // the compensation really applies inside the guard.
    for block in 0..2 {
        // SAFETY: both pointers are `GlutenInstance`'s input buffers, which
        // `GlutenInstance::new` allocates at 4096 samples and nothing resizes;
        // `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        // SAFETY: `process` returns the output-left buffer, allocated at 4096
        // samples in `GlutenInstance::new` and never resized; `BLOCK` (128) is
        // within it and nothing touches the instance until the read finishes.
        let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        assert_all_finite(&warmup, "gluten bypass warm-up");
    }
    assert!(
        instance.get_gr_db() < -1.0,
        "gluten did not compress before bypass, so gain-matched bypass has no loudness to match"
    );

    instance.set_param("bypass", 1.0);
    assert_no_alloc(|| {
        for block in 0..GUARDED_BLOCKS {
            // SAFETY: input buffers are 4096 samples (`GlutenInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    (block + 2) * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    instance.set_param("gain_match_bypass", 0.0);
    assert_no_alloc(|| {
        for block in 0..GUARDED_BLOCKS {
            // SAFETY: input buffers are 4096 samples (`GlutenInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    (block + 2 + GUARDED_BLOCKS) * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the 4096-sample output-left buffer
    // (`GlutenInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "gluten bypass");
    assert!(peak(&out) > 1e-4, "gluten bypass fell silent");
    assert_eq!(instance.get_gr_db(), 0.0, "gluten bypass reduction");
    assert!(
        instance.get_input_db() > -100.0,
        "gluten bypass does not meter the signal passing through"
    );
}

/// Driven at **non-default** calibration on purpose.
///
/// `cc_smoothing_ms` defaults to 0, and at 0 `advance_sustain_smoothing`
/// early-returns before it computes anything — the coefficient path this
/// guard exists to cover never runs, and neither does the damper retune it
/// feeds. A guard at that default would be green because the code under it
/// never executed.
///
/// So: a real smoothing constant, a calibrated lift point, one key released
/// under a moving pedal (a held key short-circuits `damper_bandwidth_for_key`
/// to 0 Hz and nothing downstream runs), and the pedal moved just before the
/// guard arms so the smoother is mid-travel across every guarded block and
/// `PianoVoice::set_extra_damping` keeps calling `reset_decay` inside it.
#[test]
fn grand_boule_process_does_not_allocate_with_notes_held() {
    use daw_dsp::grand_boule::GrandBouleInstance;

    let mut instance = GrandBouleInstance::new(SAMPLE_RATE, 0);
    instance.set_param("cc_smoothing_ms", 25.0);
    instance.set_param("sustain_threshold", 0.3);
    // Keep the new radiation smoother and non-default room response active in
    // the guarded region; a default Player/open setting is an identity path.
    instance.set_param("lid_position", 0.35);
    instance.set_param("mic_position", 2.0);
    instance.set_sustain(0.9);
    instance.note_on(48, 0.9);
    instance.note_on(60, 0.7);
    instance.note_on(67, 0.5);
    // Released under the pedal: pedal-sustained, so it keeps sounding and the
    // damper curve governs it rather than the held-key short circuit.
    instance.note_off(48);

    // SAFETY: `process` returns `left_buf`, allocated at
    // `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in `GrandBouleInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "grand_boule");

    // Pedal set moving right before the guard: the smoother spends the whole
    // guarded region converging, so the per-block coefficient and the damper
    // retune both run inside `assert_no_alloc` rather than settling first.
    instance.set_sustain(0.35);

    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in `GrandBouleInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "grand_boule");
    assert!(
        peak(&out) > 1e-6,
        "grand_boule produced silence with three notes held, so the guarded \
         region did not exercise the modal model"
    );
}

/// The offset-queued note path allocates nothing either.
///
/// `grand_boule_process_does_not_allocate_with_notes_held` covers the unsplit
/// render: it pushes nothing, so `process` takes the `event_count == 0` branch
/// and the segmented path never runs inside its guard. Here every guarded block
/// carries three notes at distinct offsets plus an expression, so the guard
/// wraps the `push_*` writes, the per-segment preamble, the split renders and
/// the once-per-block quiet accounting.
#[test]
fn grand_boule_process_with_pushed_notes_does_not_allocate() {
    use daw_dsp::grand_boule::GrandBouleInstance;

    let mut instance = GrandBouleInstance::new(SAMPLE_RATE, 0);
    instance.set_param("cc_smoothing_ms", 25.0);
    instance.set_param("sustain_threshold", 0.3);
    instance.set_param("lid_position", 0.35);
    instance.set_param("mic_position", 2.0);
    instance.set_sustain(0.9);
    instance.note_on(48, 0.9);

    // SAFETY: `process` returns `left_buf`, allocated at
    // `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in `GrandBouleInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "grand_boule");

    // Moving right before the guard, for the reason the held-notes guard above
    // gives: the smoother converges across the whole guarded region rather than
    // settling first.
    instance.set_sustain(0.35);

    assert_no_alloc(|| {
        for block in 0..GUARDED_BLOCKS {
            let note = 55 + (block % 5) as u8;
            instance.push_note_on(note, 0.8, 0, 17);
            instance.push_note_expression(note, 0, 0.25, 0.0, 0.0, 17);
            instance.push_note_on(note + 7, 0.6, 1, 64);
            instance.push_note_off(note, 111);
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in `GrandBouleInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "grand_boule");
    assert!(
        peak(&out) > 1e-6,
        "grand_boule produced silence after the guarded region, so the pushed \
         notes never reached the modal model"
    );
}

/// The offset-queued pedal path allocates nothing either.
///
/// Every guarded block carries a sustain, a sostenuto and an una corda push at
/// distinct offsets between two notes, so the guard wraps the pedal writes, the
/// sostenuto capture across the voice pool, the pedal-up release of the voices
/// the pedal held, and the split renders around them.
#[test]
fn grand_boule_process_with_pushed_pedals_does_not_allocate() {
    use daw_dsp::grand_boule::GrandBouleInstance;

    let mut instance = GrandBouleInstance::new(SAMPLE_RATE, 0);
    instance.set_param("cc_smoothing_ms", 25.0);
    instance.set_param("sustain_threshold", 0.3);
    instance.set_param("lid_position", 0.35);
    instance.set_param("mic_position", 2.0);
    instance.note_on(48, 0.9);

    // SAFETY: `process` returns `left_buf`, allocated at
    // `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in `GrandBouleInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "grand_boule");

    assert_no_alloc(|| {
        for block in 0..GUARDED_BLOCKS {
            let note = 55 + (block % 5) as u8;
            let engaged = block % 2 == 0;
            instance.push_note_on(note, 0.8, 0, 17);
            instance.push_sustain(if engaged { 1.0 } else { 0.0 }, 33);
            instance.push_sostenuto(engaged, 49);
            instance.push_una_corda(engaged, 65);
            instance.push_note_off(note, 111);
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in `GrandBouleInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "grand_boule");
    assert!(
        peak(&out) > 1e-6,
        "grand_boule produced silence after the guarded region, so the pushed \
         pedals never reached a sounding modal model"
    );
}

#[test]
fn grand_boule_fir_body_tail_and_control_updates_do_not_allocate() {
    use daw_dsp::grand_boule::GrandBouleInstance;

    let mut instance = GrandBouleInstance::new(SAMPLE_RATE, 4);
    instance.set_param("soundboard_send", 1.0);
    instance.set_param("soundboard_brightness", 0.2);
    instance.set_param("body_resonance", 1.0);
    instance.set_param("tone_color", 1.0);
    instance.note_on(48, 0.9);
    for _ in 0..16 {
        instance.process(BLOCK as u32);
    }
    instance.note_off(48);

    assert_no_alloc(|| {
        instance.set_param("soundboard_brightness", 0.8);
        instance.set_param("body_resonance", 0.7);
        instance.set_param("tone_color", -0.3);
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in `GrandBouleInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let output = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&output, "grand_boule FIR body tail");
    assert!(
        peak(&output) > 1e-7,
        "grand_boule FIR body tail was inactive during the allocation guard"
    );
}

#[test]
fn grand_boule_voice_steal_crossfade_does_not_allocate() {
    use daw_dsp::grand_boule::GrandBouleInstance;

    let mut instance = GrandBouleInstance::new(SAMPLE_RATE, 3);
    for note in [60, 64, 67] {
        instance.note_on(note, 0.8);
    }
    instance.process(BLOCK as u32);

    assert_no_alloc(|| {
        instance.note_on(65, 0.8);
        instance.process(BLOCK as u32);
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in `GrandBouleInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "grand_boule voice steal");
    assert!(
        peak(&out) > 1e-6,
        "grand_boule fell silent after the guarded voice-steal crossfade"
    );
}

#[test]
fn grand_boule_saturated_steal_tail_pool_does_not_allocate() {
    use daw_dsp::grand_boule::GrandBouleInstance;

    const VOICES: u8 = 64;
    let mut instance = GrandBouleInstance::new(SAMPLE_RATE, VOICES as u32);
    for channel in 0..VOICES {
        instance.note_on_with_channel(60, 0.8, channel);
    }

    let mut output = std::ptr::null();
    assert_no_alloc(|| {
        for channel in VOICES..(VOICES * 2) {
            instance.note_on_with_channel(60, 0.8, channel);
        }
        output = instance.process(BLOCK as u32);
    });

    // SAFETY: `output` is `left_buf` returned by `process` in the guarded
    // block above, allocated at `GRAND_BOULE_BLOCK_FRAMES` (4096) samples in
    // `GrandBouleInstance::new` and never resized; `BLOCK` (128) is within it
    // and `instance` was not touched since that call.
    let out = unsafe { read_output(output, BLOCK) };
    assert_all_finite(&out, "grand_boule saturated steal-tail pool");
    assert!(
        peak(&out) > 1e-6,
        "grand_boule fell silent while rendering the saturated steal-tail pool"
    );
}

#[test]
fn grinder_process_and_automated_process_do_not_allocate() {
    use daw_dsp::grinder::GrinderInstance;

    let mut instance = GrinderInstance::new(SAMPLE_RATE);
    instance.set_param("ampModel", 2.0);
    instance.set_param("gain", 0.75);
    instance.set_param("bass", 0.6);
    instance.set_param("mid", 0.4);
    instance.set_param("treble", 0.7);
    instance.set_param("masterVolume", 0.8);
    instance.set_param("fat", 1.0);
    instance.set_param("preOverdriveEnabled", 1.0);
    instance.set_param("preOverdriveDrive", 2.2);
    instance.set_param("preOverdriveTone", 4.6);
    instance.set_param("preOverdriveLevel", 5.6);

    // SAFETY: both pointers are `GrinderInstance`'s input buffers, which
    // `GrinderInstance::new` allocates at `MAX_GRINDER_BLOCK_SIZE` (2048)
    // samples and nothing resizes; `BLOCK` (128) is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            0,
        );
    }
    // SAFETY: `process` returns the output-left buffer (null only when the
    // request exceeds 2048, which `BLOCK` does not), allocated at
    // `MAX_GRINDER_BLOCK_SIZE` (2048) samples in `GrinderInstance::new` and
    // never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "grinder");

    assert_no_alloc(|| {
        instance.set_param("preOverdriveDrive", 4.1);
        for block in 0..GUARDED_BLOCKS {
            // SAFETY: input buffers are `MAX_GRINDER_BLOCK_SIZE` (2048) samples
            // (`GrinderInstance::new`), never resized, and `BLOCK` (128) is
            // within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
            instance.process_automated(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the output-left buffer (non-null for
    // `BLOCK` <= 2048), allocated at 2048 samples in `GrinderInstance::new`
    // and never resized; `BLOCK` (128) is within it and nothing touches the
    // instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "grinder");
    assert!(
        peak(&out) > 1e-4,
        "grinder fell silent, so the guarded region did not exercise the amp"
    );
}

#[test]
fn knead_process_does_not_allocate_while_shifting_pitch() {
    use daw_dsp::knead::KneadInstance;

    let mut instance = KneadInstance::new(SAMPLE_RATE);
    // PSOLA is a passthrough at 0 semitones; engage it so the guard covers the
    // analysis/overlap-add path rather than a copy.
    instance.set_shift_semitones(4.0);

    // PSOLA needs a full analysis frame (2048) buffered before it emits shifted
    // audio, so warm past that outside the guard.
    for block in 0..24 {
        // SAFETY: both pointers are `KneadInstance`'s in-place channel
        // buffers, which `KneadInstance::new` allocates at 4096 samples and
        // nothing resizes; `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        // SAFETY: `process` returns `left_buf`, allocated at 4096 samples in
        // `KneadInstance::new` and never resized; `BLOCK` (128) is within it
        // and nothing touches the instance until the read finishes.
        let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        assert_all_finite(&out, "knead");
    }

    assert_no_alloc(|| {
        for block in 24..(24 + GUARDED_BLOCKS) {
            // SAFETY: the channel buffers are 4096 samples
            // (`KneadInstance::new`), never resized, and `BLOCK` (128) is
            // within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the 4096-sample `left_buf`
    // (`KneadInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "knead");
    assert!(
        peak(&out) > 1e-4,
        "knead fell silent, so the guarded region did not exercise PSOLA"
    );
}

/// The guard above runs Knead in its *shipped default* configuration —
/// formant preservation on, retune speed 0 — and neither of the two branches
/// those controls open is reached there. `grain_rate != 1.0` is a separate
/// grain loop with a fractional source read, and a retune glide in flight is a
/// per-frame `exp()` plus a shift the analysis gate has to keep engaged after
/// the target has already left. Both are audio-thread code and both need their
/// own allocation guard, driven at a *non-default* value, with the shift target
/// stepping inside the guarded region so the glide is actively unwinding rather
/// than settled.
#[test]
fn knead_process_does_not_allocate_with_formant_tracking_and_a_glide_in_flight() {
    use daw_dsp::knead::KneadInstance;

    let mut instance = KneadInstance::new(SAMPLE_RATE);
    instance.set_formant_preserve(false);
    instance.set_retune_speed_ms(200.0);
    instance.set_shift_semitones(4.0);

    for block in 0..24 {
        // SAFETY: both pointers are `KneadInstance`'s in-place channel
        // buffers, which `KneadInstance::new` allocates at 4096 samples and
        // nothing resizes; `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        // SAFETY: `process` returns `left_buf`, allocated at 4096 samples in
        // `KneadInstance::new` and never resized; `BLOCK` (128) is within it
        // and nothing touches the instance until the read finishes.
        let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        assert_all_finite(&out, "knead formant/glide");
    }

    assert_no_alloc(|| {
        for block in 24..(24 + GUARDED_BLOCKS) {
            // Step the target mid-region, both directions, so the glide is
            // never settled while the guard is watching.
            if block == 30 {
                instance.set_shift_semitones(-3.0);
            }
            if block == 40 {
                instance.set_shift_semitones(7.0);
            }
            // SAFETY: the channel buffers are 4096 samples
            // (`KneadInstance::new`), never resized, and `BLOCK` (128) is
            // within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the 4096-sample `left_buf`
    // (`KneadInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "knead formant/glide");
    assert!(
        peak(&out) > 1e-4,
        "knead fell silent, so the guarded region did not exercise the formant-tracking grain"
    );
}

const LEVAIN_RT_FRAMES: u32 = 4_800;
const LEVAIN_RT_MICS: u32 = 2;

/// Stage one forward-looping sustain zone per mic position of a two-mic bank,
/// both on the same recording, so every guarded note plays both mic layers
/// through both per-mic signal chains.
fn stage_two_mic_levain_zones(instance: &mut daw_dsp::levain::LevainInstance, sample_id: u32) {
    let frame_count = LEVAIN_RT_FRAMES;
    for mic_id in 0..LEVAIN_RT_MICS as u8 {
        instance.add_zone(
            u32::from(mic_id),
            sample_id,
            0,
            69,
            0.0,
            0,
            127,
            0,
            127,
            0,
            1,
            mic_id,
            false,
            1, // loop_mode: forward, so a held note never runs out of sample
            0,
            frame_count,
            0,
            0.0,
            0.005,
            0.1,
            1.0,
            0.3,
        );
    }
}

fn levain_rt_sample() -> Vec<f32> {
    (0..LEVAIN_RT_FRAMES)
        .map(|i| (i as f32 / SAMPLE_RATE * 220.0 * std::f32::consts::TAU).sin() * 0.8)
        .collect()
}

/// Place the two mic positions apart, before the bank loads as hosts do: mic 0
/// hard left, so the right channel carries mic 1's channel alone.
fn spread_levain_mics(instance: &mut daw_dsp::levain::LevainInstance) {
    instance.set_param("mic_0_pan", -1.0);
    instance.set_param("mic_1_pan", 0.6);
    instance.set_param("mic_1_volume", 0.7);
}

#[test]
fn levain_process_does_not_allocate_with_notes_held() {
    use daw_dsp::levain::LevainInstance;

    let mut owner = LevainInstance::new(SAMPLE_RATE, 8);
    owner.begin_sample_bank("violin-1");

    // Publish one real looping bank, attach it to a second instance, then drop
    // the publisher. The guarded render therefore exercises the shared-bank
    // follower path and proves its Arc owns the PCM independently.
    let sample_id = owner
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut owner, sample_id);
    assert!(owner.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(owner.publish_sample_bank("levain-rt-shared-bank"));
    assert!(owner.commit_sample_bank());

    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    spread_levain_mics(&mut instance);
    instance.begin_sample_bank("violin-1");
    assert!(instance.attach_sample_bank("levain-rt-shared-bank"));
    stage_two_mic_levain_zones(&mut instance, sample_id);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(instance.commit_sample_bank());
    drop(owner);

    // Drive the macro-mapped Tone / Attack / Release slots off their centre
    // positions. Each is the identity at 0.5 — Tone takes its tilt section out
    // of the path entirely — so a guard run at defaults would never execute
    // them.
    instance.set_param("tone", 0.85);
    instance.set_param("attack", 0.2);
    instance.set_param("release", 0.9);

    instance.note_on(60, 100);
    instance.note_on(64, 90);

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "levain");

    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "levain");
    assert!(
        peak(&out) > 1e-6,
        "levain produced silence with two notes held, so the guarded region \
         did not exercise the sampler voice path"
    );
    // SAFETY: `get_right_ptr` is `right_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it, it was filled by the `process` call
    // above, and nothing has touched the instance since.
    let right = unsafe { read_output(instance.get_right_ptr(), BLOCK) };
    assert!(
        peak(&right) > 1e-6,
        "levain's right channel is silent, so the guarded region did not \
         exercise the right-panned mic channel"
    );
}

#[test]
fn levain_stereo_process_does_not_allocate_with_notes_held() {
    use daw_dsp::levain::LevainInstance;

    let mut stereo_pcm = Vec::with_capacity(LEVAIN_RT_FRAMES as usize * 2);
    for frame in 0..LEVAIN_RT_FRAMES {
        let t = frame as f32 / SAMPLE_RATE;
        stereo_pcm.push((t * 220.0 * std::f32::consts::TAU).sin() * 0.8);
        stereo_pcm.push((t * 330.0 * std::f32::consts::TAU).sin() * 0.8);
    }

    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    instance.begin_sample_bank("violin-1");
    let sample_id = instance
        .add_sample(stereo_pcm, LEVAIN_RT_FRAMES, 2, SAMPLE_RATE)
        .expect("stereo test sample should fit the bank");
    stage_two_mic_levain_zones(&mut instance, sample_id);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(instance.commit_sample_bank());

    instance.set_param("tone", 0.85);
    instance.set_param("attack", 0.2);
    instance.set_param("release", 0.9);
    instance.note_on_with_channel(60, 100, 2);
    instance.note_expression(60, 2, 0.0, 0.0, 0.7);

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "levain stereo");

    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let left = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    // SAFETY: `get_right_ptr` is `right_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it, it was filled by the `process` call
    // above, and nothing has touched the instance since.
    let right = unsafe { read_output(instance.get_right_ptr(), BLOCK) };

    assert_all_finite(&left, "levain stereo left");
    assert_all_finite(&right, "levain stereo right");
    assert!(
        peak(&left) > 1e-6,
        "levain stereo left channel fell silent during guarded render"
    );
    assert!(
        peak(&right) > 1e-6,
        "levain stereo right channel fell silent during guarded render"
    );
    let divergence = left
        .iter()
        .zip(right.iter())
        .fold(0.0_f32, |acc, (l, r)| acc.max((l - r).abs()));
    assert!(
        divergence > 1e-4,
        "levain stereo channels collapsed to identical output (max divergence {divergence:.3e})"
    );
}

#[test]
fn levain_render_spans_keep_both_channels_audible_without_allocating() {
    use daw_dsp::levain::LevainInstance;

    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    spread_levain_mics(&mut instance);
    instance.begin_sample_bank("violin-1");
    let sample_id = instance
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut instance, sample_id);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(instance.commit_sample_bank());

    instance.note_on_with_channel(60, 100, 3);
    instance.handle_cc(11, 23);
    let mut left = std::ptr::null();
    let first_span = 37;
    let final_span = BLOCK - first_span;
    assert_no_alloc(|| {
        for _ in 0..GUARDED_BLOCKS {
            assert!(instance.begin_render_quantum(BLOCK as u32));
            assert!(!instance.process_render_span(first_span as u32).is_null());
            instance.note_expression(60, 3, -2.0, 0.15, 0.2);
            instance.handle_cc(2, 48);
            instance.handle_cc(11, 45);
            left = instance.process_render_span(final_span as u32);
            assert!(!left.is_null());
        }
    });

    // SAFETY: The final successful span returned the instance-owned left
    // output pointer and initialized its first `final_span` samples. The
    // instance has not been mutated since.
    let left = unsafe { read_output(left, final_span) };
    // SAFETY: `get_right_ptr` returns the instance-owned right output pointer.
    // The final successful span initialized its first `final_span` samples,
    // and the instance has not been mutated since.
    let right = unsafe { read_output(instance.get_right_ptr(), final_span) };
    for channel in [&left, &right] {
        assert_all_finite(channel, "levain render spans");
        assert!(
            peak(channel) > 1e-6,
            "guarded span did not render a sounding voice"
        );
    }
}

/// Ensemble timing holds each fresh attack for its pitch's onset offset. The
/// offset is computed at note-on, which the worklet runs from its message drain
/// on the render thread, and counted down per frame inside `process`, so both
/// run inside the guard. Legato is off so every chord note is a fresh attack
/// rather than a glide of the voice before it.
#[test]
fn levain_ensemble_onsets_do_not_allocate() {
    use daw_dsp::levain::LevainInstance;

    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    spread_levain_mics(&mut instance);
    instance.begin_sample_bank("violin-1");
    let sample_id = instance
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut instance, sample_id);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(instance.commit_sample_bank());
    instance.set_param("legato_enabled", 0.0);
    instance.set_param("ensemble_timing", 1.0);

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "levain ensemble onsets");

    assert_no_alloc(|| {
        for note in [55_u8, 60, 64, 67] {
            instance.note_on(note, 100);
        }
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "levain ensemble onsets");
    assert!(
        peak(&out) > 1e-6,
        "levain fell silent after its delayed ensemble onsets, so the guarded \
         region did not exercise the held attacks it exists to cover"
    );
}

/// The guard above holds two notes for its whole run, so it never executes a
/// note-off or a slur — `LevainVoice::release` (and the `exit_loop` on every
/// stream of every mic layer) and `start_crossfade` (and its `SamplePlayback`
/// clones and `seek_to`) both sit outside it. In the worklet those run on the
/// audio thread like everything else, from the message drain inside `process`,
/// so they are under the same contract and need the same proof. Switching a
/// mic position off and back on mid-note resets that position's realism and
/// tone sections on the same thread, so it runs inside the guard too.
#[test]
fn levain_note_lifecycle_does_not_allocate_on_slurs_and_note_offs() {
    use daw_dsp::levain::LevainInstance;

    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    spread_levain_mics(&mut instance);
    instance.begin_sample_bank("violin-1");

    let sample_id = instance
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut instance, sample_id);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(instance.commit_sample_bank());
    instance.set_param("tone", 0.85);

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "levain note lifecycle");

    assert_no_alloc(|| {
        for _ in 0..64 {
            // A note, then a second note under it: a whole tone apart is
            // inside `MAX_LEGATO_INTERVAL` and no transition sample is
            // registered, so this takes the synthetic-glide branch and runs
            // `start_crossfade` -> `seek_to`.
            instance.note_on(60, 100);
            instance.process(BLOCK as u32);
            instance.set_param("mic_1_enabled", 0.0);
            instance.note_on(62, 100);
            instance.process(BLOCK as u32);
            instance.set_param("mic_1_enabled", 1.0);
            // Both note-offs run `release()` -> `exit_loop` on every stream
            // while the crossfade is still in flight.
            instance.note_off(62);
            instance.note_off(60);
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "levain note lifecycle");
    assert!(
        peak(&out) > 1e-6,
        "levain fell silent across the guarded lifecycle, so the guard did not \
         exercise the slur and release paths it exists to cover"
    );
    // SAFETY: `get_right_ptr` is `right_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it, it was filled by the `process` call
    // above, and nothing has touched the instance since.
    let right = unsafe { read_output(instance.get_right_ptr(), BLOCK) };
    assert!(
        peak(&right) > 1e-6,
        "levain's right channel is silent across the guarded lifecycle, so the \
         guard did not exercise the switched mic channel"
    );
}

#[test]
fn levain_sustain_lift_and_fallback_release_do_not_allocate() {
    use daw_dsp::levain::LevainInstance;

    // Part A: Sample-backed Levain (channel isolation, retrigger isolation,
    // deferred queue overflow > 128, release triggers, and staggered lift).
    let mut instance = LevainInstance::new(SAMPLE_RATE, 256);
    spread_levain_mics(&mut instance);
    instance.begin_sample_bank("violin-1");
    let sample_id = instance
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut instance, sample_id);
    for mic_id in 0..LEVAIN_RT_MICS as u8 {
        instance.add_zone(
            LEVAIN_RT_MICS + u32::from(mic_id),
            sample_id,
            0,
            69,
            0.0,
            0,
            127,
            0,
            127,
            0,
            1,
            mic_id,
            true,
            1,
            0,
            LEVAIN_RT_FRAMES,
            0,
            0.0,
            0.005,
            0.1,
            1.0,
            0.3,
        );
    }
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(instance.commit_sample_bank());
    instance.set_param("legato_enabled", 0.0);
    instance.handle_cc(1, 127);

    instance.note_on(60, 100);
    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "levain sustain lift sample warmup");
    assert!(
        peak(&warmup) > 1e-6,
        "levain sample warmup must sound before entering assert_no_alloc"
    );
    instance.note_off(60);

    assert_no_alloc(|| {
        instance.handle_cc(64, 127);
        instance.note_on_with_channel(60, 100, 0);
        instance.note_on_with_channel(60, 100, 1);
        instance.process(BLOCK as u32);
        instance.note_off_on_channel(60, 0);
        instance.note_off_on_channel(60, 1);

        for i in 0..140_u16 {
            let note = 24 + (i % 72) as u8;
            let channel = (i / 72) as u8;
            instance.note_on_with_channel(note, 90, channel);
            instance.note_off_on_channel(note, channel);
        }

        instance.note_on_with_channel(60, 110, 0);
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }

        instance.handle_cc(64, 0);
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf` (4096 samples); `BLOCK` (128) is
    // within it and nothing touches the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    // SAFETY: `get_right_ptr` is `right_buf` (4096 samples), filled by the
    // `process` call above.
    let right = unsafe { read_output(instance.get_right_ptr(), BLOCK) };
    assert_all_finite(&out, "levain sustain lift sample left");
    assert_all_finite(&right, "levain sustain lift sample right");
    assert!(
        peak(&out) > 1e-6 && peak(&right) > 1e-6,
        "retriggered sample voice must remain audible after deferred/staggered releases drain"
    );

    // Part B: Fallback-backed Levain (channel isolation, retrigger isolation,
    // pedal lift, and staggered release).
    let mut fallback = LevainInstance::new(SAMPLE_RATE, 16);
    fallback.clear_zones();
    fallback.handle_cc(64, 127);
    fallback.note_on_with_channel(60, 100, 0);
    fallback.note_on_with_channel(64, 100, 1);

    // SAFETY: `process` returns `left_buf` (4096 samples); `BLOCK` (128) is
    // within it and nothing touches the instance until the read finishes.
    let fb_warmup = unsafe { read_output(fallback.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&fb_warmup, "levain fallback sustain warmup");
    assert!(
        peak(&fb_warmup) > 1e-6,
        "levain fallback warmup must sound before entering assert_no_alloc"
    );

    assert_no_alloc(|| {
        fallback.note_off_on_channel(60, 0);
        fallback.note_off_on_channel(64, 1);
        fallback.note_on_with_channel(60, 100, 0);
        fallback.handle_cc(64, 0);
        for _ in 0..GUARDED_BLOCKS {
            fallback.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf` (4096 samples); `BLOCK` (128) is
    // within it and nothing touches the instance until the read finishes.
    let fb_sounding = unsafe { read_output(fallback.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&fb_sounding, "levain fallback sustain retrigger");
    assert!(
        peak(&fb_sounding) > 1e-6,
        "retriggered fallback voice must remain audible after pedal lift"
    );

    assert_no_alloc(|| {
        fallback.note_off_on_channel(60, 0);
        for _ in 0..GUARDED_BLOCKS {
            fallback.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns `left_buf` (4096 samples); `BLOCK` (128) is
    // within it and nothing touches the instance until the read finishes.
    let fb_tail = unsafe { read_output(fallback.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&fb_tail, "levain fallback sustain release tail");
}

/// Committing a staged bank runs in the worklet's message handler, on the
/// render thread. It must neither allocate nor free: the displaced bank moves
/// to the retired slot and `release_retired_bank` frees it later. The guard
/// aborts on a free as well as an allocation, so a commit that dropped the old
/// zone map, the old transition store or the old PCM pool fails here.
///
/// The staged bank carries more transitions than a fresh `Vec` holds without
/// regrowing, shares its PCM pool with a second instance as production
/// followers do, and replaces a bank that is sounding two held notes.
#[test]
fn levain_bank_commit_with_a_transition_does_not_allocate() {
    use daw_dsp::levain::LevainInstance;

    const TRANSITIONS: i8 = 6;

    let mut owner = LevainInstance::new(SAMPLE_RATE, 8);
    owner.begin_sample_bank("violin-1");
    let shared_sample = owner
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut owner, shared_sample);
    assert!(owner.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(owner.publish_sample_bank("levain-commit-guard-shared-bank"));
    assert!(owner.commit_sample_bank());

    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    spread_levain_mics(&mut instance);
    instance.begin_sample_bank("violin-1");
    let sounding_sample = instance
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut instance, sounding_sample);
    // The sounding bank owns a transition store with heap storage, so a commit
    // that dropped it would free here.
    instance.add_legato_transition(2, 0, 3, sounding_sample, 20.0, None);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(instance.commit_sample_bank());
    instance.note_on(60, 100);
    instance.note_on(64, 90);
    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized (a bank commit swaps tables, not the output buffers); `BLOCK`
    // (128) is within it and nothing touches the instance until the read
    // finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "levain bank commit");

    // The replacement is staged the way a follower stages one: its PCM is the
    // owner's published pool, its zones and transitions are its own.
    instance.begin_sample_bank("cello");
    assert!(instance.attach_sample_bank("levain-commit-guard-shared-bank"));
    stage_two_mic_levain_zones(&mut instance, shared_sample);
    for interval in 0..TRANSITIONS {
        instance.add_legato_transition(interval - 3, 0, 3, shared_sample, 20.0, None);
    }
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));

    let mut committed = false;
    assert_no_alloc(|| {
        committed = instance.commit_sample_bank();
    });

    assert!(committed, "the staged bank should have committed");
    assert!(
        instance.has_retired_bank(),
        "the displaced bank should wait in the retired slot, not be dropped by the commit"
    );
    instance.note_on(60, 100);
    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized (a bank commit swaps tables, not the output buffers); `BLOCK`
    // (128) is within it and nothing touches the instance until the read
    // finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "levain after bank commit");
    assert!(
        peak(&out) > 1e-6,
        "the committed bank is silent, so the commit did not install the staged zone map and PCM"
    );
    while !instance.release_retired_bank(2) {}
    assert!(!instance.has_retired_bank());
}

/// Aborting a staged bank runs in the worklet's message handler, on the render
/// thread, so it is under the commit's contract: the staged bank moves to the
/// retired slot whole and `release_retired_bank` frees it later. The guard
/// aborts on a free as well as an allocation, so an abort that dropped the
/// staged zone map, transitions or PCM pool fails here.
///
/// Both owners of a staged pool abort under the guard: an owner whose staged
/// bank holds its own PCM, a built zone map and a transition, and a follower
/// whose staged pool is the owner's published one.
#[test]
fn levain_bank_abort_does_not_allocate() {
    use daw_dsp::levain::LevainInstance;

    let mut owner = LevainInstance::new(SAMPLE_RATE, 8);
    owner.begin_sample_bank("violin-1");
    let shared_sample = owner
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut owner, shared_sample);
    assert!(owner.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(owner.publish_sample_bank("levain-abort-guard-shared-bank"));
    assert!(owner.commit_sample_bank());

    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    spread_levain_mics(&mut instance);
    instance.begin_sample_bank("violin-1");
    let sounding_sample = instance
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut instance, sounding_sample);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));
    assert!(instance.commit_sample_bank());
    instance.note_on(60, 100);
    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized; `BLOCK` (128) is within it and nothing touches the instance
    // until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "levain bank abort");

    instance.begin_sample_bank("cello");
    let staged_sample = instance
        .add_sample(levain_rt_sample(), LEVAIN_RT_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    stage_two_mic_levain_zones(&mut instance, staged_sample);
    instance.add_legato_transition(2, 0, 3, staged_sample, 20.0, None);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));

    let mut aborted = false;
    assert_no_alloc(|| {
        aborted = instance.abort_sample_bank();
    });
    assert!(aborted, "the staged bank should have been retired");
    assert!(
        instance.has_retired_bank(),
        "the aborted bank should wait in the retired slot, not be dropped by the abort"
    );
    while !instance.release_retired_bank(2) {}
    assert!(!instance.has_retired_bank());

    instance.begin_sample_bank("viola");
    assert!(instance.attach_sample_bank("levain-abort-guard-shared-bank"));
    stage_two_mic_levain_zones(&mut instance, shared_sample);
    instance.add_legato_transition(2, 0, 3, shared_sample, 20.0, None);
    assert!(instance.build_zone_map(1, LEVAIN_RT_MICS));

    let mut aborted = false;
    assert_no_alloc(|| {
        aborted = instance.abort_sample_bank();
    });
    assert!(
        aborted,
        "the follower's staged bank should have been retired"
    );
    assert!(instance.has_retired_bank());
    while !instance.release_retired_bank(2) {}
    assert!(!instance.has_retired_bank());

    // SAFETY: `process` returns `left_buf`, allocated at
    // `LEVAIN_BLOCK_FRAMES` (4096) samples in `LevainInstance::new` and never
    // resized (an abort retires a bank, not the output buffers); `BLOCK` (128)
    // is within it and nothing touches the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "levain after bank abort");
    assert!(
        peak(&out) > 1e-6,
        "the sounding bank is silent, so the abort disturbed the bank it should have left alone"
    );
    assert!(
        !instance.abort_sample_bank(),
        "an abort with nothing staged retires nothing"
    );
}

/// A sample uploads in chunk messages on the render thread: after
/// `begin_sample` reserved the storage, writing a chunk, counting it and
/// sealing the sample must neither allocate nor free. The guard aborts on a
/// free as well as an allocation, so a chunk path that grew a `Vec` or a seal
/// that dropped a buffer fails here. Two samples run under the guard, the
/// second after the pool's entry table has grown once, so a seal that pushed
/// into an unreserved table fails on whichever sample first outgrows it.
#[test]
fn levain_sample_chunks_and_seal_do_not_allocate() {
    use daw_dsp::levain::{LevainInstance, LEVAIN_SAMPLE_CHUNK_FLOATS};

    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    instance.begin_sample_bank("violin-1");
    let frames = 2 * LEVAIN_SAMPLE_CHUNK_FLOATS + 321;
    let pcm: Vec<f32> = (0..frames)
        .map(|index| (index as f32 * 0.01).sin())
        .collect();

    for expected_id in 0..2_u32 {
        let sample_id = instance
            .begin_sample(frames as u32, 1, SAMPLE_RATE)
            .expect("the staged bank takes the sample");
        assert_eq!(sample_id, expected_id);
        let mut accepted = true;
        assert_no_alloc(|| {
            for chunk in pcm.chunks(LEVAIN_SAMPLE_CHUNK_FLOATS) {
                let window = instance.sample_write_floats(sample_id) as usize;
                let target = instance.sample_write_ptr(sample_id);
                assert!(chunk.len() <= window && !target.is_null());
                // SAFETY: `target` addresses `window` floats of the reserved
                // storage and the chunk fits (`chunk.len() <= window`, target
                // non-null, both asserted above); the source is a chunk of the
                // test's own `pcm`, so it cannot overlap the instance's
                // storage.
                unsafe {
                    std::ptr::copy_nonoverlapping(chunk.as_ptr(), target, chunk.len());
                }
                // SAFETY: the copy above wrote `chunk.len()` floats at the
                // address `sample_write_ptr(sample_id)` returned, which is
                // the contract `commit_sample_frames` documents; nothing has
                // touched the instance in between.
                accepted &= unsafe { instance.commit_sample_frames(sample_id, chunk.len() as u32) };
            }
        });
        assert!(accepted, "every chunk should have been accepted");
        let mut sealed = false;
        assert_no_alloc(|| {
            sealed = instance.seal_sample(sample_id);
        });
        assert!(sealed, "a complete sample should seal");
    }
}

/// The worklet stages a bank's zone tables a bounded chunk per message after
/// reserving them once; neither the chunk commits nor the seal may allocate or
/// free, and neither may build the tables.
#[test]
fn levain_zone_table_chunks_and_seal_do_not_allocate() {
    use daw_dsp::levain::{
        LevainInstance, LevainZoneTableBuilder, LEVAIN_ZONE_TABLE_CHUNK_ENTRIES,
    };

    let chunk = LEVAIN_ZONE_TABLE_CHUNK_ENTRIES;
    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    instance.begin_sample_bank("violin-1");
    let mut builder = LevainZoneTableBuilder::new();
    for zone_id in 0..48_u32 {
        let key = 36 + (zone_id % 24) as u8;
        let (articulation, mic) = ((zone_id % 4) as u16, (zone_id % 2) as u8);
        instance.add_zone(
            zone_id,
            0,
            articulation,
            key,
            0.0,
            key,
            key + 2,
            0,
            127,
            0,
            1,
            mic,
            false,
            0,
            0,
            0,
            0,
            0.0,
            0.005,
            0.1,
            1.0,
            0.3,
        );
        builder.add_zone(zone_id, articulation, mic, key, key + 2, 0, 127);
    }
    assert!(builder.build(4, 2));
    let (lut, arena) = (builder.lut(), builder.arena());
    assert!(instance.reserve_zone_tables(4, 2, (lut.len() / 2) as u32, arena.len() as u32));

    let mut accepted = true;
    assert_no_alloc(|| {
        for (index, words) in lut.chunks(2 * chunk).enumerate() {
            // SAFETY: the window holds one full LUT chunk and this one fits it.
            unsafe {
                std::ptr::copy_nonoverlapping(
                    words.as_ptr(),
                    instance.zone_table_write_ptr(),
                    words.len(),
                )
            };
            accepted &=
                instance.commit_zone_lut_chunk((index * chunk) as u32, (words.len() / 2) as u32);
        }
        for (index, ids) in arena.chunks(chunk).enumerate() {
            // SAFETY: as above; an arena chunk is at most half the window.
            unsafe {
                std::ptr::copy_nonoverlapping(
                    ids.as_ptr(),
                    instance.zone_table_write_ptr(),
                    ids.len(),
                )
            };
            accepted &= instance.commit_zone_arena_chunk((index * chunk) as u32, ids.len() as u32);
        }
    });
    assert!(accepted, "every zone-table chunk should have been accepted");
    let mut sealed = false;
    assert_no_alloc(|| {
        sealed = instance.seal_zone_tables();
    });
    assert!(sealed, "complete zone tables should seal");
}

#[test]
fn proof_process_does_not_allocate_across_the_full_mastering_chain() {
    use daw_dsp::proof::ProofInstance;

    let mut instance = ProofInstance::new(SAMPLE_RATE);
    instance.set_param("eq_linear_phase", 1.0);
    instance.set_param("lim_ceiling", -1.0);

    // SAFETY: both pointers are `ProofInstance`'s input buffers, which
    // `ProofInstance::new` allocates at 4096 samples and nothing resizes;
    // `BLOCK` (128) is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            0,
        );
    }
    // SAFETY: `process` returns the output-left buffer, allocated at 4096
    // samples in `ProofInstance::new` and never resized; `BLOCK` (128) is
    // within it and nothing touches the instance until the read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "proof");

    assert_no_alloc(|| {
        // 7 ms rather than the 5 ms default: the limiter's setter only resizes
        // when the requested figure differs from the one it holds, so writing
        // the default would take the early return and leave the resize — the
        // one arm of this control that touches a buffer — uncovered by the
        // guard.
        instance.set_param("lim_lookahead", 7.0);
        for block in 0..GUARDED_BLOCKS {
            // SAFETY: input buffers are 4096 samples (`ProofInstance::new`),
            // never resized, and `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    block * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the 4096-sample output-left buffer
    // (`ProofInstance::new`); `BLOCK` (128) is within it and nothing touches
    // the instance until the read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "proof");
    assert!(
        peak(&out) > 1e-4,
        "proof fell silent, so the guarded region did not exercise the chain"
    );
}

#[test]
fn proof_ab_compare_does_not_allocate() {
    use daw_dsp::proof::ProofInstance;

    const WARMUP_BLOCKS: usize = 8;

    let mut instance = ProofInstance::new(SAMPLE_RATE);
    instance.set_param("input_gain", -6.0);
    instance.set_param("output_gain", -12.0);
    instance.set_param("lim_ceiling", -1.0);

    let mut warmup_peak = 0.0f32;
    for block in 0..WARMUP_BLOCKS {
        // SAFETY: input buffers are 4096 samples (`ProofInstance::new`), never
        // resized, and `BLOCK` (128) is within them.
        unsafe {
            fill_input(
                instance.get_input_left_ptr(),
                instance.get_input_right_ptr(),
                BLOCK,
                block * BLOCK,
            );
        }
        // SAFETY: `process` returns the 4096-sample output-left buffer; `BLOCK`
        // (128) is within it and nothing touches the instance until read finishes.
        let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
        assert_all_finite(&warmup, "proof ab warmup");
        warmup_peak = peak(&warmup);
    }
    assert!(
        warmup_peak > 1e-4 && warmup_peak < 0.15,
        "proof -18 dB wet warmup peaked at {warmup_peak}, expected in (1e-4, 0.15)"
    );

    assert_no_alloc(|| {
        instance.set_param("ab_bypass", 1.0);
        // Move lookahead from default 5 ms to 10 ms to cover `align_dry_line`
        // resize inside the allocation guard.
        instance.set_param("lim_lookahead", 10.0);
        for block in 0..GUARDED_BLOCKS {
            // SAFETY: input buffers are 4096 samples, never resized, and
            // `BLOCK` (128) is within them.
            unsafe {
                fill_input(
                    instance.get_input_left_ptr(),
                    instance.get_input_right_ptr(),
                    BLOCK,
                    (WARMUP_BLOCKS + block) * BLOCK,
                );
            }
            instance.process(BLOCK as u32);
        }
    });

    let final_offset = (WARMUP_BLOCKS + GUARDED_BLOCKS) * BLOCK;
    // SAFETY: input buffers are 4096 samples, never resized, and `BLOCK` (128)
    // is within them.
    unsafe {
        fill_input(
            instance.get_input_left_ptr(),
            instance.get_input_right_ptr(),
            BLOCK,
            final_offset,
        );
    }
    // SAFETY: `process` returns the 4096-sample output-left buffer; `BLOCK`
    // (128) is within it and nothing touches the instance until read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "proof ab compare");
    assert!(
        peak(&out) > 0.35,
        "proof A/B compare peaked at {}, expected unity dry (> 0.35) rather than attenuated wet ({warmup_peak})",
        peak(&out)
    );
    let latency = instance.get_latency_samples() as usize;
    assert_eq!(latency, 480, "10 ms lookahead at 48 kHz");
    for (i, &actual) in out.iter().enumerate() {
        let expected = excitation(final_offset + i - latency).0;
        assert!(
            (actual - expected).abs() < 1e-4,
            "proof A/B compare sample {i} read {actual} against unity delayed raw input {expected}"
        );
    }
}

#[test]
fn toaster_process_does_not_allocate_with_pads_triggered() {
    use daw_dsp::toaster::ToasterInstance;

    let mut instance = ToasterInstance::new(SAMPLE_RATE, 11);
    instance.note_on(0, 1.0, 36);
    instance.note_on(1, 0.8, 38);
    instance.set_pad_param(2, "engine_type", 13.0);
    instance.set_pad_param(2, "resonator_tuning", 1.0);
    instance.set_pad_param(2, "tune", -24.0);
    instance.set_pad_param(3, "engine_type", 22.0);
    instance.set_pad_param(3, "resonator_tuning", 1.0);
    instance.set_pad_param(3, "tune", 24.0);
    instance.note_on(2, 100.0, 60);
    instance.note_on(3, 80.0, 60);
    instance.set_pad_param(5, "engine_type", 6.0);
    instance.set_pad_param(5, "cymbal_articulation", 1.0);
    instance.set_pad_param(6, "engine_type", 6.0);
    instance.set_pad_param(6, "cymbal_articulation", 2.0);
    for (pad, articulation) in [(7, 1.0), (8, 2.0), (9, 3.0), (10, 4.0)] {
        instance.set_pad_param(pad, "engine_type", 11.0);
        instance.set_pad_param(pad, "hand_percussion_articulation", articulation);
    }

    // SAFETY: `process` returns the start of `output_buf`, allocated at
    // `(2 + num_pads * 2) * MAX_BLOCK_SIZE` samples in `ToasterInstance::new`
    // and never resized; its left channel is the first 4096 samples, so
    // `BLOCK` (128) is in bounds, and nothing touches the instance until the
    // read finishes.
    let warmup = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&warmup, "toaster");

    assert_no_alloc(|| {
        instance.note_on(2, 100.0, 60);
        instance.note_on(3, 80.0, 60);
        instance.note_on(5, 100.0, 60);
        instance.note_on(6, 100.0, 60);
        for pad in 7..11 {
            instance.note_on(pad, 100.0, 60);
        }
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
    });

    // SAFETY: `process` returns the start of `output_buf`, allocated at
    // `(2 + num_pads * 2) * MAX_BLOCK_SIZE` samples in `ToasterInstance::new`
    // and never resized; its left channel is the first 4096 samples, so
    // `BLOCK` (128) is in bounds, and nothing touches the instance until the
    // read finishes.
    let out = unsafe { read_output(instance.process(BLOCK as u32), BLOCK) };
    assert_all_finite(&out, "toaster");
    assert!(
        peak(&out) > 1e-4,
        "toaster produced silence with the pads triggered, so the guarded \
         region did not exercise the pad voices"
    );
}

#[test]
fn toaster_brush_and_cross_stick_trigger_and_render_without_allocating() {
    use daw_dsp::toaster::ToasterInstance;

    for engine_id in [34.0, 35.0] {
        let mut instance = ToasterInstance::new(SAMPLE_RATE, 1);
        instance.set_pad_param(0, "engine_type", engine_id);
        let rendered = assert_no_alloc(|| {
            instance.note_on(0, 100.0, 60);
            instance.process(BLOCK as u32)
        });
        // SAFETY: the Toaster owns this output buffer for at least BLOCK
        // frames, and has not processed again since returning the pointer.
        let out = unsafe { read_output(rendered, BLOCK) };
        assert_all_finite(&out, "Toaster acoustic articulation");
        assert!(peak(&out) > 0.001, "engine ID {engine_id} produced silence");
    }
}

#[test]
fn toaster_909_cymbal_hat_allocates_nothing_when_triggered_and_rendered() {
    use daw_dsp::toaster::ToasterInstance;

    let mut instance = ToasterInstance::new(SAMPLE_RATE, 4);
    let output = assert_no_alloc(|| {
        instance.set_pad_param(2, "engine_type", 17.0);
        instance.set_pad_param(2, "open", 0.0);
        instance.set_pad_param(2, "cymbal_source", 1.0);
        instance.set_pad_param(2, "tone", 1.0);
        instance.note_on(2, 100.0, 60);
        for _ in 0..GUARDED_BLOCKS {
            instance.process(BLOCK as u32);
        }
        instance.process(BLOCK as u32)
    });

    // SAFETY: the instance keeps a 4096-sample left-channel buffer and
    // nothing mutates it after this render.
    let output = unsafe { read_output(output, BLOCK) };
    assert_all_finite(&output, "toaster 909 cymbal hat");
    assert!(peak(&output) > 1e-4);
}

#[test]
fn transient_shaper_active_scalar_and_reset_allocate_nothing() {
    let mut effect =
        daw_dsp::toaster::transient::TransientShaperInstance::new(SAMPLE_RATE).unwrap();
    let mut left = [0.5; 257];
    let mut right = [0.001; 257];
    assert_no_alloc(|| {
        for frame in 0..left.len() {
            left[frame] = effect.process_left(left[frame], 1.5, 0.25);
            right[frame] = effect.process_right(right[frame], 1.5, 0.25);
        }
        effect.reset();
    });
    assert_eq!(left[0], 0.75);
    assert_eq!(right[0], 0.00025);
}
