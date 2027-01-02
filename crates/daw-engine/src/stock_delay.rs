use daw_dsp::proof::biquad::{BiquadCoeffs, BiquadState};

const MAX_DELAY_MS: f64 = 2_000.0;
// The Web Audio node is always part of a feedback cycle.
const MIN_DELAY_FRAMES: f64 = 128.0;
const FILTER_Q: f64 = 1.083_926_914_021_204; // 0.7 dB, the Web Audio Q.

struct FeedbackChannel {
    history: Vec<f32>,
    lowcut: BiquadState,
    highcut: BiquadState,
}

impl FeedbackChannel {
    fn new(capacity: usize) -> Self {
        Self {
            history: vec![0.0; capacity],
            lowcut: BiquadState::new(),
            highcut: BiquadState::new(),
        }
    }

    fn read(&self, write: usize, frames: usize, fraction: f32) -> f32 {
        let length = self.history.len();
        let recent = (write + length - frames) % length;
        let sample = self.history[recent];
        if fraction == 0.0 {
            return sample;
        }
        let earlier = f64::from(self.history[(recent + length - 1) % length]);
        let sample = f64::from(sample);
        (sample + f64::from(fraction) * (earlier - sample)) as f32
    }

    fn write(
        &mut self,
        index: usize,
        input: f32,
        echo: f32,
        lowcut: &BiquadCoeffs,
        highcut: &BiquadCoeffs,
        feedback: f32,
    ) {
        let filtered = self.lowcut.process(echo, lowcut);
        // The filter accumulates in f64, but its f32 return can overflow.
        let returned = self.highcut.process(finite(filtered), highcut);
        self.history[index] = finite(input + feedback * finite(returned));
    }
}

pub struct StockDelayBody {
    sample_rate: f64,
    delay_frames: f64,
    feedback: f32,
    mix: f32,
    lowcut: BiquadCoeffs,
    highcut: BiquadCoeffs,
    write: usize,
    left: FeedbackChannel,
    right: FeedbackChannel,
    resting: bool,
    quiet_frames: usize,
    #[cfg(test)]
    pub(crate) rested_blocks: u64,
}

impl StockDelayBody {
    pub(crate) fn new(sample_rate: f32) -> Self {
        let sample_rate = f64::from(sample_rate);
        let capacity = delay_frames(MAX_DELAY_MS, sample_rate).ceil() as usize + 2;
        Self {
            sample_rate,
            delay_frames: delay_frames(250.0, sample_rate),
            feedback: 0.4,
            mix: 0.3,
            lowcut: highpass(80.0, sample_rate),
            highcut: lowpass(12_000.0, sample_rate),
            write: 0,
            left: FeedbackChannel::new(capacity),
            right: FeedbackChannel::new(capacity),
            resting: true,
            quiet_frames: 0,
            #[cfg(test)]
            rested_blocks: 0,
        }
    }

    pub fn normalize_parameter(name: &str, value: f64) -> Option<f64> {
        if !value.is_finite() {
            return None;
        }
        match name {
            "time_ms" => Some(value.clamp(1.0, MAX_DELAY_MS)),
            "feedback" => Some(value.clamp(0.0, 0.95)),
            "lowcut_hz" => Some(value.clamp(20.0, 2_000.0)),
            "highcut_hz" => Some(value.clamp(1_000.0, 20_000.0)),
            "mix" => Some(value.clamp(0.0, 1.0)),
            _ => None,
        }
    }

    pub(crate) fn set_param(&mut self, name: &str, value: f32) -> bool {
        let Some(value) = Self::normalize_parameter(name, f64::from(value)) else {
            return false;
        };
        match name {
            "time_ms" => self.delay_frames = delay_frames(value, self.sample_rate),
            "feedback" => self.feedback = value as f32,
            "lowcut_hz" => self.lowcut = highpass(value, self.sample_rate),
            "highcut_hz" => self.highcut = lowpass(value, self.sample_rate),
            "mix" => self.mix = value as f32,
            _ => return false,
        }
        true
    }

    #[cfg(test)]
    pub(crate) fn process(&mut self, left: &mut [f32], right: &mut [f32], frames: usize) {
        self.process_with_resting(left, right, frames, true);
    }

    pub(crate) fn process_with_resting(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        resting_enabled: bool,
    ) {
        if frames == 0 {
            return;
        }
        let start = if resting_enabled && self.resting {
            let Some(k) = crate::scheduler::first_nonzero_frame(left, right, frames) else {
                #[cfg(test)]
                {
                    self.rested_blocks += 1;
                }
                return;
            };
            self.write = (self.write + k) % self.left.history.len();
            self.resting = false;
            self.quiet_frames = 0;
            k
        } else {
            0
        };
        let input_silent =
            resting_enabled && start == 0 && crate::scheduler::is_block_silent(left, right, frames);
        let whole = self.delay_frames as usize;
        let fraction = self.delay_frames.fract() as f32;
        let wet = f64::from(self.mix);
        let dry = 1.0 - wet;
        for (left, right) in left[start..frames]
            .iter_mut()
            .zip(&mut right[start..frames])
        {
            let l = finite(*left);
            let r = finite(*right);
            let delayed_l = self.left.read(self.write, whole, fraction);
            let delayed_r = self.right.read(self.write, whole, fraction);
            self.left.write(
                self.write,
                l,
                delayed_l,
                &self.lowcut,
                &self.highcut,
                self.feedback,
            );
            self.right.write(
                self.write,
                r,
                delayed_r,
                &self.lowcut,
                &self.highcut,
                self.feedback,
            );
            *left = (dry * f64::from(l) + wet * f64::from(delayed_l)) as f32;
            *right = (dry * f64::from(r) + wet * f64::from(delayed_r)) as f32;
            self.write += 1;
            if self.write == self.left.history.len() {
                self.write = 0;
            }
        }
        if resting_enabled {
            if self.mix > 0.0
                && input_silent
                && crate::scheduler::is_block_silent(left, right, frames)
            {
                self.quiet_frames = self.quiet_frames.saturating_add(frames);
                if self.quiet_frames >= self.left.history.len() + 8 {
                    self.resting = true;
                }
            } else {
                self.quiet_frames = 0;
            }
        } else {
            self.resting = false;
            self.quiet_frames = 0;
        }
    }
}

fn delay_frames(milliseconds: f64, sample_rate: f64) -> f64 {
    (milliseconds * sample_rate / 1000.0).max(MIN_DELAY_FRAMES)
}

fn highpass(cutoff: f64, sample_rate: f64) -> BiquadCoeffs {
    if cutoff >= sample_rate / 2.0 {
        return BiquadCoeffs {
            b0: 0.0,
            ..BiquadCoeffs::unity()
        };
    }
    BiquadCoeffs::highpass(cutoff, FILTER_Q, sample_rate)
}

fn lowpass(cutoff: f64, sample_rate: f64) -> BiquadCoeffs {
    if cutoff >= sample_rate / 2.0 {
        return BiquadCoeffs::unity();
    }
    BiquadCoeffs::lowpass(cutoff, FILTER_Q, sample_rate)
}

fn finite(sample: f32) -> f32 {
    if sample.is_finite() {
        sample
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::StockDelayBody;

    #[test]
    fn stock_delay_preserves_the_stereo_echo_and_short_feedback_floor() {
        let mut delay = StockDelayBody::new(48_000.0);
        assert!(delay.set_param("time_ms", 1.0));
        assert!(delay.set_param("mix", 0.75));
        assert!(delay.set_param("feedback", 0.5));
        let mut left = [0.0; 384];
        let mut right = [0.0; 384];
        left[0] = 1.0;
        right[0] = -0.5;
        assert_no_alloc::assert_no_alloc(|| delay.process(&mut left, &mut right, 384));
        assert_eq!(left[0], 0.25);
        assert!(left[1..128].iter().all(|sample| *sample == 0.0));
        assert_eq!((left[128], right[128]), (0.75, -0.375));
        assert!(left[129..256].iter().all(|sample| *sample == 0.0));
        assert!(left[256] > 0.0 && left[256] < 0.375);
        assert_eq!(right, left.map(|sample| -0.5 * sample));
    }

    #[test]
    fn stock_delay_keeps_opposite_finite_history_samples_bounded() {
        for (time_ms, expected) in [(3.125, f32::MAX), (3.09375, 0.0)] {
            let mut delay = StockDelayBody::new(48_000.0);
            assert!(delay.set_param("time_ms", time_ms));
            assert!(delay.set_param("mix", 1.0));
            assert!(delay.set_param("feedback", 0.95));

            let recent = delay.left.history.len() - delay.delay_frames as usize;
            delay.left.history[recent] = f32::MAX;
            delay.left.history[recent - 1] = -f32::MAX;
            delay.right.history[recent] = -f32::MAX;
            delay.right.history[recent - 1] = f32::MAX;
            delay.resting = false;
            let mut left = [0.0; 320];
            let mut right = [0.0; 320];

            delay.process(&mut left, &mut right, 320);
            assert_eq!((left[0], right[0]), (expected, -expected));
            assert!(left.iter().chain(&right).all(|sample| sample.is_finite()));
            assert!(delay
                .left
                .history
                .iter()
                .chain(&delay.right.history)
                .all(|sample| sample.is_finite()));

            let mut left = [0.0; 256];
            let mut right = [0.0; 256];
            assert!(delay.set_param("feedback", 0.0));
            for _ in 0..1024 {
                delay.process(&mut left, &mut right, 256);
                left.fill(0.0);
                right.fill(0.0);
            }
            left[0] = 0.25;
            right[0] = -0.5;
            assert!(delay.set_param("time_ms", 3.125));
            assert!(delay.set_param("feedback", 0.5));
            delay.process(&mut left, &mut right, 256);
            assert_eq!((left[150], right[150]), (0.25, -0.5));
            left.fill(0.0);
            right.fill(0.0);
            delay.process(&mut left, &mut right, 256);
            assert!(left[44] > 0.0);
            assert!(right[44] < 0.0);
        }
    }

    #[test]
    fn stock_delay_fractional_time_spreads_an_impulse_across_the_two_nearest_frames() {
        let mut delay = StockDelayBody::new(48_000.0);
        assert!(delay.set_param("time_ms", 3.09375));
        assert!(delay.set_param("mix", 1.0));
        assert!(delay.set_param("feedback", 0.0));
        let mut left = [0.0; 150];
        let mut right = [0.0; 150];
        left[0] = 1.0;
        delay.process(&mut left, &mut right, 150);
        assert!(left[..148].iter().all(|sample| *sample == 0.0));
        assert_eq!(&left[148..], &[0.5, 0.5]);
        assert_eq!(right, [0.0; 150]);
    }
}
