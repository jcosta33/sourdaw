/// Project-wide pan law controlling how center-panned energy is compensated
/// relative to Sourdaw's baseline constant-power (-3 dB) stereo pan curve.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum PanLaw {
    /// 0 dB center pan law (+3.0 dB relative to -3 dB baseline).
    ZeroDb,
    /// -3 dB constant-power pan law (default, 0.0 dB compensation delta).
    #[default]
    Minus3Db,
    /// -4.5 dB pan law (-1.5 dB relative to -3 dB baseline).
    Minus4Point5Db,
    /// -6 dB linear-sum pan law (-3.0 dB relative to -3 dB baseline).
    Minus6Db,
}

impl PanLaw {
    /// Parse an exact supported pan law in decibels (`0`, `-3`, `-4.5`, `-6`).
    pub const fn from_db(db: f64) -> Option<Self> {
        if db == 0.0 {
            Some(Self::ZeroDb)
        } else if db == -3.0 {
            Some(Self::Minus3Db)
        } else if db == -4.5 {
            Some(Self::Minus4Point5Db)
        } else if db == -6.0 {
            Some(Self::Minus6Db)
        } else {
            None
        }
    }

    /// Pan law attenuation at center in decibels.
    pub const fn db(self) -> f32 {
        match self {
            Self::ZeroDb => 0.0,
            Self::Minus3Db => -3.0,
            Self::Minus4Point5Db => -4.5,
            Self::Minus6Db => -6.0,
        }
    }

    /// Decibel delta at center relative to the -3 dB baseline.
    pub const fn center_delta_db(self) -> f32 {
        match self {
            Self::ZeroDb => 3.0,
            Self::Minus3Db => 0.0,
            Self::Minus4Point5Db => -1.5,
            Self::Minus6Db => -3.0,
        }
    }
}

/// Threshold below which a gliding `PanLawSmoother` snaps onto its target,
/// preventing denormals and ensuring exact convergence to `0.0`.
const PAN_LAW_SETTLED_EPSILON: f32 = 1e-6;

/// One-pole exponential smoother for project-wide pan-law `center_delta_db`.
///
/// Mirrors `MasterFader` so live pan-law changes glide smoothly without clicks
/// while offline or initial-load changes (`smoothing = None`) snap immediately.
#[derive(Clone, Copy, Debug)]
pub(crate) struct PanLawSmoother {
    pub(crate) value: f32,
    pub(crate) target: f32,
    pub(crate) smoothing: f32,
}

impl PanLawSmoother {
    pub(crate) const fn new(center_delta_db: f32) -> Self {
        Self {
            value: center_delta_db,
            target: center_delta_db,
            smoothing: 1.0,
        }
    }

    pub(crate) fn set_target(
        &mut self,
        center_delta_db: f32,
        smoothing_seconds: Option<f32>,
        sample_rate: f32,
    ) {
        let Some(tc) = smoothing_seconds else {
            self.value = center_delta_db;
            self.target = center_delta_db;
            self.smoothing = 1.0;
            return;
        };
        if !tc.is_finite() || tc <= 0.0 || !sample_rate.is_finite() || sample_rate <= 0.0 {
            self.value = center_delta_db;
            self.target = center_delta_db;
            self.smoothing = 1.0;
            return;
        }
        self.target = center_delta_db;
        self.smoothing = (1.0 - (-1.0 / (f64::from(tc) * f64::from(sample_rate))).exp()) as f32;
    }

    pub(crate) const fn settled(&self) -> bool {
        self.value == self.target
    }

    pub(crate) fn next(&mut self) -> f32 {
        let current = self.value;
        let advanced = self.value + (self.target - self.value) * self.smoothing;
        let stalled = advanced == self.value;
        let within_epsilon = (self.target - advanced).abs() < PAN_LAW_SETTLED_EPSILON;
        self.value = if stalled || within_epsilon {
            self.target
        } else {
            advanced
        };
        current
    }

    pub(in crate::timeline) fn prepare_block<'a>(
        &mut self,
        scratch: &'a mut [f32],
        frames: usize,
    ) -> PanLawBlock<'a> {
        if self.settled() {
            return PanLawBlock::Constant(self.value);
        }
        let deltas = &mut scratch[..frames];
        for delta in deltas.iter_mut() {
            *delta = self.next();
        }
        PanLawBlock::Ramped(deltas)
    }
}

/// Pan-law delta-dB state passed into `apply_pan` for one render block.
#[derive(Clone, Copy)]
pub(in crate::timeline) enum PanLawBlock<'a> {
    Constant(f32),
    Ramped(&'a [f32]),
}

impl PanLawBlock<'_> {
    #[inline]
    pub(in crate::timeline) const fn for_track(self, bypassed: bool) -> Self {
        if bypassed {
            Self::Constant(0.0)
        } else {
            self
        }
    }

    #[inline]
    pub(in crate::timeline) fn delta_at(self, index: usize) -> f32 {
        match self {
            Self::Constant(delta_db) => delta_db,
            Self::Ramped(deltas) => deltas[index],
        }
    }
}

/// Multiplicative compensation gain applied to pan gains for a given `pan` in
/// `[-1, 1]` and `center_delta_db`.
#[inline]
pub(in crate::timeline) fn pan_law_compensation_gain(pan: f32, center_delta_db: f32) -> f32 {
    if center_delta_db == 0.0 {
        return 1.0;
    }
    let pan = pan.clamp(-1.0, 1.0);
    if pan.abs() >= 1.0 {
        return 1.0;
    }
    let weight = (pan * std::f32::consts::FRAC_PI_2).cos();
    10.0f32.powf((center_delta_db * weight) / 20.0)
}
