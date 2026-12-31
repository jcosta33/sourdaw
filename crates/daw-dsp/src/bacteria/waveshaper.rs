//! Custom waveshaper for Bacteria: a drawn transfer function f(x).
//!
//! The curve is one cubic Bezier from (-1, -1) to (1, 1) with two movable
//! handles. Keeping both handle x values inside -1..1 keeps x non-decreasing
//! along the curve, so it is a function of its input.

/// The input level at the drawing's right edge, and the negative of the one at
/// its left edge. Louder inputs stay at the end points.
const DRIVE_CURVE_SPAN: f32 = 2.5;

/// Entries in the lookup table spanning the drawing's x, -1..1.
const LUT_SIZE: usize = 1024;

/// Points walked along the curve to fill the table.
const CURVE_STEPS: usize = 1024;

/// One of the four numbers that place the curve's two handles.
#[derive(Clone, Copy)]
pub enum HandleCoordinate {
    X1,
    Y1,
    X2,
    Y2,
}

pub struct CustomWaveshaper {
    /// `[x1, y1, x2, y2]`, each within -1..1.
    handles: [f32; 4],
    lut: Vec<f32>,
    /// The curve's level at input 0, taken off every output so that silence in
    /// stays exactly silent.
    rest_level: f32,
    lut_dirty: bool,
}

impl CustomWaveshaper {
    pub fn new() -> Self {
        let mut waveshaper = Self {
            // The start handles, whose curve lies close to `tanh`.
            handles: [0.21, -1.0, -0.21, 1.0],
            lut: vec![0.0; LUT_SIZE],
            rest_level: 0.0,
            lut_dirty: true,
        };
        waveshaper.rebuild_lut();
        waveshaper
    }

    /// Move one handle coordinate, clamped to -1..1. A non-finite value is
    /// ignored.
    pub fn set_handle(&mut self, coordinate: HandleCoordinate, value: f32) {
        if !value.is_finite() {
            return;
        }

        let value = value.clamp(-1.0, 1.0);
        let slot = &mut self.handles[coordinate as usize];
        if *slot != value {
            *slot = value;
            self.lut_dirty = true;
        }
    }

    /// Fill the table in one pass along the curve. Runs on the audio thread, so
    /// it must not allocate.
    fn rebuild_lut(&mut self) {
        let mut step = 0;
        let mut previous = (-1.0, -1.0);
        let mut next = previous;

        for (index, entry) in self.lut.iter_mut().enumerate() {
            let x = -1.0 + 2.0 * index as f32 / (LUT_SIZE - 1) as f32;
            while next.0 < x && step < CURVE_STEPS {
                step += 1;
                previous = next;
                next = point_on_curve(self.handles, step as f32 / CURVE_STEPS as f32);
            }

            let span = next.0 - previous.0;
            *entry = if span > 0.0 {
                previous.1 + (x - previous.0) / span * (next.1 - previous.1)
            } else {
                next.1
            };
        }

        // With a handle near x = 1, x rounds to 1 before the walk reaches the
        // curve's end, which would leave the last entry short of it.
        self.lut[LUT_SIZE - 1] = 1.0;

        self.rest_level = self.lookup(0.0);
        self.lut_dirty = false;
    }

    fn lookup(&self, input: f32) -> f32 {
        let x = (input / DRIVE_CURVE_SPAN).clamp(-1.0, 1.0);
        let position = (x + 1.0) * 0.5 * (LUT_SIZE - 1) as f32;
        let lower = (position as usize).min(LUT_SIZE - 2);
        let fraction = position - lower as f32;

        self.lut[lower] * (1.0 - fraction) + self.lut[lower + 1] * fraction
    }

    /// Process a single sample through the transfer function.
    pub fn process_sample(&mut self, input: f32) -> f32 {
        if self.lut_dirty {
            self.rebuild_lut();
        }

        self.lookup(input) - self.rest_level
    }
}

impl Default for CustomWaveshaper {
    fn default() -> Self {
        Self::new()
    }
}

/// The point at parameter `t` of the curve with handles `[x1, y1, x2, y2]`.
fn point_on_curve([x1, y1, x2, y2]: [f32; 4], t: f32) -> (f32, f32) {
    let mt = 1.0 - t;
    let start = mt * mt * mt;
    let first = 3.0 * mt * mt * t;
    let second = 3.0 * mt * t * t;
    let end = t * t * t;

    (
        first * x1 + second * x2 + end - start,
        first * y1 + second * y2 + end - start,
    )
}
