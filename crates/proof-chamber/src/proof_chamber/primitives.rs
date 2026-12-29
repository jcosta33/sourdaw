//! Delay, allpass and one-pole primitives for the plate tank.

use super::chamber::REF_RATE;

//
//
//

pub(super) struct DelayLine {
    buffer: Vec<f32>,
    write_pos: usize,
    pub(super) len: usize,
}

impl DelayLine {
    pub(super) fn new(max_len: usize) -> Self {
        Self {
            buffer: vec![0.0; max_len.max(1)],
            write_pos: 0,
            len: max_len,
        }
    }

    /// Empty the line, reusing its buffer. `len` is a property of the
    /// allocation, so it is left alone.
    pub(super) fn reset(&mut self) {
        self.buffer.fill(0.0);
        self.write_pos = 0;
    }

    #[inline]
    pub(super) fn write(&mut self, sample: f32) {
        // Magnitude truncation to eliminate limit-cycle oscillation
        let truncated = if sample.abs() < 1e-18 { 0.0 } else { sample };
        self.buffer[self.write_pos] = truncated;
        self.write_pos = (self.write_pos + 1) % self.len;
    }

    /// Read `delay` samples back from the **most recently written** sample.
    /// `read(0)` is that sample itself, `read(n)` is the one `n` writes before
    /// it.
    ///
    /// Deliberately phrased against the write history rather than as "a delay
    /// of `delay` samples", because the two are not the same thing at every
    /// call site and this file has both kinds. Three of the six callers write
    /// first and then read — the pre-delay, the two fixed tank delays per half,
    /// and the fourteen output taps — and for those `read(n)` is a delay of
    /// exactly `n` relative to the sample entering the line this cycle. The
    /// other three read *before* writing — `Allpass::process` and, through
    /// `read_allpass_interp`, the two modulated tank allpasses — and for those
    /// the most recent sample is last cycle's, so `read(n)` is a delay of
    /// `n + 1`. A doc line promising "a delay of `delay`" would be wrong for
    /// half the file, so this one promises what the expression does.
    #[inline]
    pub(super) fn read(&self, delay: usize) -> f32 {
        // The `- 1` makes `read` count backward from the most recently written
        // sample. `write` post-increments, so by the time a caller reads,
        // `write_pos` addresses the slot the *next* sample will occupy and
        // `write_pos - 1` holds the most recently written one.
        //
        // Counting from `write_pos` instead would shift every read one sample
        // earlier, with two consequences:
        //
        // * Taps would arrive one sample early. Dattorro's Table 2 positions are
        //   literal sample delays into the tank lines, so `delay_48_54[266]` is
        //   266 samples and this line would deliver 265. All fourteen output taps
        //   land where the paper puts them, as do the six Schroeder allpasses,
        //   whose `read(len - 1)` ahead of the write is a delay of exactly their
        //   buffer length. Every tap therefore reads the index it names, and a
        //   one-sample error there would shift the whole early pattern.
        //
        //   Six reads are still not the paper's number, and this correction is not
        //   what makes them wrong. The four fixed tank delays pass `scaled_delays[i]`,
        //   which *is* their buffer length, so `.min(len - 1)` clamps and they
        //   deliver `len - 1` — one short. The two `read_allpass_interp` calls run
        //   before their write and so deliver `mod_delay + 1`. Both are a single
        //   sample on long delays, which is why they are recorded here rather than
        //   chased: correcting them means widening two buffers and subtracting one
        //   from two call sites, and every render digest in the crate moves for
        //   0.01% of a delay length. Correcting them is not a local cleanup: it
        //   changes every padded buffer and every rendered sample, so it belongs
        //   with a deliberate digest restamp.
        //   This is a known deviation, not a target for a drive-by change.
        //
        // * `read(0)` would have no representation. `(write_pos + len - 0) % len`
        //   is `write_pos`, the *oldest* slot — so a caller asking for the
        //   minimum delay would silently get the maximum, `len - 1` samples. That
        //   is not a rounding error on a tank tap, where the argument is a
        //   compile-time constant that is never zero. It is a half-second on the
        //   pre-delay, whose line is `sample_rate * 0.5` long and whose argument is
        //   a user control declared from 0 ms. Pre-Delay at its own minimum would
        //   render an engine that emitted nothing for 500 ms and then started,
        //   which is the audible shape of the bug this avoids.
        //
        // The defect is a class, not an instance: the same expression on the
        // same pointer order is live in the granular engine, where Position at
        // its declared minimum of 0 would play audio from two seconds ago, and
        // latent in the convolution engine's true-stereo head. The
        // early-reflection delay line counts from the same place as this one.
        //
        // The FDN's inline pre-delay reads *before* it advances its write
        // position and has always been correct; this is the same expression
        // evaluated at the same point in the cycle.
        //
        // `delay.min(self.len - 1)` saturates rather than wrapping, so an
        // over-long request reads the oldest sample the line holds instead of
        // aliasing back to a short delay. The subtraction cannot underflow, and a
        // producer that forgets to clamp would wrap to the buffer tail instead.
        let pos = (self.write_pos + self.len - 1 - delay.min(self.len - 1)) % self.len;
        self.buffer[pos]
    }

    /// Read a fractional delay with a two-tap linear blend; it is not all-pass and its high end dips between samples.
    #[inline]
    pub(super) fn read_allpass_interp(&self, delay_frac: f32) -> f32 {
        let delay_int = delay_frac as usize;
        let frac = delay_frac - delay_int as f32;

        let d0 = self.read(delay_int);
        let d1 = self.read(delay_int + 1);

        // Two-tap fractional-delay blend: `d1 + a * (d0 - d1)` with
        // `a = (1 - frac) / (1 + frac)`. It is not an allpass and has no feedback;
        // the amplitude dips between samples, reaching a Nyquist gain of
        // `|2a - 1|` (1/3 at `frac = 0.5`), the trade-off of this cheap blend.
        let a = (1.0 - frac) / (1.0 + frac);
        d1 + a * (d0 - d1)
    }

    /// Tap at a specific position (for output mixing).
    #[inline]
    pub(super) fn tap(&self, position: usize) -> f32 {
        self.read(position.min(self.len.saturating_sub(1)))
    }
}

//
//
//

pub(super) struct Allpass {
    delay: DelayLine,
    pub(super) gain: f32,
}

impl Allpass {
    pub(super) fn new(delay_len: usize, gain: f32) -> Self {
        Self {
            delay: DelayLine::new(delay_len),
            gain,
        }
    }

    /// Empty the internal line and return the gain to `gain`, which the
    /// caller supplies because `diffusion`, `density` and `gravity` all move
    /// it away from what the constructor chose.
    pub(super) fn reset(&mut self, gain: f32) {
        self.delay.reset();
        self.gain = gain;
    }

    #[inline]
    pub(super) fn process(&mut self, input: f32) -> f32 {
        let delayed = self.delay.read(self.delay.len - 1);
        let v = input - self.gain * delayed;
        self.delay.write(v);
        delayed + self.gain * v
    }

    /// Tap the internal delay at a specific position.
    #[inline]
    pub(super) fn tap(&self, position: usize) -> f32 {
        self.delay.tap(position)
    }
}

//
//
//

pub(super) struct OnePole {
    state: f32,
    pub(super) coeff: f32, // 0 = pass-all, approaching 1 = heavy lowpass
}

impl OnePole {
    pub(super) fn new(coeff: f32) -> Self {
        Self { state: 0.0, coeff }
    }

    #[inline]
    pub(super) fn process(&mut self, input: f32) -> f32 {
        self.state = input * (1.0 - self.coeff) + self.state * self.coeff;
        self.state
    }
}

//
//
//

//
//
//

pub(super) fn scale_delay(ref_delay: usize, sample_rate: f32) -> usize {
    ((ref_delay as f32 * sample_rate / REF_RATE) + 0.5) as usize
}
