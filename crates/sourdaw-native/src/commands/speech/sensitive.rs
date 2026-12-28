use super::errors::ResampleError;
use audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Async, Resampler};
use std::sync::atomic::AtomicU32;
#[cfg(test)]
use std::sync::atomic::Ordering;
use zeroize::Zeroize;

pub(crate) struct SensitiveCaptureBuffer(pub(crate) Vec<f32>);

impl Drop for SensitiveCaptureBuffer {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// Owns the capture ring's slots until Drop has overwritten them. A ring that
/// only deallocated would hand a whole dictation session back to the allocator
/// in the clear, which is why this storage is owned here rather than inside a
/// queue crate.
pub(crate) struct SensitiveCaptureSlots<T: EraseSlots>(pub(crate) T);

pub(crate) trait EraseSlots {
    fn erase_slots(&mut self);

    #[cfg(test)]
    fn slot_bits(&self) -> Vec<u32> {
        Vec::new()
    }
}

impl EraseSlots for Box<[AtomicU32]> {
    fn erase_slots(&mut self) {
        for slot in self.iter_mut() {
            slot.get_mut().zeroize();
        }
    }

    #[cfg(test)]
    fn slot_bits(&self) -> Vec<u32> {
        self.iter()
            .map(|slot| slot.load(Ordering::SeqCst))
            .collect()
    }
}

#[cfg(test)]
thread_local! {
    static ERASED_CAPTURE_SLOT_BITS: std::cell::Cell<Vec<u32>> =
        const { std::cell::Cell::new(Vec::new()) };
}

#[cfg(test)]
pub(crate) fn take_erased_capture_slot_bits() -> Vec<u32> {
    ERASED_CAPTURE_SLOT_BITS.with(std::cell::Cell::take)
}

impl<T: EraseSlots> Drop for SensitiveCaptureSlots<T> {
    fn drop(&mut self) {
        self.0.erase_slots();
        #[cfg(test)]
        {
            ERASED_CAPTURE_SLOT_BITS.with(|bits| bits.set(self.0.slot_bits()));
        }
    }
}

pub(crate) struct SensitiveF64Buffers(pub(crate) Vec<Vec<f64>>);

impl Drop for SensitiveF64Buffers {
    fn drop(&mut self) {
        for buffer in &mut self.0 {
            buffer.zeroize();
        }
    }
}

/// Owns rubato's output allocation until every success, error, or panic path
/// has erased it in place. A bare `Vec<f64>` would only deallocate.
pub(crate) struct SensitiveResamplerOutput<T: EraseOwnedOutput>(pub(crate) T);

pub(crate) trait EraseOwnedOutput {
    fn erase_owned_output(&mut self);
}

impl EraseOwnedOutput for Vec<f64> {
    fn erase_owned_output(&mut self) {
        self.zeroize();
    }
}

impl SensitiveResamplerOutput<Vec<f64>> {
    /// The owned mono output, seen as the interleaved buffer rubato writes.
    pub(crate) fn buffer_mut(&mut self) -> Result<InterleavedSlice<&mut [f64]>, ResampleError> {
        let frames = self.0.len();
        InterleavedSlice::new_mut(&mut self.0, 1, frames).map_err(ResampleError::Buffer)
    }

    pub(crate) fn copy_f32(&self, frames: usize) -> Result<Vec<f32>, ResampleError> {
        let written = self
            .0
            .get(..frames)
            .ok_or(ResampleError::OutputOverrun { frames })?;
        Ok(written.iter().map(|&sample| sample as f32).collect())
    }
}

impl<T: EraseOwnedOutput> Drop for SensitiveResamplerOutput<T> {
    fn drop(&mut self) {
        self.0.erase_owned_output();
    }
}

/// `rubato::Async` retains f64 working/history buffers. Its documented reset
/// clears those buffers, so Drop guarantees cleanup on all exit paths.
pub(crate) struct SensitiveResampler<T: ResetRetainedState>(pub(crate) T);

pub(crate) trait ResetRetainedState {
    fn reset_retained_state(&mut self);
}

impl ResetRetainedState for Async<f64> {
    fn reset_retained_state(&mut self) {
        self.reset();
    }
}

impl<T: ResetRetainedState> Drop for SensitiveResampler<T> {
    fn drop(&mut self) {
        self.0.reset_retained_state();
    }
}
