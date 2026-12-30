use super::support::*;
use super::*;

/// A decode's peak footprint is the PCM it produces. Building the
/// interleaved buffer first and splitting it into lanes afterwards holds
/// both layouts alive at once, so the peak is 2× the file's PCM — on a long
/// import that is the difference between fitting in memory and not.
///
/// The allocator counts a `realloc` as its net change, so ordinary `Vec`
/// growth does not register as a transient second copy; what this measures
/// is a second buffer genuinely alive at the same time as the first.
#[test]
fn decoding_planar_never_holds_a_second_copy_of_the_pcm() {
    const FRAMES: usize = 1 << 20;
    let pcm_bytes = FRAMES * std::mem::size_of::<f32>();
    let file_bytes = pcm_wav(48_000, &vec![0i16; FRAMES]);

    let (audio, peak_bytes) = peak_allocation::measure(|| {
        decode_audio_file_bytes(file_bytes).expect("the fixture must decode")
    });

    assert_eq!(audio.channels, 1);
    assert_eq!(audio.samples.len(), 1);
    assert_eq!(audio.samples[0].len(), FRAMES);
    // Measured: ~1.02× decoding into lanes, ~1.63× when the interleaved
    // buffer is built first and split afterwards. The bound sits between
    // them with room for the decoder's own working buffers.
    assert!(
        peak_bytes < pcm_bytes * 5 / 4,
        "planar decode peaked at {peak_bytes} bytes holding {pcm_bytes} bytes of PCM: \
         a second full copy of the buffer is alive at the same time as the first"
    );
}

#[cfg(test)]
#[global_allocator]
static PEAK_TRACKING_ALLOCATOR: peak_allocation::PeakTracking = peak_allocation::PeakTracking;

/// Per-thread peak heap measurement, so a memory claim about the decoder can be
/// asserted instead of asserted-about.
///
/// The counters are thread-local, which keeps concurrently running tests out of
/// each other's measurement, and `realloc` is booked as its net size change, so
/// a growing `Vec` is not mistaken for two live buffers.
#[cfg(test)]
mod peak_allocation {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;

    thread_local! {
        static LIVE: Cell<isize> = const { Cell::new(0) };
        static PEAK: Cell<isize> = const { Cell::new(0) };
    }

    pub struct PeakTracking;

    // SAFETY: every method forwards its arguments unchanged to `System`,
    // which upholds the `GlobalAlloc` contract, and returns `System`'s result
    // unchanged; the bookkeeping beside it touches only const-initialised
    // thread-local `Cell`s, which neither allocate nor unwind.
    unsafe impl GlobalAlloc for PeakTracking {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            // SAFETY: `layout` arrives under `GlobalAlloc::alloc`'s caller
            // contract (non-zero size), which is exactly what `System.alloc`
            // requires.
            let ptr = unsafe { System.alloc(layout) };
            if !ptr.is_null() {
                record(layout.size() as isize);
            }
            ptr
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            // SAFETY: under `GlobalAlloc::dealloc`'s caller contract `ptr` was
            // allocated by this allocator with `layout`, and every such block
            // came from `System` with that same layout.
            unsafe { System.dealloc(ptr, layout) };
            record(-(layout.size() as isize));
        }

        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            // SAFETY: under `GlobalAlloc::realloc`'s caller contract `ptr` was
            // allocated by this allocator (so by `System`) with `layout`, and
            // `new_size` is non-zero and does not overflow when rounded to
            // `layout.align()` — exactly `System.realloc`'s requirements.
            let next = unsafe { System.realloc(ptr, layout, new_size) };
            if !next.is_null() {
                record(new_size as isize - layout.size() as isize);
            }
            next
        }
    }

    fn record(delta: isize) {
        let _ = LIVE.try_with(|live| {
            let next = live.get() + delta;
            live.set(next);
            let _ = PEAK.try_with(|peak| {
                if next > peak.get() {
                    peak.set(next);
                }
            });
        });
    }

    /// Run `body` and report the high-water mark of heap bytes it held live on
    /// this thread, over and above what was already live when it started.
    pub fn measure<T>(body: impl FnOnce() -> T) -> (T, usize) {
        let baseline = LIVE.with(Cell::get);
        PEAK.with(|peak| peak.set(baseline));

        let value = body();

        let peak = PEAK.with(Cell::get);
        (value, (peak - baseline).max(0) as usize)
    }
}
