use std::f64::consts::TAU;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StockModulationKind {
    Tremolo,
    AutoPan,
}

impl StockModulationKind {
    pub fn normalize_parameter(self, name: &str, value: f64) -> Option<f64> {
        match name {
            "rate_hz" => Some(match self {
                Self::Tremolo => value.clamp(0.1, 20.0),
                Self::AutoPan => value.clamp(0.0, 10.0),
            }),
            "depth" => Some(value.clamp(0.0, 1.0)),
            "shape" => Some(if value == 1.0 { 1.0 } else { 0.0 }),
            _ => None,
        }
    }
}

pub struct StockModulationBody {
    pub(crate) kind: StockModulationKind,
    sample_rate: f64,
    phase: f64,
    rate_hz: f64,
    depth: f32,
    alternate_shape: bool,
    #[cfg(test)]
    pub(crate) rested_blocks: u64,
}

impl StockModulationBody {
    pub(crate) fn new(kind: StockModulationKind, sample_rate: f32) -> Self {
        // Empty legacy patches retain the browser node's initial values.
        let (rate_hz, depth) = match kind {
            StockModulationKind::Tremolo => (5.0, 0.5),
            StockModulationKind::AutoPan => (1.0, 1.0),
        };
        Self {
            kind,
            sample_rate: f64::from(sample_rate),
            phase: 0.0,
            rate_hz,
            depth,
            alternate_shape: false,
            #[cfg(test)]
            rested_blocks: 0,
        }
    }

    pub(crate) fn set_param(&mut self, name: &str, value: f32) -> bool {
        let Some(value) = self.kind.normalize_parameter(name, f64::from(value)) else {
            return false;
        };
        match name {
            "rate_hz" => self.rate_hz = value,
            "depth" => self.depth = value as f32,
            "shape" => self.alternate_shape = value == 1.0,
            _ => return false,
        }
        true
    }

    fn waveform(&self, step: f64) -> f32 {
        let value = match (self.kind, self.alternate_shape) {
            (_, false) => (self.phase * TAU).sin(),
            (StockModulationKind::Tremolo, true) => bandlimited_square(self.phase, step),
            (StockModulationKind::AutoPan, true) => triangle(self.phase),
        };
        value as f32
    }

    fn advance_silence(&mut self, silent_count: usize) {
        if silent_count == 0 {
            return;
        }
        let step = (self.rate_hz / self.sample_rate).min(0.5);
        self.phase = (self.phase + step * silent_count as f64).rem_euclid(1.0);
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
        let start = if resting_enabled {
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
        let step = (self.rate_hz / self.sample_rate).min(0.5);
        for (left, right) in left[start..frames]
            .iter_mut()
            .zip(&mut right[start..frames])
        {
            let modulation = self.depth * self.waveform(step);
            match self.kind {
                StockModulationKind::Tremolo => {
                    let gain = 1.0 + modulation;
                    *left = finite_sample(*left * gain);
                    *right = finite_sample(*right * gain);
                }
                StockModulationKind::AutoPan => {
                    *left = finite_sample(*left * (1.0 + 0.5 * modulation));
                    *right = finite_sample(*right * (1.0 - 0.5 * modulation));
                }
            }
            self.phase += step;
            if self.phase >= 1.0 {
                self.phase -= 1.0;
            }
        }
    }
}

#[inline]
fn finite_sample(sample: f32) -> f32 {
    if sample.is_finite() {
        sample
    } else {
        0.0
    }
}

fn triangle(phase: f64) -> f64 {
    1.0 - 4.0 * ((phase + 0.25).fract() - 0.5).abs()
}

fn bandlimited_square(phase: f64, step: f64) -> f64 {
    let square = if phase < 0.5 { 1.0 } else { -1.0 };
    square + poly_blep(phase, step) - poly_blep((phase + 0.5).fract(), step)
}

// Smooth both square-wave edges over the samples surrounding the discontinuity.
fn poly_blep(phase: f64, step: f64) -> f64 {
    if phase < step {
        let offset = phase / step - 1.0;
        return -offset * offset;
    }
    if phase > 1.0 - step {
        let offset = 1.0 + (phase - 1.0) / step;
        return offset * offset;
    }
    0.0
}

#[cfg(test)]
mod tests {
    use super::{StockModulationBody, StockModulationKind};

    #[test]
    fn stock_modulation_tremolo_uses_one_sine_gain_for_both_channels() {
        let mut body = StockModulationBody::new(StockModulationKind::Tremolo, 80.0);
        assert!(body.set_param("rate_hz", 20.0));
        let mut left = [1.0; 4];
        let mut right = [-0.5; 4];
        body.process(&mut left, &mut right, 4);
        assert_eq!(left, [1.0, 1.5, 1.0, 0.5]);
        assert_eq!(right, [-0.5, -0.75, -0.5, -0.25]);
    }

    #[test]
    fn stock_modulation_autopan_keeps_stereo_and_preserves_phase_when_rate_changes() {
        let mut body = StockModulationBody::new(StockModulationKind::AutoPan, 40.0);
        assert!(body.set_param("shape", 1.0));
        assert!(body.set_param("rate_hz", 10.0));
        assert!(body.set_param("depth", 0.5));
        let mut left = [2.0; 4];
        let mut right = [4.0; 4];
        body.process(&mut left[..2], &mut right[..2], 2);
        assert!(body.set_param("rate_hz", 5.0));
        body.process(&mut left[2..], &mut right[2..], 2);
        assert_eq!(left, [2.0, 2.5, 2.0, 1.75]);
        assert_eq!(right, [4.0, 3.0, 4.0, 4.5]);
    }

    #[test]
    fn stock_modulation_square_preserves_finite_edges_and_plateaus() {
        let mut body = StockModulationBody::new(StockModulationKind::Tremolo, 160.0);
        assert!(body.set_param("shape", 1.0));
        assert!(body.set_param("rate_hz", 20.0));
        assert!(body.set_param("depth", 1.0));
        let mut left = [1.0; 8];
        let mut right = [-1.0; 8];
        body.process(&mut left, &mut right, 8);
        assert_eq!(left, [1.0, 2.0, 2.0, 2.0, 1.0, 0.0, 0.0, 0.0]);
        assert_eq!(right, left.map(|sample| -sample));
    }

    #[test]
    fn stock_modulation_replaces_non_finite_outputs_with_silence() {
        let cases = [
            (
                StockModulationKind::Tremolo,
                [2.0, 0.0, 0.0, 0.0, 5.0, 7.0],
                [f32::MAX, 0.0, 0.0, 0.0, -3.0, -7.0],
            ),
            (
                StockModulationKind::AutoPan,
                [2.0, 0.0, 0.0, 2.0, 5.0, 7.0],
                [f32::MAX, -f32::MAX * 0.5, 0.0, -3.0, -3.0, -7.0],
            ),
        ];

        for (kind, expected_left, expected_right) in cases {
            let mut body = StockModulationBody::new(kind, 4.0);
            assert!(body.set_param("rate_hz", 1.0));
            assert!(body.set_param("depth", 1.0));

            let mut left = [2.0, f32::MAX, f32::NAN, 4.0, 5.0, 7.0];
            let mut right = [f32::MAX, -f32::MAX, f32::NEG_INFINITY, -2.0, -3.0, -7.0];
            body.process(&mut left, &mut right, 5);

            assert_eq!(left, expected_left, "{kind:?} left");
            assert_eq!(right, expected_right, "{kind:?} right");
        }
    }
}
