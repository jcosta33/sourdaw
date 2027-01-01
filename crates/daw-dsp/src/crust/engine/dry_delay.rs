use super::super::limiter::MAX_LOOKAHEAD_SAMPLES;

/// Longest total delay the engine can impose: a band stage's look-ahead plus
/// the safety stage's.
const MAX_TOTAL_LATENCY: usize = MAX_LOOKAHEAD_SAMPLES * 2 + 8;

/// Integer delay that aligns the untouched input with the processed output, so
/// delta listening subtracts two things that happened at the same moment.
pub(super) struct DryDelay {
    left: Vec<f32>,
    right: Vec<f32>,
    write: usize,
}

impl DryDelay {
    pub(super) fn new() -> Self {
        Self {
            left: vec![0.0; MAX_TOTAL_LATENCY + 1],
            right: vec![0.0; MAX_TOTAL_LATENCY + 1],
            write: 0,
        }
    }

    #[inline]
    pub(super) fn push_read(&mut self, left: f32, right: f32, delay: usize) -> (f32, f32) {
        let capacity = self.left.len();
        self.left[self.write] = left;
        self.right[self.write] = right;
        let read = (self.write + capacity - delay.min(capacity - 1)) % capacity;
        let output = (self.left[read], self.right[read]);
        self.write = (self.write + 1) % capacity;
        output
    }

    pub(super) fn reset(&mut self) {
        self.left.fill(0.0);
        self.right.fill(0.0);
        self.write = 0;
    }
}
