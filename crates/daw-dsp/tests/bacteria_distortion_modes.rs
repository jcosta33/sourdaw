//! These guards cover Smudge's rendered divergence and reported latency,
//! Custom's drawn curve, and Breakdown's soft-clip fall-through and its inert
//! legacy `breakdownDepth` parameter (the panel control is retired). They do
//! not cover the other wired distortion modes.
//!
//! `BacteriaPanel` offers nine modes and `DISTORTION_MODE_INDEX` encodes all
//! nine down to the engine. A mode that renders bit-identically to another one
//! is a control that reaches no DSP. `smudge` (7) must not fall through to
//! `soft_clip` in `DistortionProcessor::process_sample`, and `custom` (8) does
//! so only while no curve has been drawn. `breakdown` (6) always does:
//! Breakdown's processor is a stub with no pitch shift, and its legacy
//! `breakdownDepth` parameter reaches no DSP either.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping"
)]

use daw_dsp::bacteria::distortion::DistortionProcessor;
use daw_dsp::bacteria::BacteriaInstance;

const SAMPLE_RATE: f32 = 48_000.0;
const BLOCK: usize = 128;
/// 2048-point STFT at a 512 hop: the spectral modes need several frames of
/// history before they diverge from a memoryless shaper at all.
const BLOCKS: usize = 96;

const SOFT_CLIP: u32 = 0;
const BREAKDOWN: u32 = 6;
const SMUDGE: u32 = 7;
const CUSTOM: u32 = 8;

/// Handles whose x values of -1/3 and 1/3 make the curve's x run linearly, so
/// its transfer can be worked out by hand.
const RAISED_CURVE: [f32; 4] = [-1.0 / 3.0, 1.0, 1.0 / 3.0, 1.0];
const LOWERED_CURVE: [f32; 4] = [-1.0 / 3.0, -1.0, 1.0 / 3.0, -1.0];

/// `SmudgeProcessor`'s overlap-add window, in samples at the rate it is fed.
const SMUDGE_WINDOW: u32 = 2048;

/// Deterministic stimulus with transients — a decaying pulse train over a
/// sine, so both a memoryless shaper and a transient-blurring one have
/// something to act on.
fn stimulus(index: usize) -> f32 {
    let t = index as f32 / SAMPLE_RATE;
    let sine = (2.0 * std::f32::consts::PI * 220.0 * t).sin() * 0.5;
    let pulse_phase = index % 4800;
    let pulse = if pulse_phase < 64 {
        0.45 * (1.0 - pulse_phase as f32 / 64.0)
    } else {
        0.0
    };
    sine + pulse
}

/// Drive that pushes `tanh` well into saturation — the setting a mode
/// comparison wants, because it is the one a user reaches for.
const HARD_DRIVE: f32 = 40.0;
/// Drive of zero leaves `tanh` near-linear over this stimulus, so anything a
/// mode does to the waveform's *shape* or *level* survives to the output
/// instead of being flattened by the shaper it feeds.
const GENTLE_DRIVE: f32 = 0.0;

fn configure(mode: u32, drive: f32, breakdown_depth: f32) -> BacteriaInstance {
    let mut instance = BacteriaInstance::new(SAMPLE_RATE);
    instance.set_param("bandCount", 1.0);
    instance.set_param("band0_distortionEnabled", 1.0);
    instance.set_param("band0_distortionMode", mode as f32);
    instance.set_param("band0_drive", drive);
    instance.set_param("band0_breakdownDepth", breakdown_depth);
    instance.set_param("mix", 1.0);
    instance
}

/// Render `BLOCKS` blocks of `stimulus` into both channels, returning
/// (left, right).
fn render_stereo(instance: &mut BacteriaInstance, right_gain: f32) -> (Vec<f32>, Vec<f32>) {
    let mut left_out = Vec::with_capacity(BLOCKS * BLOCK);
    let mut right_out = Vec::with_capacity(BLOCKS * BLOCK);
    for block in 0..BLOCKS {
        let left = instance.get_input_left_ptr();
        let right = instance.get_input_right_ptr();
        for i in 0..BLOCK {
            let sample = stimulus(block * BLOCK + i);
            // SAFETY: `left` is the start of `input_left`, which `BacteriaInstance::new`
            // allocates at 4096 samples and nothing resizes, and `i < BLOCK` (128), so the
            // offset stays inside that allocation.
            let left_slot = unsafe { left.add(i) };
            // SAFETY: `left_slot` is in bounds of the initialised `input_left` buffer (see
            // above), `f32` is aligned there, and no reference to the buffer is live.
            unsafe { *left_slot = sample };
            // SAFETY: `right` is the start of `input_right`, allocated at 4096 samples in
            // `BacteriaInstance::new` and never resized, and `i < BLOCK` (128).
            let right_slot = unsafe { right.add(i) };
            // SAFETY: `right_slot` is in bounds of the initialised `input_right` buffer and
            // no reference to the buffer is live.
            unsafe { *right_slot = sample * right_gain };
        }
        let left_ptr = instance.process(BLOCK as u32);
        let right_ptr = instance.get_right_ptr();
        for i in 0..BLOCK {
            // SAFETY: `left_ptr` is the start of `output_left`, allocated at 4096 samples in
            // `BacteriaInstance::new` and never resized; `process` wrote the first
            // `min(BLOCK, 4096)` = 128 samples, and `i < BLOCK`, so the offset is in bounds.
            let left_slot = unsafe { left_ptr.add(i) };
            // SAFETY: `left_slot` is inside the initialised `output_left` buffer and
            // nothing has written the instance since `process` returned.
            left_out.push(unsafe { *left_slot });
            // SAFETY: `right_ptr` is the start of `output_right`, allocated at 4096 samples
            // in `BacteriaInstance::new` and never resized, and `i < BLOCK` (128).
            let right_slot = unsafe { right_ptr.add(i) };
            // SAFETY: `right_slot` is inside the initialised `output_right` buffer, filled
            // by `process` for the first 128 samples and not written since.
            right_out.push(unsafe { *right_slot });
        }
    }
    (left_out, right_out)
}

fn render(mode: u32, drive: f32, breakdown_depth: f32) -> Vec<f32> {
    let mut instance = configure(mode, drive, breakdown_depth);
    render_stereo(&mut instance, 1.0).0
}

/// Render `total` samples of an arbitrary mono signal into both channels,
/// returning the left output.
fn render_signal(
    instance: &mut BacteriaInstance,
    total: usize,
    signal: impl Fn(usize) -> f32,
) -> Vec<f32> {
    let mut rendered = Vec::with_capacity(total);
    let blocks = total.div_ceil(BLOCK);
    for block in 0..blocks {
        let left = instance.get_input_left_ptr();
        let right = instance.get_input_right_ptr();
        for i in 0..BLOCK {
            let value = signal(block * BLOCK + i);
            // SAFETY: `left` is the start of `input_left`, allocated at 4096 samples in
            // `BacteriaInstance::new` and never resized, and `i < BLOCK` (128).
            let left_slot = unsafe { left.add(i) };
            // SAFETY: `left_slot` is in bounds of the initialised `input_left` buffer and no
            // reference to it is live.
            unsafe { *left_slot = value };
            // SAFETY: `right` is the start of `input_right`, allocated at 4096 samples in
            // `BacteriaInstance::new` and never resized, and `i < BLOCK` (128).
            let right_slot = unsafe { right.add(i) };
            // SAFETY: `right_slot` is in bounds of the initialised `input_right` buffer and
            // no reference to it is live.
            unsafe { *right_slot = value };
        }
        let out = instance.process(BLOCK as u32);
        for i in 0..BLOCK {
            // SAFETY: `out` is the start of `output_left`, allocated at 4096 samples in
            // `BacteriaInstance::new` and never resized, and `i < BLOCK` (128).
            let out_slot = unsafe { out.add(i) };
            // SAFETY: `out_slot` is inside the initialised `output_left` buffer, whose first
            // 128 samples `process` just wrote, and nothing has written the instance since.
            rendered.push(unsafe { *out_slot });
        }
    }
    rendered
}

/// Peak and RMS over the settled tail — past the overlap-add warmup and past
/// the recursive magnitude smoother's settling.
fn tail_peak_and_rms(samples: &[f32]) -> (f32, f32) {
    let window = &samples[BLOCKS * BLOCK / 2..];
    let rms = (window.iter().map(|s| s * s).sum::<f32>() / window.len() as f32).sqrt();
    (peak(window), rms)
}

fn divergence(a: &[f32], b: &[f32]) -> f32 {
    a.iter()
        .zip(b.iter())
        .fold(0.0_f32, |acc, (x, y)| acc.max((x - y).abs()))
}

fn peak(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0_f32, |acc, s| acc.max(s.abs()))
}

#[test]
fn smudge_renders_differently_from_soft_clip() {
    let reference = render(SOFT_CLIP, HARD_DRIVE, 2.0);
    let smudge = render(SMUDGE, HARD_DRIVE, 2.0);

    assert!(
        peak(&reference) > 1e-3,
        "the reference render fell silent, so this comparison proves nothing"
    );
    let d = divergence(&reference, &smudge);
    assert!(
        d > 1e-3,
        "distortionMode 7 (smudge) renders identically to mode 0 \
         (soft-clip) — max divergence {d:.3e}. The mode is selectable in \
         BacteriaPanel and reaches no distinct DSP."
    );
}

/// Smudge claims to blur transients. A blurred transient is a lower peak
/// against the same sustained material, so its crest factor has to drop.
///
/// Measured as the rise of a hard-gated sine onset, each mode against its own
/// steady state so the two modes' different group delays cancel out of the
/// comparison. A memoryless shaper reproduces the edge; a recursive magnitude
/// smoother at `blur_alpha` 0.85 has only reached `1 − 0.85⁴ ≈ 48 %` of the
/// new magnitudes four hops after it arrives.
///
/// Run at [`GENTLE_DRIVE`]: at a saturating drive `tanh` pins both envelopes
/// near full scale from the first cycle and the measurement stops being about
/// the blur at all. A crest-factor comparison on the mixed stimulus does not
/// work either — the sustained sine, not the transient, sets the peak, and the
/// two modes come out 1.594 against 1.655.
#[test]
fn smudge_blurs_the_transients_it_claims_to_blur() {
    /// Onset placed well past the overlap-add warmup.
    const ONSET: usize = 8192;
    const TOTAL: usize = ONSET + 40_960;

    let gated_sine = |index: usize| {
        if index < ONSET {
            return 0.0;
        }
        let t = index as f32 / SAMPLE_RATE;
        (2.0 * std::f32::consts::PI * 220.0 * t).sin() * 0.5
    };

    let rise_fraction = |mode: u32| {
        let mut instance = configure(mode, GENTLE_DRIVE, 2.0);
        let delay = instance.get_latency_samples() as usize;
        let rendered = render_signal(&mut instance, TOTAL, gated_sine);
        let arrival = ONSET + delay;
        let early = peak(&rendered[arrival + 1024..arrival + 2048]);
        let steady = peak(&rendered[arrival + 24_576..arrival + 28_672]);
        early / steady
    };

    // Presence pin: the measurement has to be able to see an unblurred edge,
    // or "smudge is low" would be satisfied by a window that reads zero for
    // everything.
    let reference_rise = rise_fraction(SOFT_CLIP);
    assert!(
        reference_rise > 0.95,
        "soft-clip reached only {reference_rise:.3} of its steady state one \
         window after the onset, so this measurement is not reading an edge \
         and proves nothing about smudge"
    );

    let smudge_rise = rise_fraction(SMUDGE);
    assert!(
        smudge_rise < 0.8,
        "smudge reached {smudge_rise:.3} of its steady state one window after \
         the onset against soft-clip's {reference_rise:.3} — the transient \
         blur is not in the path"
    );
}

/// Smudge must not be unity-gain's problem: the Hann analysis/synthesis pair
/// carries a coherent overlap-add gain of exactly 3/2, and `SmudgeProcessor`
/// divides it back out. Without that, selecting the mode raises the band
/// +3.5 dB.
///
/// Measured as RMS over the settled tail at [`GENTLE_DRIVE`], where the shaper
/// is near-linear. At a saturating drive `tanh` flattens a 3.5 dB input
/// difference into a fraction of a dB and this would pass with the correction
/// deleted.
#[test]
fn smudge_does_not_change_the_bands_level() {
    let (_, reference_rms) = tail_peak_and_rms(&render(SOFT_CLIP, GENTLE_DRIVE, 2.0));
    let (_, smudge_rms) = tail_peak_and_rms(&render(SMUDGE, GENTLE_DRIVE, 2.0));

    let ratio_db = 20.0 * (smudge_rms / reference_rms).log10();
    assert!(
        ratio_db.abs() < 1.5,
        "smudge sits {ratio_db:+.2} dB against soft-clip on the same \
         material. The overlap-add gain is not being divided back out."
    );
}

/// One `DistortionProcessor` serves both channels, so Smudge keeps one STFT
/// per channel. A shared one would receive `L₀, R₀, L₁, R₁, …` and analyse a
/// 2048-point window of interleaved stereo.
///
/// Stated as independence rather than as leakage: what the left channel
/// renders must not depend on what the right channel carries. Measuring a
/// silent right channel for crosstalk does *not* catch a shared buffer —
/// interleaving a signal with zeros mostly leaves the zeros alone, and that
/// version of this test passed with `smudge[0]` hard-coded for both channels.
#[test]
fn smudge_processes_each_channel_independently() {
    let mut matched = configure(SMUDGE, GENTLE_DRIVE, 2.0);
    let (left_against_itself, _) = render_stereo(&mut matched, 1.0);

    // Same left input, a right channel carrying something else entirely.
    let mut differing = configure(SMUDGE, GENTLE_DRIVE, 2.0);
    let (left_against_other, _) = render_stereo(&mut differing, -0.35);

    assert!(
        peak(&left_against_itself) > 1e-2,
        "the left channel fell silent, so this comparison proves nothing"
    );
    let d = divergence(&left_against_itself, &left_against_other);
    assert!(
        d < 1e-6,
        "the left channel moved by {d:.3e} when only the *right* input \
         changed — the two channels are sharing one overlap-add buffer"
    );
}

/// The window is a real delay and the host has to be told about it.
///
/// Derived from the configured mode, not from `distortionEnabled` — the same
/// stable-worst-case policy `BandChain::latency_samples` applies to the
/// oversampler.
#[test]
fn reported_latency_follows_the_smudge_window() {
    let soft = configure(SOFT_CLIP, HARD_DRIVE, 2.0);
    assert_eq!(
        soft.get_latency_samples(),
        0,
        "a memoryless shaper at 1x must report no latency"
    );

    let smudge = configure(SMUDGE, HARD_DRIVE, 2.0);
    assert_eq!(
        smudge.get_latency_samples(),
        SMUDGE_WINDOW,
        "smudge's overlap-add window is not reaching the reported latency"
    );

    // Inside the oversampled loop the window is 2048 samples of the *8x*
    // stream — 256 base-rate samples — on top of the oversampler's own 11.375.
    let mut oversampled = configure(SMUDGE, HARD_DRIVE, 2.0);
    oversampled.set_param("band0_oversampling", 8.0);
    assert_eq!(
        oversampled.get_latency_samples(),
        267,
        "smudge at 8x must report 2048/8 + 11.375 base-rate samples"
    );
}

/// The oversampling parameter accepts any integer 1..=8, but the chain is a
/// cascade of 2x stages and snaps to a power of two — 3 runs at 2x, and 5, 6
/// and 7 all run at 4x.
///
/// So the reported latency has to be computed from the rate the chain is
/// *actually* running at. Dividing the window by the requested value instead
/// reports a delay the band does not deliver, and because the internal
/// cross-band alignment reads the same figure, the bands comb against each
/// other rather than merely arriving late.
///
/// Every other latency case here uses a power of two, which is exactly why this
/// went unnoticed: at 1, 2, 4 and 8 the requested and effective factors agree.
#[test]
fn reported_latency_uses_the_effective_oversampling_factor_not_the_requested_one() {
    for (requested, effective) in [(3.0_f32, 2.0_f32), (5.0, 4.0), (6.0, 4.0), (7.0, 4.0)] {
        let mut requested_chain = configure(SMUDGE, HARD_DRIVE, 2.0);
        requested_chain.set_param("band0_oversampling", requested);

        let mut effective_chain = configure(SMUDGE, HARD_DRIVE, 2.0);
        effective_chain.set_param("band0_oversampling", effective);

        assert_eq!(
            requested_chain.get_latency_samples(),
            effective_chain.get_latency_samples(),
            "oversampling {requested} runs at {effective}x, so it must report {effective}x's latency \
             — reporting the requested factor's is a delay the band never delivers"
        );
    }
}

/// The reported number has to be the delay the device actually delivers, or
/// plugin delay compensation slides the track against everything else.
///
/// Measured on the dry tap (`mix` 0), which `realign_bands` pads out to the
/// same reported target the bands are padded to — so this reads the device's
/// delivered delay end to end rather than any one stage's internal figure.
#[test]
fn the_device_delivers_the_smudge_latency_it_reports() {
    let mut instance = configure(SMUDGE, HARD_DRIVE, 2.0);
    instance.set_param("mix", 0.0);
    let reported = instance.get_latency_samples() as usize;
    assert_eq!(reported, SMUDGE_WINDOW as usize);

    // Let the 5 ms `mix` smoothing settle before the impulse goes in.
    let settle_blocks = 8;
    let impulse_at = settle_blocks * BLOCK;
    let total_blocks = settle_blocks + (reported + 2 * BLOCK) / BLOCK + 2;

    let mut rendered = Vec::with_capacity(total_blocks * BLOCK);
    for block in 0..total_blocks {
        let left = instance.get_input_left_ptr();
        let right = instance.get_input_right_ptr();
        for i in 0..BLOCK {
            let value = if block * BLOCK + i == impulse_at {
                1.0
            } else {
                0.0
            };
            // SAFETY: `left` is the start of `input_left`, allocated at 4096 samples in
            // `BacteriaInstance::new` and never resized, and `i < BLOCK` (128).
            let left_slot = unsafe { left.add(i) };
            // SAFETY: `left_slot` is in bounds of the initialised `input_left` buffer and no
            // reference to it is live.
            unsafe { *left_slot = value };
            // SAFETY: `right` is the start of `input_right`, allocated at 4096 samples in
            // `BacteriaInstance::new` and never resized, and `i < BLOCK` (128).
            let right_slot = unsafe { right.add(i) };
            // SAFETY: `right_slot` is in bounds of the initialised `input_right` buffer and
            // no reference to it is live.
            unsafe { *right_slot = value };
        }
        let out = instance.process(BLOCK as u32);
        for i in 0..BLOCK {
            // SAFETY: `out` is the start of `output_left`, allocated at 4096 samples in
            // `BacteriaInstance::new` and never resized, and `i < BLOCK` (128).
            let out_slot = unsafe { out.add(i) };
            // SAFETY: `out_slot` is inside the initialised `output_left` buffer, whose first
            // 128 samples `process` just wrote, and nothing has written the instance since.
            rendered.push(unsafe { *out_slot });
        }
    }

    let arrival = rendered
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
        .map(|(index, _)| index)
        .expect("render produced no samples");

    assert_eq!(
        arrival - impulse_at,
        reported,
        "the dry tap arrived {} samples late against a reported {reported}",
        arrival - impulse_at
    );
}

/// `distortionMode` 6 renders as `soft-clip` because there is nothing else to
/// route it to.
///
/// `BreakdownProcessor` is a stub: `process_sample` performs no pitch shift
/// (it maps `depth` onto a blur coefficient), `remap_mags` / `remap_phases`
/// are allocated and never read, `StftProcessor` carries neither the
/// previous-frame phases nor the synthesis accumulator a phase vocoder needs,
/// and there is no foldback clipping. Wiring it would make the legacy
/// `breakdownDepth` parameter feed a blur coefficient rather than perform the
/// pitch shift its name and range imply.
///
/// **This test is carried weight, not a specification.** It goes red the day
/// breakdown is implemented, and the correct response is to delete it and
/// replace it with `smudge_renders_differently_from_soft_clip`'s shape.
#[test]
fn breakdown_is_not_implemented_and_renders_as_soft_clip() {
    let reference = render(SOFT_CLIP, HARD_DRIVE, 2.0);
    let breakdown = render(BREAKDOWN, HARD_DRIVE, 2.0);

    assert!(
        peak(&reference) > 1e-3,
        "the reference render fell silent, so this comparison proves nothing"
    );
    assert_eq!(
        divergence(&reference, &breakdown),
        0.0,
        "breakdown no longer renders as soft-clip. If that is because a real \
         phase-vocoder breakdown landed, delete this test and assert the new \
         behaviour instead."
    );
}

/// The legacy 0–4 octave `breakdownDepth` parameter reaches no DSP: its panel
/// control is retired, and `DistortionProcessor` stores the value and never
/// consults it.
///
/// Carried weight on the same terms as the test above.
#[test]
fn breakdown_depth_reaches_no_dsp() {
    let shallow = render(BREAKDOWN, HARD_DRIVE, 0.0);
    let deep = render(BREAKDOWN, HARD_DRIVE, 4.0);

    assert!(
        peak(&shallow) > 1e-3,
        "the shallow render fell silent, so this comparison proves nothing"
    );
    assert_eq!(
        divergence(&shallow, &deep),
        0.0,
        "breakdownDepth now changes the render. Delete this test and assert \
         the pitch-down depth it is supposed to control."
    );
}

#[test]
fn breakdown_and_smudge_are_not_the_same_mode() {
    let breakdown = render(BREAKDOWN, HARD_DRIVE, 2.0);
    let smudge = render(SMUDGE, HARD_DRIVE, 2.0);

    let d = divergence(&breakdown, &smudge);
    assert!(
        d > 1e-3,
        "breakdown and smudge render identically — max divergence {d:.3e}."
    );
}

fn set_curve(instance: &mut BacteriaInstance, band: usize, drawn: bool, handles: [f32; 4]) {
    let names = [
        "driveCurveX1",
        "driveCurveY1",
        "driveCurveX2",
        "driveCurveY2",
    ];
    for (name, value) in names.iter().zip(handles) {
        instance.set_param(&format!("band{band}_{name}"), value);
    }
    instance.set_param(
        &format!("band{band}_driveCurveDrawn"),
        if drawn { 1.0 } else { 0.0 },
    );
}

fn render_custom(drawn: bool, handles: [f32; 4]) -> Vec<f32> {
    let mut instance = configure(CUSTOM, HARD_DRIVE, 2.0);
    set_curve(&mut instance, 0, drawn, handles);
    render_stereo(&mut instance, 1.0).0
}

fn custom_processor(drive: f32, handles: [f32; 4]) -> DistortionProcessor {
    let mut distortion = DistortionProcessor::new();
    distortion.set_param("distortionMode", CUSTOM as f32);
    distortion.set_param("drive", drive);
    distortion.set_param("driveCurveX1", handles[0]);
    distortion.set_param("driveCurveY1", handles[1]);
    distortion.set_param("driveCurveX2", handles[2]);
    distortion.set_param("driveCurveY2", handles[3]);
    distortion.set_param("driveCurveDrawn", 1.0);
    distortion
}

fn assert_close(actual: f32, expected: f32, input: f32) {
    assert!(
        (actual - expected).abs() < 1e-3,
        "input {input} came out at {actual}, expected {expected}"
    );
}

#[test]
fn custom_without_a_drawn_curve_is_bit_identical_to_soft_clip() {
    let reference = render(SOFT_CLIP, HARD_DRIVE, 2.0);

    assert!(peak(&reference) > 1e-3, "the reference render fell silent");
    assert_eq!(render(CUSTOM, HARD_DRIVE, 2.0), reference);
    assert_eq!(
        render_custom(false, RAISED_CURVE),
        reference,
        "handles shaped the sound before a curve was drawn"
    );

    let mut handles_only = configure(CUSTOM, HARD_DRIVE, 2.0);
    handles_only.set_param("band0_driveCurveX1", RAISED_CURVE[0]);
    handles_only.set_param("band0_driveCurveY1", RAISED_CURVE[1]);
    handles_only.set_param("band0_driveCurveX2", RAISED_CURVE[2]);
    handles_only.set_param("band0_driveCurveY2", RAISED_CURVE[3]);
    assert_eq!(
        render_stereo(&mut handles_only, 1.0).0,
        reference,
        "moving a handle switched the curve on"
    );
}

#[test]
fn a_drawn_curve_changes_the_custom_render_and_clearing_it_returns_to_soft_clip() {
    let reference = render(SOFT_CLIP, HARD_DRIVE, 2.0);
    let drawn = render_custom(true, RAISED_CURVE);
    assert!(
        divergence(&reference, &drawn) > 1e-3,
        "a drawn curve did not reach the sound"
    );

    let mut cleared = configure(CUSTOM, HARD_DRIVE, 2.0);
    set_curve(&mut cleared, 0, true, RAISED_CURVE);
    cleared.set_param("band0_driveCurveDrawn", 0.0);
    assert_eq!(render_stereo(&mut cleared, 1.0).0, reference);
}

/// The drawing covers inputs -2.5..2.5, so its x is input / 2.5. With x running
/// linearly the raised curve is at y(t) for t = (x + 1) / 2, and sits at 0.75
/// for input 0, which is taken off every output.
#[test]
fn the_drawn_curve_is_the_transfer_the_band_applies() {
    let mut unit = custom_processor(0.0, RAISED_CURVE);
    for (input, expected) in [
        (-2.5, -1.75),
        (-1.25, -0.59375),
        (0.0, 0.0),
        (1.25, 0.21875),
        (2.5, 0.25),
        // Past the drawing's edges the output stays at the end points.
        (-4.0, -1.75),
        (4.0, 0.25),
    ] {
        assert_close(unit.process_sample(input, 0), expected, input);
    }

    // Unequal handle heights, so that each one has to reach its own handle.
    // This curve sits at 0.375 for input 0.
    let mut uneven = custom_processor(0.0, [-1.0 / 3.0, 1.0, 1.0 / 3.0, 0.0]);
    for (input, expected) in [
        (-2.5, -1.375),
        (-1.25, -0.359375),
        (0.0, 0.0),
        (1.25, 0.171875),
        (2.5, 0.625),
    ] {
        assert_close(uneven.process_sample(input, 0), expected, input);
    }

    // Drive 5 doubles the signal into the curve and divides it back out.
    let mut driven = custom_processor(5.0, RAISED_CURVE);
    assert_close(driven.process_sample(0.625, 0), 0.21875 / 2.0, 0.625);
}

/// Both handles at x = 1 make x reach 1 in `f32` well before the curve's end.
#[test]
fn the_curve_ends_at_one_at_the_drawings_edge() {
    let mut distortion = custom_processor(0.0, [1.0, -1.0, 1.0, -1.0]);
    let top = distortion.process_sample(2.5, 0);
    let bottom = distortion.process_sample(-2.5, 0);

    assert!(
        (top - bottom - 2.0).abs() < 1e-5,
        "inputs 2.5 and -2.5 came out {} apart, expected 2",
        top - bottom
    );
}

/// The handles the editor shows before anything is drawn.
const START_CURVE: [f32; 4] = [0.21, -1.0, -0.21, 1.0];

/// Levels 0.2% apart from 0.001 to 10, each as a positive and a negative
/// sample: from quiet to well past the drawing's edge.
const LEVEL_SAMPLES: usize = 9_220;

fn level(index: usize) -> f32 {
    let size = 0.001 * 1.002_f32.powf((index / 2) as f32);
    if index.is_multiple_of(2) {
        size
    } else {
        -size
    }
}

/// One band at Drive 0 and nothing else switched on, so that each output sample
/// is the band's transfer of the same input sample, before and after the
/// division by a drive gain of 1.
fn render_levels(mode: u32, handles: Option<[f32; 4]>) -> Vec<f32> {
    let mut instance = configure(mode, GENTLE_DRIVE, 2.0);
    if let Some(handles) = handles {
        set_curve(&mut instance, 0, true, handles);
    }
    render_signal(&mut instance, LEVEL_SAMPLES, level)
}

/// Holds from -60 dBFS, the quietest level rendered. Far below it, 32-bit
/// rounding in the table lookup makes the difference larger.
#[test]
fn a_first_drawing_at_the_start_handles_is_within_a_fifth_of_a_decibel_of_soft_clip_from_minus_60_dbfs()
{
    let reference = render_levels(SOFT_CLIP, None);
    let drawn = render_levels(CUSTOM, Some(START_CURVE));

    for (index, (soft, curve)) in reference.iter().zip(&drawn).enumerate() {
        let decibels = 20.0 * (curve / soft).log10();
        assert!(
            decibels.abs() <= 0.2,
            "input {} came out {decibels} dB from soft clip",
            level(index)
        );
    }
}

/// One arrow press moves a handle by 0.02. The two heights start at the edge of
/// their range, so each of those has one way to go.
#[test]
fn one_key_step_from_the_start_handles_changes_the_sound_only_a_little() {
    let reference = render_levels(SOFT_CLIP, None);

    for (coordinate, step) in [
        (0, 0.02),
        (0, -0.02),
        (1, 0.02),
        (2, 0.02),
        (2, -0.02),
        (3, -0.02),
    ] {
        let mut handles = START_CURVE;
        handles[coordinate] += step;
        let drawn = render_levels(CUSTOM, Some(handles));
        let gap = divergence(&reference, &drawn);
        assert!(
            gap < 0.04,
            "moving handle number {coordinate} by {step} left soft clip by {gap}"
        );
    }
}

#[test]
fn a_curve_that_is_not_zero_at_zero_still_leaves_silence_silent() {
    let mut distortion = custom_processor(25.0, RAISED_CURVE);
    assert_eq!(distortion.process_sample(0.0, 0), 0.0);
    assert_eq!(distortion.process_sample(0.0, 1), 0.0);
}

#[test]
fn moving_a_handle_reshapes_the_next_sample_and_keeps_handles_in_range() {
    let mut distortion = custom_processor(0.0, RAISED_CURVE);
    let raised = distortion.process_sample(1.25, 0);

    distortion.set_param("driveCurveY1", -1.0);
    distortion.set_param("driveCurveY2", -1.0);
    let lowered = distortion.process_sample(1.25, 0);
    assert!(
        (raised - lowered).abs() > 0.1,
        "the second curve never reached the table"
    );

    distortion.set_param("driveCurveY1", -7.0);
    distortion.set_param("driveCurveY2", f32::NAN);
    assert_eq!(
        distortion.process_sample(1.25, 0),
        lowered,
        "an out-of-range handle must clamp and a non-finite one must be ignored"
    );
}

#[test]
fn each_band_holds_its_own_curve() {
    let render_bands = |first: [f32; 4], second: [f32; 4]| {
        let mut instance = configure(CUSTOM, HARD_DRIVE, 2.0);
        instance.set_param("bandCount", 2.0);
        instance.set_param("crossoverFreq1", 200.0);
        instance.set_param("band1_distortionEnabled", 1.0);
        instance.set_param("band1_distortionMode", CUSTOM as f32);
        instance.set_param("band1_drive", HARD_DRIVE);
        set_curve(&mut instance, 0, true, first);
        set_curve(&mut instance, 1, true, second);
        render_stereo(&mut instance, 1.0).0
    };

    let different = render_bands(RAISED_CURVE, LOWERED_CURVE);
    for same in [
        render_bands(RAISED_CURVE, RAISED_CURVE),
        render_bands(LOWERED_CURVE, LOWERED_CURVE),
    ] {
        assert!(
            divergence(&different, &same) > 1e-3,
            "one band's curve is standing in for both"
        );
    }
}
