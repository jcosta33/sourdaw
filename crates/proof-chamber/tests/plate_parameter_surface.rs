//! Rendered Plate parameter response and constructor-default parity.

#![allow(clippy::unwrap_used, reason = "tests assert by unwrapping")]

use proof_chamber::ProofChamberInstance;

#[path = "support/plate_fine_structure.rs"]
mod plate_fine_structure;

const SAMPLE_RATE: f32 = 48_000.0;
const BLOCK: usize = 128;
const PLATE: f32 = 0.0;

const DEFAULT_EARLY_LATE: f32 = 0.4;
const DEFAULT_DIFFUSION: f32 = 0.75;
const DEFAULT_DENSITY: f32 = 1.0;
const DEFAULT_SIZE: f32 = 0.75;
const DEFAULT_GRAVITY: f32 = 0.5;
const DEFAULT_SATURATION_CURVE: f32 = 0.0;

const STIMULUS_FRAMES: usize = 4_000;
const STIMULUS_HZ: f32 = 220.0;
/// High enough that the saturation curves separate instead of sharing their
/// near-linear response to a small signal.
const STIMULUS_AMPLITUDE: f32 = 0.9;

const RENDER_FRAMES: usize = 96_000;

/// The tank tail window after the early-reflection span.
const TANK_TAIL_START: usize = STIMULUS_FRAMES + 24_000;
const TANK_TAIL_END: usize = STIMULUS_FRAMES + 48_000;

/// The span containing the early reflections.
const EARLY_REFLECTION_END: usize = 4_800;

fn stimulus(index: usize) -> f32 {
    if index >= STIMULUS_FRAMES {
        return 0.0;
    }
    let phase = index as f32 / SAMPLE_RATE * STIMULUS_HZ * std::f32::consts::TAU;
    STIMULUS_AMPLITUDE * phase.sin()
}

type ParamWrite = (&'static str, f32);

fn process_block(instance: &mut ProofChamberInstance, input: &[f32; BLOCK]) -> [f32; BLOCK] {
    let ptr = instance.process(input, input, BLOCK as u32);
    assert!(!ptr.is_null(), "process returned a null buffer");

    let mut output = [0.0_f32; BLOCK];
    for (i, sample) in output.iter_mut().enumerate() {
        // SAFETY: `ptr` is the instance's `out_left`, an initialised buffer of
        // `PROOF_CHAMBER_BLOCK_FRAMES` samples allocated at construction and
        // never resized; `i < BLOCK`, and nothing writes the instance before
        // this read.
        *sample = unsafe { *ptr.add(i) };
    }
    output
}

/// Render the stimulus through `instance` and return its output, checking
/// every sample is finite.
fn render_plate(instance: &mut ProofChamberInstance) -> Vec<f32> {
    let mut output = Vec::with_capacity(RENDER_FRAMES);
    let mut index = 0;
    while index < RENDER_FRAMES {
        let input: [f32; BLOCK] = std::array::from_fn(|i| stimulus(index + i));
        output.extend_from_slice(&process_block(instance, &input));
        index += BLOCK;
    }

    for (i, sample) in output.iter().enumerate() {
        assert!(
            sample.is_finite(),
            "non-finite output sample at {i}: {sample}"
        );
    }
    output
}

fn render(writes: &[ParamWrite]) -> Vec<f32> {
    let mut instance = ProofChamberInstance::new(SAMPLE_RATE);
    instance.set_param("algorithm", PLATE);
    instance.set_param("mix", 1.0);
    for &(name, value) in writes {
        instance.set_param(name, value);
    }
    render_plate(&mut instance)
}

fn rms(window: &[f32]) -> f32 {
    if window.is_empty() {
        return 0.0;
    }
    let sum: f64 = window.iter().map(|s| f64::from(*s) * f64::from(*s)).sum();
    (sum / window.len() as f64).sqrt() as f32
}

fn tail_rms(output: &[f32]) -> f32 {
    rms(&output[TANK_TAIL_START..TANK_TAIL_END.min(output.len())])
}

fn early_rms(output: &[f32]) -> f32 {
    rms(&output[..EARLY_REFLECTION_END.min(output.len())])
}

/// Coarse cross-platform invariants of the untouched Plate render: level,
/// total energy and start, whose exact sample bits vary with platform math.
struct RenderShape {
    peak: f32,
    rms: f32,
    onset: usize,
}

/// Index of the first sample above 1e-6.
///
/// The threshold is absolute, so a level change moves the RMS scalar and not
/// this one, keeping the two failures separable.
fn shape(output: &[f32]) -> RenderShape {
    let peak = output.iter().fold(0.0_f32, |a, b| a.max(b.abs()));
    let rms = (output.iter().map(|s| s * s).sum::<f32>() / output.len() as f32).sqrt();
    let onset = output
        .iter()
        .position(|s| s.abs() > 1e-6)
        .unwrap_or(output.len());
    RenderShape { peak, rms, onset }
}

/// Level tolerance in dB for the amplitude scalars: wide enough for platform
/// math differences, tight enough to catch an audible level change.
const SHAPE_LEVEL_TOLERANCE_DB: f32 = 0.1;

/// Onset tolerance in samples: platform math may move the first audible sample
/// by a few samples, while a Pre-Delay or scheduling fault moves it by thousands.
const SHAPE_ONSET_TOLERANCE: usize = 4;

fn assert_shape(actual: &RenderShape, expected: &RenderShape, label: &str) {
    let peak_db = 20.0 * (actual.peak / expected.peak).log10();
    assert!(
        peak_db.abs() < SHAPE_LEVEL_TOLERANCE_DB,
        "{label}: peak {:e} against pinned {:e} ({peak_db:+.4} dB); \
         tolerance ±{SHAPE_LEVEL_TOLERANCE_DB} dB",
        actual.peak,
        expected.peak
    );

    let rms_db = 20.0 * (actual.rms / expected.rms).log10();
    assert!(
        rms_db.abs() < SHAPE_LEVEL_TOLERANCE_DB,
        "{label}: full-buffer RMS {:e} against pinned {:e} ({rms_db:+.4} dB); \
         tolerance ±{SHAPE_LEVEL_TOLERANCE_DB} dB",
        actual.rms,
        expected.rms
    );

    assert!(
        actual.onset.abs_diff(expected.onset) <= SHAPE_ONSET_TOLERANCE,
        "{label}: first sample above 1e-6 at {} against pinned {} ({} samples); \
         tolerance {SHAPE_ONSET_TOLERANCE} samples",
        expected.onset,
        actual.onset,
        actual.onset.abs_diff(expected.onset)
    );
}

fn max_delta(a: &[f32], b: &[f32]) -> f32 {
    a.iter()
        .zip(b.iter())
        .fold(0.0_f32, |acc, (x, y)| acc.max((x - y).abs()))
}

fn identical(a: &[f32], b: &[f32]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .all(|(x, y)| x.to_bits() == y.to_bits())
}

/// Level, total energy and start of the untouched Plate render. Its
/// recirculating delay and filter math varies in the last sample bits with
/// platform transcendentals while preserving these audible invariants.
const UNTOUCHED_PLATE_SHAPE: RenderShape = RenderShape {
    peak: 9.953_05e-1,
    rms: 1.2303977e-1,
    onset: 1,
};

#[test]
fn early_late_moves_energy_from_the_tank_into_the_reflections() {
    let all_early = render(&[("early_late", 0.0)]);
    let all_late = render(&[("early_late", 1.0)]);

    // The reflections have no feedback path, so only the tank can ring in the
    // tail window.
    let early_tail = tail_rms(&all_early);
    let late_tail = tail_rms(&all_late);
    assert!(
        late_tail > early_tail * 20.0,
        "early_late=1 tail RMS {late_tail:e} must exceed 20 × early_late=0 \
         tail RMS {early_tail:e}"
    );

    // The early-reflection span shows the opposite relationship.
    let early_head = early_rms(&all_early);
    let late_head = early_rms(&all_late);
    assert!(
        early_head > late_head * 2.0,
        "early_late=0 head RMS {early_head:e} must exceed 2 × early_late=1 \
         head RMS {late_head:e}"
    );
}

#[test]
fn early_late_is_monotone_across_its_interior() {
    // Interior settings distinguish a continuous control from an
    // endpoint-only switch.
    let mut previous = tail_rms(&render(&[("early_late", 0.2)]));
    for step in [0.4_f32, 0.6, 0.8] {
        let current = tail_rms(&render(&[("early_late", step)]));
        assert!(
            current > previous * 1.15,
            "early_late={step} tail RMS {current:e} must exceed 1.15 × the \
             previous step's {previous:e}"
        );
        previous = current;
    }
}

#[test]
fn early_late_defaults_to_the_documented_value() {
    let untouched = render(&[]);
    let explicit = render(&[("early_late", DEFAULT_EARLY_LATE)]);
    assert!(
        identical(&untouched, &explicit),
        "untouched Plate must match explicit early_late={DEFAULT_EARLY_LATE}; \
         peak difference {:e}",
        max_delta(&untouched, &explicit)
    );

    // The default must differ from an endpoint for this parity to be informative.
    let extreme = render(&[("early_late", 1.0)]);
    assert!(
        !identical(&untouched, &extreme),
        "untouched Plate must differ from explicit early_late=1.0"
    );
}

#[test]
fn out_of_range_diffusion_renders_as_the_clamped_endpoint() {
    for (out_of_range, endpoint) in [(2.0_f32, 1.0), (-1.0, 0.0)] {
        let beyond = render(&[("diffusion", out_of_range)]);
        let at_the_endpoint = render(&[("diffusion", endpoint)]);
        assert!(
            identical(&beyond, &at_the_endpoint),
            "diffusion {out_of_range} must render identically to clamped \
             diffusion {endpoint}; peak difference {:e}",
            max_delta(&beyond, &at_the_endpoint)
        );
    }

    let dark = render(&[("diffusion", 0.0)]);
    let bright = render(&[("diffusion", 1.0)]);
    let endpoint_delta = max_delta(&dark, &bright);
    assert!(
        !identical(&dark, &bright),
        "diffusion endpoints 0.0 and 1.0 must differ; peak difference {endpoint_delta:e}"
    );

    let near_top = render(&[("diffusion", 0.9)]);
    let near_top_delta = max_delta(&near_top, &bright);
    assert!(
        !identical(&near_top, &bright),
        "diffusion 0.9 must differ from diffusion 1.0; peak difference {near_top_delta:e}"
    );

    let near_bottom = render(&[("diffusion", 0.1)]);
    let near_bottom_delta = max_delta(&near_bottom, &dark);
    assert!(
        !identical(&near_bottom, &dark),
        "diffusion 0.1 must differ from diffusion 0.0; peak difference {near_bottom_delta:e}"
    );
}

#[test]
fn diffusion_defaults_to_the_documented_value() {
    let untouched = render(&[]);
    let explicit = render(&[("diffusion", DEFAULT_DIFFUSION)]);
    assert!(
        identical(&untouched, &explicit),
        "untouched Plate must match explicit diffusion={DEFAULT_DIFFUSION}; \
         peak difference {:e}",
        max_delta(&untouched, &explicit)
    );

    let full_open = render(&[("diffusion", 1.0)]);
    assert!(
        !identical(&untouched, &full_open),
        "untouched Plate must differ from explicit diffusion=1.0"
    );
}

/// Saturation on, and hard enough into the tank that the curves separate.
const SATURATING: [ParamWrite; 2] = [("saturation", 1.0), ("decay", 0.9)];

fn render_with_curve(curve: f32) -> Vec<f32> {
    let mut writes = SATURATING.to_vec();
    writes.push(("saturation_type", curve));
    render(&writes)
}

#[test]
fn every_saturation_curve_renders_differently() {
    let tanh = render_with_curve(0.0);
    let chebyshev = render_with_curve(1.0);
    let hard_clip = render_with_curve(2.0);

    // All three pairs distinguish a selected curve from one whose index is
    // clamped to 1.
    for (left, right, names) in [
        (&tanh, &chebyshev, "tanh vs chebyshev"),
        (&chebyshev, &hard_clip, "chebyshev vs hard clip"),
        (&tanh, &hard_clip, "tanh vs hard clip"),
    ] {
        let delta = max_delta(left, right);
        assert!(
            delta > 1e-4,
            "saturation curves {names} must differ by more than 1e-4 peak; \
             observed {delta:e}"
        );
    }
}

#[test]
fn saturation_curve_does_nothing_while_saturation_is_off() {
    // The saturation switch gates the curve selection, so a disabled
    // saturation path must ignore the curve.
    let off_tanh = render(&[
        ("saturation", 0.0),
        ("decay", 0.9),
        ("saturation_type", 0.0),
    ]);
    let off_clip = render(&[
        ("saturation", 0.0),
        ("decay", 0.9),
        ("saturation_type", 2.0),
    ]);
    assert!(
        identical(&off_tanh, &off_clip),
        "saturation_type 0.0 and 2.0 must render identically with saturation=0.0; \
         peak difference {:e}",
        max_delta(&off_tanh, &off_clip)
    );
}

#[test]
fn saturation_curve_defaults_to_tanh() {
    let untouched = render(&SATURATING);
    let explicit = render_with_curve(DEFAULT_SATURATION_CURVE);
    assert!(
        identical(&untouched, &explicit),
        "untouched Plate must match explicit saturation_type={DEFAULT_SATURATION_CURVE}; \
         peak difference {:e}",
        max_delta(&untouched, &explicit)
    );
}

#[test]
fn density_renders_differently_at_interior_settings() {
    // Interior settings distinguish a continuous density control from an
    // endpoint-only switch.
    let sparse = render(&[("density", 0.25)]);
    let middle = render(&[("density", 0.5)]);
    let dense = render(&[("density", 0.75)]);

    for (left, right, names) in [
        (&sparse, &middle, "0.25 vs 0.50"),
        (&middle, &dense, "0.50 vs 0.75"),
    ] {
        let delta = max_delta(left, right);
        assert!(
            delta > 1e-4,
            "density {names} must differ by more than 1e-4 peak; observed {delta:e}"
        );
    }
}

#[test]
fn density_defaults_to_full_cross_coupling() {
    let untouched = render(&[]);
    let explicit = render(&[("density", DEFAULT_DENSITY)]);
    assert!(
        identical(&untouched, &explicit),
        "untouched Plate must match explicit density={DEFAULT_DENSITY}; \
         peak difference {:e}",
        max_delta(&untouched, &explicit)
    );

    let sparse = render(&[("density", 0.0)]);
    assert!(
        !identical(&untouched, &sparse),
        "untouched Plate must differ from explicit density=0.0"
    );
}

#[test]
fn size_renders_differently_at_interior_settings() {
    // Interior settings distinguish a continuous room-size control from an
    // endpoint-only switch.
    let small = render(&[("size", 0.25)]);
    let middle = render(&[("size", 0.5)]);
    let large = render(&[("size", 0.75)]);

    for (left, right, names) in [
        (&small, &middle, "0.25 vs 0.50"),
        (&middle, &large, "0.50 vs 0.75"),
    ] {
        let delta = max_delta(left, right);
        assert!(
            delta > 1e-4,
            "size {names} must differ by more than 1e-4 peak; observed {delta:e}"
        );
    }
}

#[test]
fn size_defaults_to_the_documented_value() {
    let untouched = render(&[]);
    let explicit = render(&[("size", DEFAULT_SIZE)]);
    assert!(
        identical(&untouched, &explicit),
        "untouched Plate must match explicit size={DEFAULT_SIZE}; \
         peak difference {:e}",
        max_delta(&untouched, &explicit)
    );

    let half = render(&[("size", 0.5)]);
    assert!(
        !identical(&untouched, &half),
        "untouched Plate must differ from explicit size=0.5; peak difference {:e}",
        max_delta(&untouched, &half)
    );
}

#[test]
fn size_reset_restores_the_documented_default() {
    let mut instance = ProofChamberInstance::new(SAMPLE_RATE);
    instance.set_param("size", 0.2);
    instance.reset();
    instance.set_param("mix", 1.0);

    let reset_render = render_plate(&mut instance);
    let untouched = render(&[]);
    let explicit = render(&[("size", DEFAULT_SIZE)]);

    assert!(
        identical(&reset_render, &untouched),
        "Plate reset after setting size=0.2 must render identically to the \
         untouched default; \
         peak difference {:e}",
        max_delta(&reset_render, &untouched)
    );
    assert!(
        identical(&reset_render, &explicit),
        "Plate reset after setting size=0.2 must render identically to \
         explicit size={DEFAULT_SIZE}; \
         peak difference {:e}",
        max_delta(&reset_render, &explicit)
    );
}

#[test]
fn gravity_renders_differently_at_interior_settings() {
    // Interior points on both sides of the default distinguish a continuous
    // tilt from an endpoint-only or one-sided response.
    let swell = render(&[("gravity", -0.5)]);
    let low = render(&[("gravity", 0.0)]);
    let default_side = render(&[("gravity", 0.5)]);
    let normal = render(&[("gravity", 1.0)]);

    for (left, right, names) in [
        (&swell, &low, "-0.50 vs 0.00"),
        (&low, &default_side, "0.00 vs 0.50"),
        (&default_side, &normal, "0.50 vs 1.00"),
    ] {
        let delta = max_delta(left, right);
        assert!(
            delta > 1e-4,
            "gravity {names} must differ by more than 1e-4 peak; observed {delta:e}"
        );
    }
}

#[test]
fn gravity_spans_the_whole_declared_range() {
    let bottom = render(&[("gravity", -1.0)]);
    let top = render(&[("gravity", 1.0)]);
    let delta = max_delta(&bottom, &top);

    assert!(
        delta > 1e-3,
        "gravity -1.0 and 1.0 must differ by more than 1e-3 peak; observed {delta:e}"
    );
}

#[test]
fn gravity_defaults_to_the_documented_value() {
    let untouched = render(&[]);
    let explicit = render(&[("gravity", DEFAULT_GRAVITY)]);
    assert!(
        identical(&untouched, &explicit),
        "untouched Plate must match explicit gravity={DEFAULT_GRAVITY}; \
         peak difference {:e}",
        max_delta(&untouched, &explicit)
    );

    let swell = render(&[("gravity", -1.0)]);
    assert!(
        !identical(&untouched, &swell),
        "untouched Plate must differ from explicit gravity=-1.0"
    );
}

#[test]
fn the_untouched_plate_keeps_its_cross_platform_level_energy_and_start_shape() {
    let output = render(&[]);

    assert_shape(
        &shape(&output),
        &UNTOUCHED_PLATE_SHAPE,
        "the untouched plate",
    );
    plate_fine_structure::assert_matches(&output, "the untouched plate");
}

#[test]
fn the_fine_structure_anchor_rejects_polarity_and_one_sample_timing_changes() {
    let output = render(&[]);
    plate_fine_structure::assert_matches(&output, "the retained plate render");

    let negated: Vec<f32> = output.iter().map(|sample| -*sample).collect();
    assert!(
        !plate_fine_structure::matches(&negated),
        "signed fine-structure anchor matched a polarity-inverted render"
    );

    let mut shifted = vec![0.0; output.len()];
    shifted[1..].copy_from_slice(&output[..output.len() - 1]);
    assert!(
        !plate_fine_structure::matches(&shifted),
        "signed fine-structure anchor matched a render shifted one sample later"
    );
}

#[test]
fn gravity_leaves_the_tank_stable_at_both_extremes() {
    for setting in [-1.0_f32, 1.0] {
        let output = render(&[("gravity", setting)]);
        let early = early_rms(&output);
        let tail = tail_rms(&output);
        assert!(
            tail < early,
            "gravity {setting} tail RMS {tail:e} must be below early RMS {early:e}"
        );
    }
}

#[test]
fn the_plate_advertises_early_late_saturation_type_and_density() {
    let mut instance = ProofChamberInstance::new(SAMPLE_RATE);
    instance.set_param("algorithm", PLATE);
    let advertised = instance.get_param_names();

    for name in ["early_late", "saturation_type", "density"] {
        assert!(
            advertised.contains(&format!("\"{name}\"")),
            "Plate parameter list {advertised} must advertise {name}"
        );
    }
}

#[test]
fn freeze_clearing_restores_shimmer_without_resending_shimmer() {
    // Shimmer is derived from shimmer && !freeze at process time, so clearing
    // freeze resumes it without another shimmer write.
    let shimmer_on = render(&[
        ("shimmer", 1.0),
        ("shimmer_amount", 0.9),
        ("shimmer_pitch", 0.8),
    ]);
    let freeze_cycled = render(&[
        ("shimmer", 1.0),
        ("shimmer_amount", 0.9),
        ("shimmer_pitch", 0.8),
        ("freeze", 1.0),
        ("freeze", 0.0),
    ]);
    let shimmer_off = render(&[
        ("shimmer", 0.0),
        ("shimmer_amount", 0.9),
        ("shimmer_pitch", 0.8),
    ]);

    assert_eq!(
        max_delta(&freeze_cycled, &shimmer_on),
        0.0,
        "after freeze clears, shimmer must render bit-identically to shimmer \
         held on; peak difference {:e}",
        max_delta(&freeze_cycled, &shimmer_on)
    );
    let delta_against_off = max_delta(&freeze_cycled, &shimmer_off);
    assert!(
        delta_against_off > 1e-3,
        "shimmer must sound after freeze clears; peak difference against \
         shimmer=0.0 is {delta_against_off:e}, which must exceed 1e-3"
    );
}

#[test]
fn streaming_freeze_cycle_restores_shimmer_tail_without_resending_shimmer() {
    // Toggling freeze off during streaming must resume shimmer bit-identically
    // to an explicit shimmer write and audibly differ from shimmer being off.
    let mut instance_resumed = ProofChamberInstance::new(SAMPLE_RATE);
    instance_resumed.set_param("algorithm", PLATE);
    instance_resumed.set_param("mix", 1.0);
    instance_resumed.set_param("shimmer", 1.0);
    instance_resumed.set_param("shimmer_amount", 0.9);
    instance_resumed.set_param("shimmer_pitch", 0.8);

    let mut instance_explicit_shimmer = ProofChamberInstance::new(SAMPLE_RATE);
    instance_explicit_shimmer.set_param("algorithm", PLATE);
    instance_explicit_shimmer.set_param("mix", 1.0);
    instance_explicit_shimmer.set_param("shimmer", 1.0);
    instance_explicit_shimmer.set_param("shimmer_amount", 0.9);
    instance_explicit_shimmer.set_param("shimmer_pitch", 0.8);

    let mut instance_shimmer_off = ProofChamberInstance::new(SAMPLE_RATE);
    instance_shimmer_off.set_param("algorithm", PLATE);
    instance_shimmer_off.set_param("mix", 1.0);
    instance_shimmer_off.set_param("shimmer", 1.0);
    instance_shimmer_off.set_param("shimmer_amount", 0.9);
    instance_shimmer_off.set_param("shimmer_pitch", 0.8);

    let mut output_resumed = Vec::with_capacity(RENDER_FRAMES);
    let mut output_explicit = Vec::with_capacity(RENDER_FRAMES);
    let mut output_off = Vec::with_capacity(RENDER_FRAMES);

    let mut index = 0;
    while index < RENDER_FRAMES {
        if index == 16_000 {
            instance_resumed.set_param("freeze", 1.0);
            instance_explicit_shimmer.set_param("freeze", 1.0);
            instance_shimmer_off.set_param("freeze", 1.0);
        } else if index == 32_000 {
            instance_resumed.set_param("freeze", 0.0);
            instance_explicit_shimmer.set_param("freeze", 0.0);
            instance_explicit_shimmer.set_param("shimmer", 1.0);
            instance_shimmer_off.set_param("freeze", 0.0);
            instance_shimmer_off.set_param("shimmer", 0.0);
        }

        let input: [f32; BLOCK] = std::array::from_fn(|i| stimulus(index + i));
        output_resumed.extend_from_slice(&process_block(&mut instance_resumed, &input));
        output_explicit.extend_from_slice(&process_block(&mut instance_explicit_shimmer, &input));
        output_off.extend_from_slice(&process_block(&mut instance_shimmer_off, &input));

        index += BLOCK;
    }

    assert_eq!(
        max_delta(&output_resumed, &output_explicit),
        0.0,
        "after freeze clears during streaming, shimmer must render bit-identically \
         to an explicit shimmer=1.0 write; peak difference \
         {:e}",
        max_delta(&output_resumed, &output_explicit)
    );
    let delta = max_delta(&output_resumed, &output_off);
    assert!(
        delta > 1e-3,
        "shimmer tail must sound after freeze clears; peak difference against \
         shimmer=0.0 is {delta:e}, which must exceed 1e-3"
    );
}

#[test]
fn freeze_disables_shimmer_while_frozen() {
    // Freeze must suppress shimmer so recirculating audio does not pitch-shift
    // in the lossless freeze loop.
    let mut instance_shimmer = ProofChamberInstance::new(SAMPLE_RATE);
    instance_shimmer.set_param("algorithm", PLATE);
    instance_shimmer.set_param("mix", 1.0);
    // Both instances render the initial stimulus with shimmer off.
    instance_shimmer.set_param("shimmer", 0.0);
    instance_shimmer.set_param("shimmer_amount", 0.9);
    instance_shimmer.set_param("shimmer_pitch", 0.8);

    let mut instance_no_shimmer = ProofChamberInstance::new(SAMPLE_RATE);
    instance_no_shimmer.set_param("algorithm", PLATE);
    instance_no_shimmer.set_param("mix", 1.0);
    instance_no_shimmer.set_param("shimmer", 0.0);
    instance_no_shimmer.set_param("shimmer_amount", 0.9);
    instance_no_shimmer.set_param("shimmer_pitch", 0.8);

    let mut out_shimmer = Vec::with_capacity(32_000);
    let mut out_no_shimmer = Vec::with_capacity(32_000);

    let mut index = 0;
    while index < 32_000 {
        if index == 16_000 {
            instance_shimmer.set_param("freeze", 1.0);
            instance_shimmer.set_param("shimmer", 1.0);

            instance_no_shimmer.set_param("freeze", 1.0);
            instance_no_shimmer.set_param("shimmer", 0.0);
        }

        let input: [f32; BLOCK] = std::array::from_fn(|i| stimulus(index + i));
        out_shimmer.extend_from_slice(&process_block(&mut instance_shimmer, &input));
        out_no_shimmer.extend_from_slice(&process_block(&mut instance_no_shimmer, &input));

        index += BLOCK;
    }

    assert_eq!(
        max_delta(
            &out_shimmer[16_000..32_000],
            &out_no_shimmer[16_000..32_000]
        ),
        0.0,
        "enabling shimmer while freeze=1.0 must leave frames 16_000..32_000 \
         unchanged; peak difference {:e}",
        max_delta(
            &out_shimmer[16_000..32_000],
            &out_no_shimmer[16_000..32_000]
        )
    );
}
