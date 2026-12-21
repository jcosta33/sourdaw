//! Granular shimmer pitch shifter and its anti-imaging feed filter.

use std::f32::consts::TAU;

use crate::decay_eq::Biquad;

// ---------------------------------------------------------------------------
// Granular pitch shifter (for shimmer)
// ---------------------------------------------------------------------------

/// Where the shimmer feed is band-limited before the grains resample it.
///
/// Reading a grain faster than it was written is resampling, and resampling
/// images: anything the tank carries above `sample_rate / (2 * ratio)`
/// transposes past Nyquist and folds back down the spectrum as a pitch nobody
/// selected — which then recirculates through the tank feedback and folds again.
///
/// 6 kHz is the conventional corner for a shimmer feed rather than the highest
/// one that would be safe. Shimmer designs feed the pitch shifter a deliberately
/// dark signal so the transposed voice reads as a halo over the source instead
/// of a second and brighter copy of it, and an octave up of a 6 kHz feed still
/// reaches 12 kHz, so the wash keeps its air. Sitting that far down also leaves
/// most of an octave of transition band before the worst-case fold corner —
/// 11.025 kHz, at 44.1 kHz with the octave selected — which is what lets a
/// filter this cheap do the job.
const SHIMMER_FEED_HZ: f32 = 6_000.0;

/// The largest ratio `shimmer_pitch` selects, and so the one that folds first.
const MAX_SHIMMER_RATIO: f32 = 2.0;

pub(super) struct GranularShifter {
    buffer: Vec<f32>,
    /// Anti-imaging lowpass on the buffer feed, as a fourth-order Butterworth
    /// pair. Only what the grains read is filtered: the dry term in the output
    /// blend below stays full-band, so engaging Shimmer does not darken the tank
    /// it sits in.
    ///
    /// The order is set by the rejection needed at the fold frequencies, not by
    /// the passband. Measured on the fold cells in
    /// `plate_shimmer_render_contract.rs`: one second-order section at this
    /// corner rejects 24 to 40 dB, which misses the bar that file sets in every
    /// cell; two reach 55 to 63 dB. A third section was measured too and buys
    /// another 5 to 6 dB — real, but a diminishing return on a biquad running
    /// per sample in each of two tank halves, and far inside the margin two
    /// sections already hold.
    feed: [Biquad; 2],
    write_pos: usize,
    phase1: f64,
    phase2: f64,
    /// Extra delay the grain currently in flight reads back from, drawn once
    /// when that grain starts. See `draw_scatter`.
    scatter1: f64,
    scatter2: f64,
    pub(super) pitch_ratio: f64,
    grain_size: usize,
    pub(super) enabled: bool,
    pub(super) amount: f32,
    // Random grain placement for Eno/Lanois wash character
    jitter_state: u32,
    scatter_range: f64, // samples of grain-position scatter
}

/// Jitter seeds for the two tank halves. Named because `reset` has to hand the
/// shifters the same two numbers the constructor did, and two halves seeded
/// alike scatter their grains in lockstep.
pub(super) const SHIMMER_LEFT_SEED: u32 = 54_321;
pub(super) const SHIMMER_RIGHT_SEED: u32 = 1_402_237;

/// 30 ms of grain. A grain reaches back one grain of history, plus however far
/// its own scatter draw pushes it, so four of these covers both with room to
/// spare — which is what `new` allocates and what `reset` must not change.
fn grain_size(sample_rate: f32) -> usize {
    (0.030 * sample_rate as f64) as usize
}

/// Butterworth Q pair for the fourth-order anti-imaging cascade. The corner
/// only moves off its conventional 6 kHz on a rate low enough that the octave
/// would otherwise fold below it.
fn feed_filters(sample_rate: f32) -> [Biquad; 2] {
    let corner = SHIMMER_FEED_HZ.min(0.55 * sample_rate / (2.0 * MAX_SHIMMER_RATIO));
    let mut feed = [Biquad::new(), Biquad::new()];
    feed[0].design_lowpass(corner, 0.541_196, sample_rate);
    feed[1].design_lowpass(corner, 1.306_563, sample_rate);
    feed
}

impl GranularShifter {
    /// One shifter owns one channel. `jitter_seed` decorrelates the wash
    /// between the two tank halves, which would otherwise scatter their grains
    /// in lockstep and collapse the shimmer to the centre of the image.
    pub(super) fn new(sample_rate: f32, jitter_seed: u32) -> Self {
        // 30ms grain. A grain reaches back one grain of history, plus however
        // far its own scatter draw pushes it, so four grains of buffer covers
        // both with room to spare.
        let grain_size = grain_size(sample_rate);
        let buf_size = grain_size * 4;

        Self {
            buffer: vec![0.0; buf_size],
            feed: feed_filters(sample_rate),
            write_pos: 0,
            phase1: 0.0,
            phase2: 0.5, // 180° offset for overlap
            scatter1: 0.0,
            scatter2: 0.0,
            pitch_ratio: 2.0, // octave up
            grain_size,
            enabled: false,
            amount: 0.2,
            jitter_state: jitter_seed,
            scatter_range: grain_size as f64,
        }
    }

    /// Return to the state `new` leaves behind, reusing the grain buffer.
    ///
    /// `jitter_seed` is passed back in because it is what decorrelates the two
    /// tank halves: a reset that seeded both shifters the same way would
    /// scatter their grains in lockstep and collapse the shimmer to the centre
    /// of the image, which is the thing the constructor's two seeds exist to
    /// prevent.
    pub(super) fn reset(&mut self, sample_rate: f32, jitter_seed: u32) {
        self.buffer.fill(0.0);
        self.feed = feed_filters(sample_rate);
        self.write_pos = 0;
        self.phase1 = 0.0;
        self.phase2 = 0.5;
        self.scatter1 = 0.0;
        self.scatter2 = 0.0;
        self.pitch_ratio = 2.0;
        self.grain_size = grain_size(sample_rate);
        self.enabled = false;
        self.amount = 0.2;
        self.jitter_state = jitter_seed;
        self.scatter_range = self.grain_size as f64;
    }

    /// Cheap noise for jitter
    fn jitter(&mut self) -> f64 {
        self.jitter_state ^= self.jitter_state << 13;
        self.jitter_state ^= self.jitter_state >> 17;
        self.jitter_state ^= self.jitter_state << 5;
        (self.jitter_state as f64 / u32::MAX as f64) * 2.0 - 1.0
    }

    /// Where in recent history the next grain starts reading from.
    ///
    /// Scattering *grains* is what granular processing randomises, and it has
    /// to be redrawn per grain rather than per sample. A read offset redrawn
    /// every sample is not placement at all: it modulates the read pointer at
    /// audio rate, which is a noise generator, and it is the reason the tail
    /// used to come back as a flat hiss.
    ///
    /// The draw has to span a good fraction of a grain to do its job. Grains
    /// restart on a fixed period, and a periodically restarting resampler is a
    /// linear periodically time-varying system: its output for an input partial
    /// at `f` can only land on the grid `f + k / grain_period`, which does not
    /// in general contain `f * ratio` — it does so only when a grain holds a
    /// whole number of input cycles, and the transposed partial is otherwise the
    /// one frequency such a shifter cannot produce. Restarting each grain at an
    /// unrelated point in history randomises the phase every grain inherits,
    /// which breaks the periodicity that builds the grid: the transposed energy
    /// then arrives centred on `f * ratio`, spread over a band about one grain
    /// rate wide rather than standing as a single line.
    #[inline]
    fn draw_scatter(&mut self) -> f64 {
        (self.jitter() * 0.5 + 0.5) * self.scatter_range
    }

    /// The buffer at a fractional position, linearly interpolated.
    ///
    /// The read pointer carries a fraction — the scatter draw and the ramp both
    /// put it between samples — and rounding it to an index throws that fraction
    /// away, which is a quantisation error that changes every sample. It is not
    /// what the fold cell in `plate_shimmer_render_contract.rs` measures (that
    /// figure is unchanged by interpolating), but a fractional pointer that gets
    /// truncated is a pointer whose fraction was computed for nothing.
    ///
    /// `floor` rather than a cast: read positions go negative whenever a grain
    /// reaches back past the start of the buffer, and a cast truncates toward
    /// zero there, which would fold one sample of the grain onto its neighbour.
    #[inline]
    fn read_interpolated(&self, position: f64) -> f32 {
        let buf_len = self.buffer.len();
        let base = position.floor();
        let fraction = (position - base) as f32;
        let lower = (base as isize).rem_euclid(buf_len as isize) as usize;
        let upper = if lower + 1 == buf_len { 0 } else { lower + 1 };
        let (a, b) = (self.buffer[lower], self.buffer[upper]);
        a + (b - a) * fraction
    }

    #[inline]
    pub(super) fn process(&mut self, input: f32) -> f32 {
        if !self.enabled {
            return input;
        }

        let buf_len = self.buffer.len();
        // Band-limit what the grains will resample, not what the blend returns.
        let mut feed = self.feed[0].process(input);
        feed = self.feed[1].process(feed);
        self.buffer[self.write_pos] = feed;
        self.write_pos = (self.write_pos + 1) % buf_len;

        let gs = self.grain_size as f64;

        // A grain raises pitch by replaying recent history *faster* than it was
        // written, so its read pointer has to trail the write pointer by a
        // delay that shrinks as the grain plays: one grain of history at
        // `phase = 0`, closing on the write pointer as `phase` approaches 1,
        // offset by wherever this grain's scatter draw started it. The delay is
        // consumed at `pitch_ratio - 1` samples per sample, so the pointer
        // advances at `pitch_ratio` and the grain comes back up-shifted by
        // exactly that factor. Trailing by a *growing* delay is the same
        // construction upside down and shifts down instead, which is what a
        // `gs * phase` delay does.
        //
        // The end of the ramp is not a read of the sample just written. Closing
        // on `write_pos` closes on the slot the write above already stepped
        // past, which is the *oldest* sample the buffer holds — a whole buffer
        // of delay, `4 * gs`, rather than none. That discontinuity is never
        // heard because the Hann window below is at its zero exactly there, and
        // the scatter draw normally keeps the pointer short of it anyway; it is
        // the envelope, not the arithmetic, that makes the wrap silent.
        let read1 = self.write_pos as f64 - gs * (1.0 - self.phase1) - self.scatter1;
        let read2 = self.write_pos as f64 - gs * (1.0 - self.phase2) - self.scatter2;

        // Hann envelope, taken at the phase the pointers above were taken at so
        // a grain's window stays aligned with its own pointer. The window sits
        // at its zero on both ends of the ramp, which is where the pointer jumps
        // back to a fresh start, so the jump itself is silent.
        //
        // The two grains stay exactly a half period apart, so the envelopes sum
        // to one. That holds the *envelope* flat, not the output: the grains
        // read from independently drawn points in history, so they are mutually
        // incoherent and their sum at the crossfade midpoint runs with the phase
        // between them rather than with the envelope. Short-window RMS wobbles
        // by some 9 dB at the octave and 4 dB at the fifth. An equal-power
        // crossfade measures worse on both counts, so the wobble is what this
        // design costs, not something left unfinished.
        let env1 = (0.5 * (1.0 - (TAU as f64 * self.phase1).cos())) as f32;
        let env2 = (0.5 * (1.0 - (TAU as f64 * self.phase2).cos())) as f32;

        let shifted = self.read_interpolated(read1) * env1 + self.read_interpolated(read2) * env2;

        // Advance last, and redraw each grain's placement at its own wrap —
        // where its envelope is at zero, so the jump costs nothing.
        let increment = (self.pitch_ratio - 1.0) / gs;
        self.phase1 += increment;
        if self.phase1 >= 1.0 {
            self.phase1 -= 1.0;
            self.scatter1 = self.draw_scatter();
        }
        self.phase2 += increment;
        if self.phase2 >= 1.0 {
            self.phase2 -= 1.0;
            self.scatter2 = self.draw_scatter();
        }

        // Shimmer lives inside the tank feedback path. Adding the shifted
        // signal at full scale makes the path's gain exceed unity when Decay
        // is near its reachable ceiling. Normalising by the sum of the dry and
        // shifted weights preserves their existing ratio while keeping this
        // stage at unity gain across the whole Amount range.
        (input + shifted * self.amount) / (1.0 + self.amount)
    }
}
