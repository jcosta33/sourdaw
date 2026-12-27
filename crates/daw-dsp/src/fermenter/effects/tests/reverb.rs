//! Delay-line contract and plate reverb arrival tests.

use super::super::reverb::DelayLine;
use super::super::PlateReverb;
use super::SAMPLE_RATE;

// ── DelayLine (issue #1574) ────────────────────────────────────────────
// The plate's ring buffer had no test of its own, which is how four call
// sites read it a sample short for as long as they did. These pin the
// primitive's contract; `plate_wet_output_first_arrives_…` pins that the
// plate still spends it correctly.

#[test]
fn tick_emits_the_sample_stored_that_many_steps_earlier() {
    let delay = 4;
    let mut line = DelayLine::new(delay + 1);
    let inputs: Vec<f32> = (1..=12).map(|step| step as f32).collect();

    let emitted: Vec<f32> = inputs.iter().map(|x| line.tick(*x, delay)).collect();

    // The line starts empty, so the first `delay` steps emit its zeros.
    assert_eq!(&emitted[..delay], &[0.0, 0.0, 0.0, 0.0]);
    for step in delay..inputs.len() {
        assert_eq!(
            emitted[step],
            inputs[step - delay],
            "step {step} emitted {} instead of input {}",
            emitted[step],
            step - delay
        );
    }
}

#[test]
fn tick_holds_its_delay_across_buffer_wraparound() {
    let delay = 3;
    let mut line = DelayLine::new(delay + 1);

    // Forty steps over a four-slot buffer wraps ten times; the delay must
    // not drift by a sample at any of the wraps.
    let emitted: Vec<f32> = (0..40).map(|step| line.tick(step as f32, delay)).collect();

    for (step, &value) in emitted.iter().enumerate().skip(delay) {
        assert_eq!(value, (step - delay) as f32, "delay drifted at step {step}");
    }
}

#[test]
fn read_counts_back_from_the_write_cursor_not_from_the_newest_sample() {
    let mut line = DelayLine::new(8);
    for sample in [1.0, 2.0, 3.0, 4.0] {
        line.write(sample);
    }

    // `write` post-increments, so the cursor sits one past 4.0 and the
    // newest sample is `read(1)`, not `read(0)`.
    assert_eq!(line.read(0), 0.0);
    assert_eq!(line.read(1), 4.0);
    assert_eq!(line.read(2), 3.0);
    assert_eq!(line.read(4), 1.0);

    // #1574: a caller that writes first and then asks for a 4-step delay is
    // handed the 3-step-old sample instead. That is the whole defect, and it
    // is why the plate goes through `tick`/`allpass` rather than this pair.
    line.write(5.0);
    assert_eq!(line.read(4), 2.0);
}

#[test]
fn a_delay_longer_than_the_line_is_silently_clamped_to_what_fits() {
    let mut line = DelayLine::new(4);
    for sample in [1.0, 2.0, 3.0, 4.0] {
        line.write(sample);
    }

    // `read` clamps to `len - 1` rather than wrapping or panicking, so a
    // short line asked for a long delay quietly returns the longest it
    // holds. Lengthening a tap without resizing its buffer therefore does
    // nothing at all, silently — in a plate whose buffers are sized from the
    // same constants that name the taps, that is a live trap.
    assert_eq!(line.read(3), 2.0);
    assert_eq!(line.read(9), 2.0);
}

#[test]
fn allpass_delays_its_stored_term_by_the_full_length() {
    let delay = 5;
    let mut line = DelayLine::new(delay + 1);
    let inputs: Vec<f32> = (1..=15).map(|step| step as f32).collect();

    // A zero coefficient degenerates the Schroeder allpass to a plain
    // `delay`-sample delay, which is where an ordering slip would show.
    let emitted: Vec<f32> = inputs
        .iter()
        .map(|x| line.allpass(*x, delay, 0.0))
        .collect();

    for step in delay..inputs.len() {
        assert_eq!(
            emitted[step],
            inputs[step - delay],
            "step {step} emitted {} instead of input {}",
            emitted[step],
            step - delay
        );
    }
}

#[test]
fn plate_wet_output_first_arrives_at_the_sum_of_its_tank_lengths() {
    let mut plate = PlateReverb::new(SAMPLE_RATE);
    // Fully wet, so the output is the tank rather than the dry input, and a
    // non-zero decay so the input allpasses pass their feed-forward term.
    plate.set_params(0.5, 1.0, 0.5);
    // Both input allpasses and the tank allpass are feed-forward at step 0,
    // and the damping filter is instantaneous, so the only latency between
    // the impulse and each tank output is that tank's two delay lines.
    let left_arrival = plate.del1_len + plate.del2_len;
    let right_arrival = plate.del3_len + plate.del4_len;
    let frames = right_arrival + 1;

    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    for frame in 0..frames {
        let stimulus = if frame == 0 { 1.0 } else { 0.0 };
        let (l, r) = plate.process(stimulus, stimulus);
        left.push(l);
        right.push(r);
    }

    // Exact zeros: nothing has reached the tank output yet, so this reds by
    // the one sample per line that #1574 was losing. The audible descriptors
    // do not move — see the PR — so timing is the only honest guard here.
    assert!(
        left[..left_arrival].iter().all(|s| *s == 0.0),
        "left tank output before {left_arrival} was not silent"
    );
    assert_ne!(left[left_arrival], 0.0, "left tank output never arrived");
    assert!(
        right[..right_arrival].iter().all(|s| *s == 0.0),
        "right tank output before {right_arrival} was not silent"
    );
    assert_ne!(right[right_arrival], 0.0, "right tank output never arrived");
}

#[test]
fn each_plate_allpass_puts_its_own_length_into_the_echo_train() {
    let mut plate = PlateReverb::new(SAMPLE_RATE);
    // Arrival latency cannot see the allpass lengths: an allpass passes its
    // input through instantaneously at any non-zero coefficient, and at zero
    // decay the tank stops circulating because its feed is scaled by decay.
    // What does see them is where each allpass puts its *stored* term. Zero
    // damping makes the one-pole a passthrough, so the early response is a
    // sparse echo train rather than a smeared tail, and each allpass lands
    // its own length past the first arrival.
    plate.set_params(0.5, 1.0, 0.0);
    let left_arrival = plate.del1_len + plate.del2_len;
    let right_arrival = plate.del3_len + plate.del4_len;
    let frames = right_arrival + plate.apf4_len + 1;

    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    for frame in 0..frames {
        let stimulus = if frame == 0 { 1.0 } else { 0.0 };
        let (l, r) = plate.process(stimulus, stimulus);
        left.push(l);
        right.push(r);
    }

    // Sparse: the sample straight after the first arrival is silent, because
    // the next echo cannot come sooner than the shortest allpass.
    assert_eq!(left[left_arrival + 1], 0.0, "early response is not sparse");
    for (label, length) in [
        ("apf1", plate.apf1_len),
        ("apf2", plate.apf2_len),
        ("apf3", plate.apf3_len),
    ] {
        assert_ne!(
            left[left_arrival + length],
            0.0,
            "{label}'s stored term is missing from {}",
            left_arrival + length
        );
    }
    assert_ne!(
        right[right_arrival + plate.apf4_len],
        0.0,
        "apf4's stored term is missing from {}",
        right_arrival + plate.apf4_len
    );
    // None of 229, 173, 447 or 611 is a sum of the others, so each echo
    // position identifies one allpass and driving a line with a *shorter*
    // length than its own empties that line's slot.
    //
    // Two things this deliberately does not catch, both measured rather than
    // assumed. Driving a line with a length longer than its own buffer is a
    // no-op, because `read` clamps — see
    // `a_delay_longer_than_the_line_is_silently_clamped_to_what_fits`.
    // And exchanging `APF1_LEN` with `APF2_LEN` coherently, buffer and tap
    // together, leaves the whole crate green: the two input allpasses share
    // a coefficient and sit in series with no feedback around them, so they
    // are an LTI cascade and the exchange is the same filter.
}
