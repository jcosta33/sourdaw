//! Primitive and live-engine regression tests.

use super::primitives::{DelayLine, OnePole};
use super::ProofChamber;

const SR: f32 = 48_000.0;
const BLOCK: usize = 128;

/// The Decay EQ is told the tank's gain **per half-traversal**, which is
/// `decay * decay` and not `decay`.
///
/// Pinned as arithmetic rather than acoustically, and the distinction is
/// the point. Dropping the square is a *scale* error: every band still
/// lengthens when dragged up and shortens when dragged down, still moves
/// only its own part of the spectrum, and still tracks the Decay knob — so
/// every render-delta assertion in `decay_eq_parameter_surface.rs` stays
/// green while a declared 4.0x delivers about 1.6x. The only thing that can
/// catch it is the derivation, so the derivation is what is asserted.
///
/// The count: a sample entering the left half is multiplied by `decay`
/// inside that half (`damped_l * decay`) and again as it crosses into the
/// right (`right_in = diffused + left_tank_output * decay`). One EQ
/// application per half, two per round trip, four `decay` multiplies per
/// round trip — so `decay^2` per application, which makes the round trip
/// `decay^(4/m)` and the RT60 exactly `m` times longer.
#[test]
fn the_decay_eq_is_told_the_tanks_gain_per_half_traversal() {
    let mut left = [0.0_f32; BLOCK];
    let mut right = [0.0_f32; BLOCK];

    for decay in [0.2_f32, 0.5, 0.75, 0.9999] {
        let mut plate = ProofChamber::new(SR);
        plate.set_param("decay", decay);
        plate.process(&mut left, &mut right);
        assert!(
            (plate.decay_eq_base_gain - decay * decay).abs() < 1e-6,
            "decay {decay} should hand the stage {}, got {}",
            decay * decay,
            plate.decay_eq_base_gain
        );
    }

    // Freeze holds the tank at unity, so the stage is handed 1.0 and every
    // band designs at 0 dB: with no per-pass loss there is no decay rate
    // for a multiplier to be relative to, and a boost on a unity-gain loop
    // is a resonator rather than a longer tail.
    let mut frozen = ProofChamber::new(SR);
    frozen.set_param("decay", 0.5);
    frozen.set_param("freeze", 1.0);
    frozen.process(&mut left, &mut right);
    assert_eq!(frozen.decay_eq_base_gain, 1.0);
}

/// What `DelayLine::read` returns, pinned directly on the primitive.
///
/// `wet_onset_follows_predelay.rs` is the right instrument for #1547 — it
/// listens to the engine and notices the reverb is not there yet — and it
/// is blind to everything on this line that is not half a second long. A
/// one-sample shift in the argument's meaning does not move a rendered
/// onset past a 20 ms budget, and it is exactly what #1547 turned out to
/// be. So the contract is pinned where it is written.
///
/// Nothing here reads a delay-length constant. The line is fed a counting
/// ramp and asked what came back, which is the only way to distinguish
/// "`read(n)` means n" from "`read(n)` means n + 1" — the distinction the
/// whole issue was.
#[test]
fn read_counts_back_from_the_most_recently_written_sample() {
    let mut line = DelayLine::new(8);

    // Write 100, 101 … 107, so a returned value names the write that
    // produced it.
    for step in 0..8 {
        line.write(100.0 + step as f32);
    }

    assert_eq!(
        line.read(0),
        107.0,
        "read(0) must be the sample just written, not the oldest one the \
         line holds. Returning 100.0 here is #1547: on the pre-delay line \
         that is `sample_rate * 0.5` samples of silence instead of none."
    );
    for back in 0..8 {
        assert_eq!(
            line.read(back),
            107.0 - back as f32,
            "read({back}) must be {back} writes before the newest sample"
        );
    }

    // Past the end of the line the read saturates on the oldest sample
    // rather than wrapping round to a short delay.
    assert_eq!(line.read(7), 100.0);
    assert_eq!(line.read(8), 100.0, "read(len) must clamp, not alias to 0");
    assert_eq!(line.read(9_999), 100.0);
}

/// The pre-delay's zero case on the real line size, which is where the
/// half-second came from. A ring buffer's wrap is the thing that turns a
/// one-sample confusion into an audible defect, so it is exercised.
#[test]
fn a_full_length_line_still_returns_the_newest_sample_at_zero() {
    let len = (SR * 0.5) as usize;
    let mut line = DelayLine::new(len);

    // Fill the line more than once so `write_pos` has wrapped and the
    // slot `read(0)` used to land on holds something distinguishable.
    for step in 0..(len + 137) {
        line.write(step as f32 + 1.0);
    }

    let newest = (len + 137) as f32;
    assert_eq!(
        line.read(0),
        newest,
        "read(0) on a {len}-sample line returned a sample from {} writes \
         ago instead of the newest one",
        newest - line.read(0)
    );
    assert_eq!(line.read(1), newest - 1.0);
    assert_eq!(
        line.read(len - 1),
        newest - (len - 1) as f32,
        "the oldest addressable sample is len - 1 writes back"
    );
}

/// Magnitude of a `OnePole` at DC and at Nyquist, measured by driving the
/// real struct rather than derived from its coefficient.
///
/// A first-order lowpass is monotone between the two, so the ratio is the
/// filter's worst-case attenuation anywhere below Nyquist.
fn one_pole_extremes(coeff: f32) -> (f32, f32) {
    let settle = 200_000;

    let mut dc = OnePole::new(coeff);
    let mut dc_out = 0.0;
    for _ in 0..settle {
        dc_out = dc.process(1.0);
    }

    // Alternating +/-1 is Nyquist at any sample rate. The steady-state
    // magnitude is the peak of the alternating output.
    let mut nyquist = OnePole::new(coeff);
    let mut nyquist_out = 0.0_f32;
    for index in 0..settle {
        let input = if index % 2 == 0 { 1.0 } else { -1.0 };
        nyquist_out = nyquist.process(input);
    }

    (dc_out.abs(), nyquist_out.abs())
}

fn worst_case_attenuation_db(coeff: f32) -> f32 {
    let (dc, nyquist) = one_pole_extremes(coeff);
    if dc <= 0.0 || nyquist <= 0.0 {
        // A coefficient of 1.0 is a filter that never converges away from
        // its initial state: it passes nothing at all. That is the maximum
        // possible authority, not a broken measurement, so it is reported
        // as such rather than panicking here — the caller's assertion is
        // the one that should explain the failure.
        return f32::INFINITY;
    }
    -20.0 * (nyquist / dc).log10()
}

fn run_a_block(chamber: &mut ProofChamber) {
    let mut left = [0.0_f32; BLOCK];
    let mut right = [0.0_f32; BLOCK];
    left[0] = 1.0;
    right[0] = 1.0;
    chamber.process(&mut left, &mut right);
}

/// The input bandwidth filter's authority, measured on the **running**
/// engine.
///
/// #1546 decided that `bandwidth_filter: OnePole::new(1.0 - 0.9995)` stays
/// where the tank's `damping` moved, and the comment beside that line rests
/// the decision on a magnitude: applied once, outside any feedback path,
/// this filter takes a hundredth of a decibel off the top of the spectrum,
/// so it is not a voicing choice at all.
///
/// The first revision of this guard proved that by parsing the constructor
/// literal out of the source text — which proves nothing about the engine.
/// This file's own `left_damp: OnePole::new(0.3)` is the counter-example:
/// `process()` overwrites `.coeff` from `self.damping` at the top of every
/// block, so that literal is dead and a source parse would still have
/// vouched for it. Anything that gave the input filter a live coefficient
/// — a `process()`-time assignment, a new `set_param` arm — would have left
/// the parse green.
///
/// So the coefficient is read out of the engine after it has rendered, and
/// after every parameter the engine advertises has been driven across its
/// range. A `set_param` arm that reaches this filter moves the number and
/// reds here.
#[test]
fn the_input_bandwidth_filter_has_no_audible_authority_on_the_running_engine() {
    let mut chamber = ProofChamber::new(SR);
    run_a_block(&mut chamber);

    let after_render = chamber.bandwidth_filter.coeff;
    let attenuation = worst_case_attenuation_db(after_render);
    assert!(
        attenuation < 0.05,
        "after one render the input bandwidth filter removes up to \
         {attenuation:.4} dB (live coefficient {after_render:e}). It is \
         applied once per sample with no feedback around it, and the \
         comment beside its constructor line justifies leaving it at \
         Dattorro's 0.9995 on the grounds that a single pass at this \
         coefficient is inaudible. At this magnitude that is no longer \
         true, and the bandwidth value has become a voicing decision that \
         needs one."
    );

    // And no advertised parameter can hand it authority. This is the arm
    // the source parse could not see.
    let names: Vec<String> = chamber
        .param_names()
        .into_iter()
        .map(str::to_owned)
        .collect();
    assert!(
        names.len() >= 20,
        "param_names shrank to {} entries; the sweep below is only as \
         broad as this list",
        names.len()
    );
    for name in &names {
        for value in [0.0_f32, 0.5, 1.0, 20_000.0] {
            let mut probe = ProofChamber::new(SR);
            probe.set_param(name, value);
            run_a_block(&mut probe);
            let live = probe.bandwidth_filter.coeff;
            let attenuation = worst_case_attenuation_db(live);
            assert!(
                attenuation < 0.05,
                "writing {name}={value} gave the input bandwidth filter \
                 {attenuation:.4} dB of authority (live coefficient \
                 {live:e}). The input filter is not a user control, and the \
                 #1546 decision to leave it at Dattorro's 0.9995 assumes it \
                 stays inaudible."
            );
        }
    }
}

/// Anti-vacuity for the guard above: the measurement it uses has to be able
/// to report a filter that *does* have authority, or the threshold is
/// unfalsifiable.
#[test]
fn the_authority_measurement_reports_a_filter_that_is_actually_closed() {
    let open = worst_case_attenuation_db(1.0 - 0.9995);
    let closed = worst_case_attenuation_db(1.0 - 0.85);
    assert!(
        open < 0.05,
        "the shipped coefficient measures {open:.4} dB, which the guard \
         above would already have caught"
    );
    assert!(
        closed > 1.0,
        "a one-pole at coefficient 0.15 measured only {closed:.4} dB, so \
         the measurement cannot distinguish an open filter from a closed \
         one"
    );
}

/// The tank's damping seeds are dead literals, and the guard set depends on
/// knowing that: it is why `plate_default_damping.rs` measures the rendered
/// tail rather than reading `left_damp.coeff`, and why the guard above
/// reads its coefficient *after* a render instead of before one.
#[test]
fn process_overwrites_the_tank_damp_coefficients_and_leaves_the_input_filter_alone() {
    let mut chamber = ProofChamber::new(SR);
    let bandwidth_before = chamber.bandwidth_filter.coeff;

    chamber.set_param("damping", 0.62);
    // Not yet: `set_param` writes the field, `process` propagates it.
    assert_eq!(
        chamber.left_damp.coeff, 0.3,
        "the constructor seed changed without a render"
    );

    run_a_block(&mut chamber);
    assert_eq!(
        chamber.left_damp.coeff, 0.62,
        "process() did not push `damping` into the left tank filter"
    );
    assert_eq!(
        chamber.right_damp.coeff, 0.62,
        "process() did not push `damping` into the right tank filter"
    );
    assert_eq!(
        chamber.bandwidth_filter.coeff, bandwidth_before,
        "the input bandwidth filter is not on the per-block update path and \
         must not move when `damping` does"
    );
}
