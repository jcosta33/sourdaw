use super::gain::{fast_release_ms, release_coeff, ChannelState, GainUpdate};
use super::window::PeakWindow;
use super::{MAX_LOOKAHEAD_SAMPLES, TRUE_PEAK_GROUP_DELAY};
use crate::proof::limiter::GAIN_AVERAGE_MS;
use crate::proof::true_peak::TruePeakUpsampler;

/// Stereo look-ahead true-peak limiter.
pub struct TruePeakLimiter {
    delay_left: Vec<f32>,
    delay_right: Vec<f32>,
    write: usize,
    upsampler_left: TruePeakUpsampler,
    upsampler_right: TruePeakUpsampler,
    window_left: PeakWindow,
    window_right: PeakWindow,
    /// Samples currently held in the peak windows, saturating at the window
    /// length. A raw sample counter would wrap on `wasm32`'s 32-bit `usize`
    /// after about a day of continuous audio and stop retiring slots.
    window_filled: usize,
    left: ChannelState,
    right: ChannelState,

    sample_rate: f32,
    ceiling: f32,
    lookahead_samples: usize,
    true_peak: bool,
    attack_samples: usize,
    release_ms: f32,
    release_auto: bool,
    release_coeff_slow: f32,
    release_coeff_fast: f32,
    gain_average_coeff: f32,
    link_transient: f32,
    link_release: f32,

    /// Deepest gain reduction applied since the last meter read, in dB
    /// (negative).
    meter_gr_db: f32,
}

impl TruePeakLimiter {
    pub fn new(sample_rate: f32) -> Self {
        let capacity = MAX_LOOKAHEAD_SAMPLES + 1;
        let mut limiter = Self {
            delay_left: vec![0.0; capacity],
            delay_right: vec![0.0; capacity],
            write: 0,
            upsampler_left: TruePeakUpsampler::new(),
            upsampler_right: TruePeakUpsampler::new(),
            window_left: PeakWindow::new(capacity + 1),
            window_right: PeakWindow::new(capacity + 1),
            window_filled: 0,
            left: ChannelState::new(),
            right: ChannelState::new(),
            sample_rate,
            ceiling: 10.0_f32.powf(-0.3 / 20.0),
            lookahead_samples: TRUE_PEAK_GROUP_DELAY,
            true_peak: true,
            attack_samples: 0,
            release_ms: 150.0,
            release_auto: true,
            release_coeff_slow: release_coeff(150.0, sample_rate),
            release_coeff_fast: release_coeff(fast_release_ms(150.0), sample_rate),
            gain_average_coeff: release_coeff(GAIN_AVERAGE_MS, sample_rate),
            link_transient: 1.0,
            link_release: 1.0,
            meter_gr_db: 0.0,
        };
        limiter.reset();
        limiter
    }

    pub fn reset(&mut self) {
        self.delay_left.fill(0.0);
        self.delay_right.fill(0.0);
        self.write = 0;
        self.upsampler_left.reset();
        self.upsampler_right.reset();
        self.window_left.clear();
        self.window_right.clear();
        self.window_filled = 0;
        self.left = ChannelState::new();
        self.right = ChannelState::new();
        self.meter_gr_db = 0.0;
    }

    /// Detector group delay for the current detection mode.
    fn group_delay(&self) -> usize {
        if self.true_peak {
            TRUE_PEAK_GROUP_DELAY
        } else {
            0
        }
    }

    /// Window length that covers exactly the sample leaving the delay line.
    fn window_length(&self) -> usize {
        self.lookahead_samples - self.group_delay() + 1
    }

    pub fn set_ceiling_db(&mut self, ceiling_db: f32) {
        self.ceiling = 10.0_f32.powf(ceiling_db.clamp(-24.0, 0.0) / 20.0);
    }

    pub fn ceiling(&self) -> f32 {
        self.ceiling
    }

    /// Set the look-ahead in milliseconds.
    ///
    /// The request is raised to the detector's group delay when true-peak
    /// detection is on: a shorter delay than the detector's own latency cannot
    /// be limited to a true-peak ceiling at all, and reporting the request
    /// rather than the delay actually imposed would be a latency lie. At the
    /// 6-sample floor this costs 0.125 ms at 48 kHz.
    pub fn set_lookahead_ms(&mut self, lookahead_ms: f32) {
        let requested = (lookahead_ms.clamp(0.0, 10.0) * 0.001 * self.sample_rate).round() as usize;
        let clamped = requested.max(self.group_delay()).min(MAX_LOOKAHEAD_SAMPLES);
        if clamped == self.lookahead_samples {
            return;
        }
        self.lookahead_samples = clamped;
        self.clamp_attack();
        self.reset();
    }

    /// Set the look-ahead directly in samples.
    ///
    /// The engine's safety stage sizes itself off the detector's filter length
    /// rather than off a musical time, so it needs a sample-domain setter; the
    /// millisecond one would quantise a handful of samples to zero.
    pub fn set_lookahead_samples(&mut self, samples: usize) {
        let clamped = samples.max(self.group_delay()).min(MAX_LOOKAHEAD_SAMPLES);
        if clamped == self.lookahead_samples {
            return;
        }
        self.lookahead_samples = clamped;
        self.clamp_attack();
        self.reset();
    }

    pub fn set_true_peak(&mut self, enabled: bool) {
        if enabled == self.true_peak {
            return;
        }
        self.true_peak = enabled;
        if self.lookahead_samples < self.group_delay() {
            self.lookahead_samples = self.group_delay();
        }
        self.clamp_attack();
        self.reset();
    }

    /// Set the attack in milliseconds.
    ///
    /// Clamped to the ramp budget `D - G`: a longer ramp could not finish
    /// before the peak it is reacting to emerges from the delay line, and the
    /// ceiling would be breached. The clamp is what makes the attack control
    /// safe to expose at all.
    pub fn set_attack_ms(&mut self, attack_ms: f32) {
        self.attack_samples = (attack_ms.max(0.0) * 0.001 * self.sample_rate).round() as usize;
        self.clamp_attack();
    }

    fn clamp_attack(&mut self) {
        let budget = self.lookahead_samples.saturating_sub(self.group_delay());
        if self.attack_samples > budget {
            self.attack_samples = budget;
        }
    }

    pub fn attack_samples(&self) -> usize {
        self.attack_samples
    }

    pub fn set_release_ms(&mut self, release_ms: f32) {
        let ms = release_ms.clamp(1.0, 1_000.0);
        self.release_ms = ms;
        self.release_coeff_slow = release_coeff(ms, self.sample_rate);
        self.release_coeff_fast = release_coeff(fast_release_ms(ms), self.sample_rate);
    }

    pub fn set_release_auto(&mut self, auto: bool) {
        self.release_auto = auto;
    }

    pub fn set_link(&mut self, transient: f32, release: f32) {
        self.link_transient = transient.clamp(0.0, 1.0);
        self.link_release = release.clamp(0.0, 1.0);
    }

    /// Delay imposed on the audio path, in samples. This is the number the host
    /// is told to compensate, and it is the *only* delay this stage adds.
    pub fn latency_samples(&self) -> usize {
        self.lookahead_samples
    }

    /// Deepest gain reduction seen since [`Self::take_gr_db`] was last called.
    pub fn take_gr_db(&mut self) -> f32 {
        let value = self.meter_gr_db;
        self.meter_gr_db = 0.0;
        value
    }

    #[inline]
    fn detect(&mut self, left: f32, right: f32) -> (f32, f32) {
        if !self.true_peak {
            return (left.abs(), right.abs());
        }
        let reconstructed_left = self.upsampler_left.push_max_abs(left);
        let reconstructed_right = self.upsampler_right.push_max_abs(right);
        (
            left.abs().max(reconstructed_left),
            right.abs().max(reconstructed_right),
        )
    }

    #[inline]
    fn required_gain(&self, peak: f32) -> f32 {
        if peak > self.ceiling {
            self.ceiling / peak
        } else {
            1.0
        }
    }

    #[inline]
    fn gain_update(&self) -> GainUpdate {
        GainUpdate {
            attack_samples: self.attack_samples,
            release_slow: self.release_coeff_slow,
            release_fast: self.release_coeff_fast,
            release_auto: self.release_auto,
            average_coeff: self.gain_average_coeff,
        }
    }

    /// Limit one stereo sample, returning the delayed and gain-reduced pair.
    #[inline]
    pub fn process_sample(&mut self, left: f32, right: f32) -> (f32, f32) {
        self.process_sample_detected(left, right, left, right)
    }

    /// Limit one stereo sample against a separate detector signal.
    ///
    /// The sidechain high-pass filters the detector, not the audio, so bass
    /// stops driving the gain computer. That deliberately lets low-frequency
    /// content through above the ceiling, which is why the engine follows a
    /// filtered stage with an unfiltered wideband one.
    #[inline]
    pub fn process_sample_detected(
        &mut self,
        left: f32,
        right: f32,
        detector_left: f32,
        detector_right: f32,
    ) -> (f32, f32) {
        let capacity = self.delay_left.len();
        self.delay_left[self.write] = left;
        self.delay_right[self.write] = right;
        let read = (self.write + capacity - self.lookahead_samples) % capacity;
        let delayed_left = self.delay_left[read];
        let delayed_right = self.delay_right[read];
        self.write = (self.write + 1) % capacity;

        // Retire the oldest window slot *before* pushing this sample's peak, so
        // the window read below spans exactly `window_length` entries. Retiring
        // after the read would let the window run one sample long, which holds
        // gain down past the peak; retiring earlier would drop a peak the
        // emerging sample still has to be protected from.
        let length = self.window_length();
        if self.window_filled < length {
            self.window_filled += 1;
        } else {
            self.window_left.advance();
            self.window_right.advance();
        }

        let (peak_left, peak_right) = self.detect(detector_left, detector_right);
        self.window_left.push(peak_left);
        self.window_right.push(peak_right);
        let window_left_max = self.window_left.max();
        let window_right_max = self.window_right.max();

        let required_left = self.required_gain(window_left_max);
        let required_right = self.required_gain(window_right_max);
        let linked = required_left.min(required_right);

        // Direction decides which link control applies, judged by the linked
        // target against the channel's current gain — not by the channel's own
        // required gain. A channel with no over-ceiling peak of its own always
        // has required >= gain, so judging by its own requirement would hand
        // every one-sided catch to the release link and leave link_transient
        // multiplying zero on the channel that owns the peak: a transient link
        // of 0 must let one channel duck alone on a snare hit, and a release
        // link of 100 must keep the two recovering together so the image does
        // not wander.
        let target_left = if linked < self.left.gain {
            required_left + (linked - required_left) * self.link_transient
        } else {
            required_left + (linked - required_left) * self.link_release
        };
        let target_right = if linked < self.right.gain {
            required_right + (linked - required_right) * self.link_transient
        } else {
            required_right + (linked - required_right) * self.link_release
        };

        let update = self.gain_update();
        let gain_left = update.advance(&mut self.left, target_left);
        let gain_right = update.advance(&mut self.right, target_right);

        let deepest = gain_left.min(gain_right);
        if deepest < 1.0 {
            let gr_db = 20.0 * deepest.max(1e-6).log10();
            if gr_db < self.meter_gr_db {
                self.meter_gr_db = gr_db;
            }
        }

        (delayed_left * gain_left, delayed_right * gain_right)
    }
}
