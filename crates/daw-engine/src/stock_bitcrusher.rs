const CURVE_SAMPLES: f64 = 65_536.0;

pub struct StockBitcrusherBody {
    steps: f64,
    rate: f64,
    mix: f32,
    frames_until_grab: f64,
    held: [f32; 2],
}

impl StockBitcrusherBody {
    pub(crate) fn new() -> Self {
        Self {
            steps: 256.0,
            rate: 1.0,
            mix: 0.5,
            frames_until_grab: 0.0,
            held: [0.0; 2],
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

    pub(crate) fn process(&mut self, left: &mut [f32], right: &mut [f32], frames: usize) {
        let dry = 1.0 - self.mix;
        for (left, right) in left[..frames].iter_mut().zip(&mut right[..frames]) {
            self.capture_frame(*left, *right);
            *left = dry * *left + self.mix * self.held[0];
            *right = dry * *right + self.mix * self.held[1];
        }
    }
}

fn curve_entry(index: f64, steps: f64) -> f64 {
    let sample = index * 2.0 / CURVE_SAMPLES - 1.0;
    ((sample * steps + 0.5).floor()) / steps
}

fn shape(input: f32, steps: f64) -> f32 {
    if !input.is_finite() {
        return 0.0;
    }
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
}
