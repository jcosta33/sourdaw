//! Tapped delay line producing the early-reflection portion of a reverb.
//!
//! Shared by the FDN engines and the plate so that `early_late` means one
//! thing across the Dutch Oven rather than one thing per engine. Without an
//! arm for it, the Early/Late knob — which the panel drives and which
//! reaches Rust intact — would fall through a plate's default match arm and
//! do nothing on the *default* algorithm. Sharing the stage keeps the
//! control consistent on every algorithm with an early-reflection stage.
//!
//! RT-safe once constructed: `process` and `update_room_size` index a
//! preallocated buffer and a fixed tap table, and neither allocates, locks nor
//! blocks. The allocation happens in `new`, alongside every other delay line
//! the engines build at construction time.

/// Number of simulated first reflections.
///
/// Derived from `TAP_TIMES_MS` rather than written down twice: the two must
/// agree, and a literal here would let them drift.
const TAP_COUNT: usize = TAP_TIMES_MS.len();

/// Arrival times of the modelled reflections, in milliseconds, before the
/// room-size scaling in `tap_delay`. Irregularly spaced so the pattern does
/// not ring at a single frequency.
const TAP_TIMES_MS: [f32; 12] = [
    1.0, 3.2, 5.1, 7.8, 11.3, 15.7, 20.4, 26.1, 33.0, 41.2, 52.8, 67.0,
];

/// Longest reflection the buffer can hold, in seconds.
const MAX_DELAY_SECONDS: f32 = 0.1;

/// Delay of tap `index` in samples for a given room size, clamped into the
/// buffer. Single source of the mapping so `new` and `update_room_size`
/// cannot disagree about where a tap sits, since both call this function
/// rather than copying its expression.
fn tap_delay(index: usize, sample_rate: f32, room_size: f32, buffer_len: usize) -> usize {
    // First reflection arrives 5–50 ms out depending on room size.
    let base_delay_ms = 5.0 + room_size * 45.0;
    let delay =
        ((TAP_TIMES_MS[index] * room_size + base_delay_ms * 0.1) / 1000.0 * sample_rate) as usize;
    delay.min(buffer_len.saturating_sub(1))
}

/// Gain of tap `index`: reflections thin out as `1/sqrt(t)`, with alternating
/// signs so the summed pattern decorrelates rather than combing.
fn tap_gain(index: usize) -> f32 {
    let magnitude = 0.7 / (1.0 + (index as f32) * 0.3).sqrt();
    if index.is_multiple_of(2) {
        magnitude
    } else {
        -magnitude
    }
}

pub struct EarlyReflections {
    buffer: Vec<f32>,
    write_pos: usize,
    /// `(delay_samples, gain)` per reflection.
    taps: [(usize, f32); TAP_COUNT],
    len: usize,
}

impl EarlyReflections {
    pub fn new(sample_rate: f32, room_size: f32) -> Self {
        let len = ((sample_rate * MAX_DELAY_SECONDS) as usize).max(2);
        let mut taps = [(0usize, 0.0f32); TAP_COUNT];
        for (index, tap) in taps.iter_mut().enumerate() {
            *tap = (
                tap_delay(index, sample_rate, room_size, len),
                tap_gain(index),
            );
        }

        Self {
            buffer: vec![0.0; len],
            write_pos: 0,
            taps,
            len,
        }
    }

    #[inline]
    pub fn process(&mut self, input: f32) -> f32 {
        self.buffer[self.write_pos] = input;
        self.write_pos = (self.write_pos + 1) % self.len;

        let mut sum = 0.0_f32;
        for &(delay, gain) in &self.taps {
            // The write above post-increments, so `write_pos - 1` holds the sample
            // that just arrived and a delay of `delay` counts back from there.
            // Counting from `write_pos` instead would make every reflection arrive
            // one sample early. At room size 0.5, tap 0 requests 156 samples and
            // would deliver its first non-zero at 155; the plate's default room
            // size 0.75 requests 222 and delivers at 221. It shifts the early
            // pattern by one sample.
            //
            // The shortest reflection is 0.5 ms out at Size 0 because `tap_delay`
            // never returns 0, so this path cannot alias a zero delay to the
            // buffer length the way the pre-delay can. It still counts from the
            // same place as every other read so the expression has one meaning,
            // and leaving one copy of the defective expression behind would
            // invite the next caller to copy it.
            //
            // `.min(self.len - 1)` is load-bearing. Without it the subtraction
            // can underflow for an out-of-range delay, and before this clamp the
            // line was safe only because both production writers of `taps` route
            // through `tap_delay`, which clamps. The clamp belongs where the read
            // is, not in every producer of a tap position: a future caller that
            // sets a tap directly would otherwise panic on the audio thread. The
            // guard below sets taps directly to catch the clamp going missing.
            let pos = (self.write_pos + self.len - 1 - delay.min(self.len - 1)) % self.len;
            sum += self.buffer[pos] * gain;
        }
        sum
    }

    /// Return to the state `new` leaves behind, reusing the buffer it already
    /// owns.
    ///
    /// The tap table is rebuilt from the same two functions the constructor
    /// uses rather than from `update_room_size`, which only moves the delays:
    /// a reset that left the gains alone would be a reset only for as long as
    /// nothing ever writes them.
    pub fn reset(&mut self, sample_rate: f32, room_size: f32) {
        self.buffer.fill(0.0);
        self.write_pos = 0;
        for (index, tap) in self.taps.iter_mut().enumerate() {
            *tap = (
                tap_delay(index, sample_rate, room_size, self.len),
                tap_gain(index),
            );
        }
    }

    pub fn update_room_size(&mut self, sample_rate: f32, room_size: f32) {
        let len = self.len;
        for (index, tap) in self.taps.iter_mut().enumerate() {
            tap.0 = tap_delay(index, sample_rate, room_size, len);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: f32 = 1_000.0;

    /// Drive one tap and silence the rest, so `process` returns exactly what
    /// that tap read.
    fn single_tap(reflections: &mut EarlyReflections, delay: usize) {
        for tap in reflections.taps.iter_mut() {
            *tap = (0, 0.0);
        }
        reflections.taps[0] = (delay, 1.0);
    }

    /// Feed `1.0, 2.0, …` and return the last sample out, so a returned value
    /// names the write that produced it.
    fn ramp_through(reflections: &mut EarlyReflections, writes: usize) -> f32 {
        let mut out = 0.0;
        for step in 1..=writes {
            out = reflections.process(step as f32);
        }
        out
    }

    /// The tap positions mean sample delays, measured on the line rather than
    /// read off `tap_delay`.
    ///
    /// Counting back from `write_pos` after `process` advanced it would make
    /// every reflection arrive one sample early. A test that asserted
    /// `tap_delay` returned the right number would stay green — the tap table
    /// would be right while the read was wrong.
    #[test]
    fn a_tap_reads_the_sample_written_that_many_steps_ago() {
        let mut reflections = EarlyReflections::new(SR, 0.5);
        let len = reflections.len;

        for delay in [0_usize, 1, 7, 40] {
            let mut probe = EarlyReflections::new(SR, 0.5);
            single_tap(&mut probe, delay);
            let out = ramp_through(&mut probe, len);
            assert_eq!(
                out,
                (len - delay) as f32,
                "a tap at {delay} should read the sample written {delay} steps \
                 before the newest one. Reading one early is #1547's second \
                 copy: tap 0 asks for 156 samples and delivers at 155."
            );
        }

        // And the shared instance is untouched by the probes above, so the
        // constructor's own tap table is what the engine runs.
        assert_eq!(reflections.taps.len(), TAP_COUNT);
        assert!(reflections.process(1.0).is_finite());
    }

    /// The clamp in `process`, which is the only thing standing between a tap
    /// at or past the buffer length and a subtraction that underflows.
    ///
    /// Before this guard nothing here would have noticed the clamp going
    /// missing: the production writers of `taps` route through `tap_delay`,
    /// which clamps. This guard sets taps directly at and past the line to catch
    /// it. Without the read clamp, a future direct writer — or a `tap_delay`
    /// that stops clamping — would panic on the audio thread, so the clamp also lives at the read.
    #[test]
    fn a_tap_past_the_end_of_the_line_saturates_instead_of_underflowing() {
        let mut probe = EarlyReflections::new(SR, 0.5);
        let len = probe.len;

        // Exactly at the length, one past it, and absurdly past it. Without
        // `delay.min(self.len - 1)` these underflow `usize`: the first once
        // the write position wraps to zero, and the other two immediately.
        for delay in [len, len + 1, len * 10] {
            let mut probe_at = EarlyReflections::new(SR, 0.5);
            single_tap(&mut probe_at, delay);
            let out = ramp_through(&mut probe_at, len);
            assert_eq!(
                out, 1.0,
                "a tap at {delay} on a {len}-sample line should saturate on the \
                 oldest sample the line holds — the first of {len} writes — \
                 rather than underflow or wrap round to a short delay"
            );
        }

        single_tap(&mut probe, len - 1);
        let oldest = ramp_through(&mut probe, len);
        assert_eq!(
            oldest, 1.0,
            "the largest in-range tap must already read the oldest sample, or \
             the saturation above is landing somewhere else"
        );
    }
}
