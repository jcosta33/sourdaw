const CURVE_SAMPLES: f64 = 65_536.0;

pub struct StockBitcrusherBody {
    steps: f64,
    rate: f64,
    mix: f32,
    frames_until_grab: f64,
    held: [f32; 2],
    #[cfg(test)]
    pub(crate) rested_blocks: u64,
}

impl StockBitcrusherBody {
    pub(crate) fn new() -> Self {
        Self {
            steps: 256.0,
            rate: 1.0,
            mix: 0.5,
            frames_until_grab: 0.0,
            held: [0.0; 2],
            #[cfg(test)]
            rested_blocks: 0,
        }
    }

    pub fn normalize_parameter(name: &str, value: f64) -> Option<f64> {
        if !value.is_finite() {
            return None;
        }
        match name {
            "bits" => Some(value.clamp(1.0, 16.0).round()),
            "rate" => Some(value.clamp(1.0, 40.0)),
            "mix" => Some(value.clamp(0.0, 1.0)),
            _ => None,
        }
    }

    pub(crate) fn set_param(&mut self, name: &str, value: f32) -> bool {
        let Some(value) = Self::normalize_parameter(name, f64::from(value)) else {
            return false;
        };
        match name {
            "bits" => self.steps = f64::from(1 << value as u32),
            "rate" => self.rate = value,
            "mix" => self.mix = value as f32,
            _ => return false,
        }
        true
    }

    fn capture_frame(&mut self, left: f32, right: f32) {
        if self.rate == 1.0 {
            self.frames_until_grab = 0.0;
            self.held = [shape(left, self.steps), shape(right, self.steps)];
            return;
        }
        if self.frames_until_grab <= 0.0 {
            self.frames_until_grab += self.rate;
            self.held = [shape(left, self.steps), shape(right, self.steps)];
        }
        self.frames_until_grab -= 1.0;
    }

    fn can_rest(&self) -> bool {
        shape(0.0, self.steps) == 0.0 && self.held == [0.0, 0.0]
    }

    fn advance_silence(&mut self, silent_count: usize) {
        if silent_count == 0 {
            return;
        }
        if self.rate == 1.0 {
            self.frames_until_grab = 0.0;
            return;
        }
        let n = silent_count as f64;
        if self.frames_until_grab > (silent_count - 1) as f64 {
            self.frames_until_grab -= n;
        } else {
            let wraps =
                (((silent_count - 1) as f64 - self.frames_until_grab) / self.rate).floor() + 1.0;
            self.frames_until_grab += wraps * self.rate - n;
        }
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
        let start = if resting_enabled && self.can_rest() {
            match crate::scheduler::first_nonzero_frame(left, right, frames) {
                None => {
                    self.advance_silence(frames);
                    #[cfg(test)]
                    {
                        self.rested_blocks += 1;
                    }
                    return;
                }
                Some(k) => {
                    self.advance_silence(k);
                    k
                }
            }
        } else {
            0
        };
        let dry = 1.0 - self.mix;
        for (left, right) in left[start..frames]
            .iter_mut()
            .zip(&mut right[start..frames])
        {
            let input_left = finite(*left);
            let input_right = finite(*right);
            self.capture_frame(input_left, input_right);
            *left = dry * input_left + self.mix * self.held[0];
            *right = dry * input_right + self.mix * self.held[1];
        }
    }
}

fn curve_entry(index: f64, steps: f64) -> f64 {
    let sample = index * 2.0 / CURVE_SAMPLES - 1.0;
    ((sample * steps + 0.5).floor()) / steps
}

fn finite(sample: f32) -> f32 {
    if sample.is_finite() {
        sample
    } else {
        0.0
    }
}

fn shape(input: f32, steps: f64) -> f32 {
    // Compute and interpolate the same two entries the fixed Web Audio curve
    // would read. A bit-depth write therefore needs no RT buffer replacement.
    let index = (f64::from(input).clamp(-1.0, 1.0) + 1.0) * 0.5 * (CURVE_SAMPLES - 1.0);
    let floor = index.floor();
    let lower = curve_entry(floor, steps);
    let upper = curve_entry((floor + 1.0).min(CURVE_SAMPLES - 1.0), steps);
    (lower + index.fract() * (upper - lower)) as f32
}

#[cfg(test)]
mod tests {
    use super::StockBitcrusherBody;

    #[test]
    fn stock_bitcrusher_sanitizes_each_channel_before_mix_and_hold() {
        let mut crusher = StockBitcrusherBody::new();
        assert!(crusher.set_param("bits", 2.0));
        assert!(crusher.set_param("rate", 2.5));
        assert!(crusher.set_param("mix", 1.0));
        let mut left = [0.23, f32::NAN, 0.52, f32::INFINITY, 0.63, -0.48];
        let mut right = [-0.22, 0.51, f32::NEG_INFINITY, 0.88, 0.0, 0.21];
        crusher.process(&mut left[..2], &mut right[..2], 2);
        crusher.process(&mut left[2..], &mut right[2..], 4);
        assert_eq!(left, [0.25, 0.25, 0.25, 0.0, 0.0, -0.5]);
        assert_eq!(right, [-0.25, -0.25, -0.25, 1.0, 1.0, 0.25]);

        assert!(crusher.set_param("rate", 1.0));
        assert!(crusher.set_param("mix", 0.5));
        let mut left = [0.4375, f32::NEG_INFINITY];
        let mut right = [f32::NAN, -0.3125];
        crusher.process(&mut left, &mut right, 2);
        assert_eq!(left, [0.46875, 0.0]);
        assert_eq!(right, [0.0, -0.28125]);
    }

    #[test]
    fn stock_bitcrusher_keeps_fractional_stereo_holds_across_render_chunks() {
        let mut crusher = StockBitcrusherBody::new();
        assert!(crusher.set_param("bits", 2.0));
        assert!(crusher.set_param("mix", 1.0));
        assert!(crusher.set_param("rate", 2.5));
        let mut left = [0.23, 0.52, 0.0, 0.63, 0.0, -0.48];
        let mut right = [-0.22, -0.51, 0.0, 0.88, 0.0, 0.21];
        assert_no_alloc::assert_no_alloc(|| {
            crusher.process(&mut left[..2], &mut right[..2], 2);
            crusher.process(&mut left[2..], &mut right[2..], 4);
        });
        assert_eq!(left, [0.25, 0.25, 0.25, 0.75, 0.75, -0.5]);
        assert_eq!(right, [-0.25, -0.25, -0.25, 1.0, 1.0, 0.25]);
        assert!(crusher.set_param("rate", 1.0));
        let mut left = [0.23, -0.48];
        let mut right = [0.72, 0.23];
        crusher.process(&mut left, &mut right, 2);
        assert_eq!(left, [0.25, -0.5]);
        assert_eq!(right, [0.75, 0.25]);
    }

    #[test]
    fn stock_bitcrusher_o1_silence_advance_matches_frame_by_frame_capture() {
        for rate in [1.0_f64, 2.5, 7.3] {
            for frames in 1..=512 {
                let mut iterative = StockBitcrusherBody::new();
                assert!(iterative.set_param("bits", 8.0));
                assert!(iterative.set_param("rate", rate as f32));
                for _ in 0..frames {
                    iterative.capture_frame(0.0, 0.0);
                }

                let mut fast = StockBitcrusherBody::new();
                assert!(fast.set_param("bits", 8.0));
                assert!(fast.set_param("rate", rate as f32));
                fast.advance_silence(frames);

                assert!(
                    (iterative.frames_until_grab - fast.frames_until_grab).abs() < 1e-12,
                    "rate={rate} frames={frames}: iter={} fast={}",
                    iterative.frames_until_grab,
                    fast.frames_until_grab
                );
            }
        }

        // Also start from a non-zero fractional `frames_until_grab` after an active block.
        for frames in 1..=512 {
            let mut iterative = StockBitcrusherBody::new();
            assert!(iterative.set_param("bits", 8.0));
            assert!(iterative.set_param("rate", 7.3));
            let mut fast = StockBitcrusherBody::new();
            assert!(fast.set_param("bits", 8.0));
            assert!(fast.set_param("rate", 7.3));

            let mut active_l = [0.25, -0.5, 0.125];
            let mut active_r = [-0.25, 0.5, -0.125];
            iterative.process(&mut active_l, &mut active_r, 3);
            let mut active_l2 = [0.25, -0.5, 0.125];
            let mut active_r2 = [-0.25, 0.5, -0.125];
            fast.process(&mut active_l2, &mut active_r2, 3);

            for _ in 0..frames {
                iterative.capture_frame(0.0, 0.0);
            }
            fast.advance_silence(frames);
            assert!(
                (iterative.frames_until_grab - fast.frames_until_grab).abs() < 1e-12,
                "fractional start frames={frames}: iter={} fast={}",
                iterative.frames_until_grab,
                fast.frames_until_grab
            );
        }
    }
}
