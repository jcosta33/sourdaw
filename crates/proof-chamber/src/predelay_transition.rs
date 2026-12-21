//! Crossfade stationary pre-delay taps without sweeping their pitch.
pub(crate) struct PredelayTransition {
    from: usize,
    to: usize,
    pending: Option<usize>,
    phase: usize,
    duration: usize,
    started: bool,
}

impl PredelayTransition {
    pub(crate) fn new(initial: usize, sample_rate: f32) -> Self {
        Self {
            from: initial,
            to: initial,
            pending: None,
            phase: 0,
            duration: ((sample_rate * 0.01) as usize).max(2),
            started: false,
        }
    }

    pub(crate) fn set(&mut self, target: usize) {
        if !self.started {
            self.from = target;
            self.to = target;
        } else if self.phase == 0 {
            self.to = target;
        } else {
            self.pending = if target == self.to {
                None
            } else {
                Some(target)
            };
        }
    }

    pub(crate) fn read(&mut self, tap: impl Fn(usize) -> f32) -> f32 {
        self.started = true;
        if self.from == self.to {
            return tap(self.to);
        }
        let t = self.phase as f32 / (self.duration - 1) as f32;
        let blend = t * t * (3.0 - 2.0 * t);
        let result = if self.phase == 0 {
            tap(self.from)
        } else if self.phase + 1 == self.duration {
            tap(self.to)
        } else {
            tap(self.from) * (1.0 - blend) + tap(self.to) * blend
        };
        self.phase += 1;
        if self.phase == self.duration {
            self.from = self.to;
            self.phase = 0;
            if let Some(next) = self.pending.take() {
                self.to = next;
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::PredelayTransition;

    #[test]
    fn initial_recall_reset_and_exact_endpoints() {
        let tap = |n| if n == 0 { -0.0 } else { n as f32 };
        let mut d = PredelayTransition::new(15, 1000.0);
        d.set(0);
        assert_eq!(d.read(tap).to_bits(), (-0.0_f32).to_bits());
        d.set(499);
        assert_eq!(d.read(tap).to_bits(), (-0.0_f32).to_bits());
        for _ in 0..9 {
            d.read(tap);
        }
        assert_eq!(d.read(tap), 499.0);
        let mut reset = PredelayTransition::new(15, 1000.0);
        reset.set(499);
        assert_eq!(reset.read(tap), 499.0);
    }

    #[test]
    fn repeated_target_does_not_restart_and_latest_retarget_waits() {
        let tap = |n| n as f32;
        let mut d = PredelayTransition::new(0, 1000.0);
        d.read(tap);
        d.set(100);
        assert_eq!(d.read(tap), 0.0);
        let before = d.read(tap);
        d.set(100);
        assert!(d.read(tap) > before);
        d.set(30);
        d.set(40);
        for _ in 0..6 {
            d.read(tap);
        }
        assert_eq!(d.read(tap), 100.0);
        assert_eq!(d.read(tap), 100.0);
        for _ in 0..9 {
            d.read(tap);
        }
        assert_eq!(d.read(tap), 40.0);
    }
    #[test]
    fn writes_before_first_fade_sample_select_latest_or_cancel() {
        let tap = |n| n as f32;
        let mut d = PredelayTransition::new(0, 1000.0);
        assert_eq!(d.read(tap), 0.0);
        d.set(100);
        d.set(40);
        assert_eq!(d.read(tap), 0.0);
        for _ in 0..9 {
            d.read(tap);
        }
        assert_eq!(d.read(tap), 40.0);
        d.set(100);
        d.set(40);
        for _ in 0..12 {
            assert_eq!(d.read(tap), 40.0);
        }
    }
}
