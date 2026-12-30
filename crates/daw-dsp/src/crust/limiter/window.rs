/// Running maximum over a sliding window, in amortised O(1) per sample.
///
/// A monotonic deque held in a fixed ring: candidates are pushed once and
/// removed once, so no per-sample allocation and no scan of the window.
pub(super) struct PeakWindow {
    index: Vec<usize>,
    value: Vec<f32>,
    head: usize,
    len: usize,
    next_index: usize,
    window_start: usize,
}

impl PeakWindow {
    pub(super) fn new(capacity: usize) -> Self {
        Self {
            index: vec![0; capacity],
            value: vec![0.0; capacity],
            head: 0,
            len: 0,
            next_index: 0,
            window_start: 0,
        }
    }

    fn capacity(&self) -> usize {
        self.value.len()
    }

    pub(super) fn clear(&mut self) {
        self.head = 0;
        self.len = 0;
        self.next_index = 0;
        self.window_start = 0;
    }

    #[inline]
    fn slot(&self, offset: usize) -> usize {
        (self.head + offset) % self.capacity()
    }

    #[inline]
    pub(super) fn push(&mut self, peak: f32) {
        let index = self.next_index;
        self.next_index = self.next_index.wrapping_add(1);

        while self.len > 0 {
            let back = self.slot(self.len - 1);
            if self.value[back] > peak {
                break;
            }
            self.len -= 1;
        }

        if self.len < self.capacity() {
            let back = self.slot(self.len);
            self.index[back] = index;
            self.value[back] = peak;
            self.len += 1;
        }
    }

    #[inline]
    pub(super) fn max(&self) -> f32 {
        if self.len == 0 {
            return 0.0;
        }
        self.value[self.head]
    }

    #[inline]
    pub(super) fn advance(&mut self) {
        if self.len > 0 && self.index[self.head] == self.window_start {
            self.head = self.slot(1);
            self.len -= 1;
        }
        self.window_start = self.window_start.wrapping_add(1);
    }
}
