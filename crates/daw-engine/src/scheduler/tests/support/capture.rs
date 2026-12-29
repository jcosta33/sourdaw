//! Shared test support.

// @generated-imports-begin
use std::any::Any;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::plugin_slot::CaptureInputBlock;
use crate::plugin_slot::NativePlugin;
// @generated-imports-end

/// What reached a consumer's input tap, recorded without allocating so the
/// same fake serves the delivery tests and the guard that runs
/// `deliver_capture` under `assert_no_alloc`.
#[derive(Default)]
pub(in crate::scheduler) struct CaptureTap {
    pub(in crate::scheduler) blocks: AtomicUsize,
    pub(in crate::scheduler) served_blocks: AtomicUsize,
    pub(in crate::scheduler) frames: AtomicUsize,
    pub(in crate::scheduler) latency_frames: AtomicUsize,
    pub(in crate::scheduler) position_frames: AtomicU64,
    /// `f32::to_bits` of the first sample on each side: what tells audio
    /// that arrived from the silence an unserved block carries.
    pub(in crate::scheduler) first_left: AtomicU32,
    pub(in crate::scheduler) first_right: AtomicU32,
}

pub(in crate::scheduler) struct CaptureTapPlugin {
    pub(in crate::scheduler) tap: Arc<CaptureTap>,
}

impl NativePlugin for CaptureTapPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn process_capture_input(&mut self, block: CaptureInputBlock<'_>) {
        self.tap.blocks.fetch_add(1, Ordering::Relaxed);
        if block.served {
            self.tap.served_blocks.fetch_add(1, Ordering::Relaxed);
        }
        self.tap.frames.store(block.frames, Ordering::Relaxed);
        self.tap
            .latency_frames
            .store(block.latency_frames, Ordering::Relaxed);
        self.tap
            .position_frames
            .store(block.position_frames, Ordering::Relaxed);
        self.tap
            .first_left
            .store(first_sample_bits(block.left), Ordering::Relaxed);
        self.tap
            .first_right
            .store(first_sample_bits(block.right), Ordering::Relaxed);
    }

    fn name(&self) -> &str {
        "capture-tap-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

pub(in crate::scheduler) const TAP_LATENCY_FRAMES: usize = 480;

pub(in crate::scheduler) const TAP_POSITION_FRAMES: u64 = 9_600;

pub(in crate::scheduler) const TAP_CONSUMER_ID: usize = 5;

pub(in crate::scheduler) fn first_sample_bits(side: &[f32]) -> u32 {
    side.first().copied().unwrap_or(0.0).to_bits()
}

pub(in crate::scheduler) fn capture_tap_plugin(tap: &Arc<CaptureTap>) -> Box<dyn NativePlugin> {
    Box::new(CaptureTapPlugin {
        tap: Arc::clone(tap),
    })
}

pub(in crate::scheduler) fn capture_block<'a>(
    left: &'a [f32],
    right: &'a [f32],
    served: bool,
) -> CaptureInputBlock<'a> {
    CaptureInputBlock {
        left,
        right,
        frames: left.len(),
        served,
        latency_frames: TAP_LATENCY_FRAMES,
        position_frames: TAP_POSITION_FRAMES,
    }
}
