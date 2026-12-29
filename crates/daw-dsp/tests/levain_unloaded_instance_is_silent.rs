//! The engine-side contract for an unloaded Levain instance and a direct DSP
//! reset.
//!
//! A freshly constructed Levain instance that has never called `clear_zones`
//! renders *digital silence*, not a fallback tone. The fallback is constructed
//! `enabled: false`, and only `clear_zones()` arms it. The current sample
//! loader starts with `begin_sample_bank`, which does not arm it; starting a
//! load does not itself arm the fallback.
//!
//! The first test pins the unloaded-instance silence. The second calls
//! `clear_zones` directly and pins that the direct reset makes the fallback
//! audible. If someone later arms the fallback at construction, the first test
//! fails and this comment explains why that is not the fix for missing
//! samples: a sine tone is audible garbage that merely *looks* working. The
//! missing content still has to be loaded.

#![allow(clippy::unwrap_used, reason = "tests assert by unwrapping")]

use daw_dsp::levain::LevainInstance;

const SAMPLE_RATE: f32 = 48_000.0;
const BLOCK: usize = 128;
const BLOCKS: usize = 64;

/// Render `BLOCKS` blocks and return the peak absolute sample across L+R.
fn render_peak(instance: &mut LevainInstance) -> f32 {
    let mut peak = 0.0_f32;
    for _ in 0..BLOCKS {
        let left_ptr = instance.process(BLOCK as u32);
        let right_ptr = instance.get_right_ptr();
        // SAFETY: `left_ptr` is the instance's left buffer, allocated at
        // `LEVAIN_BLOCK_FRAMES` (4096) floats in `LevainInstance::new` and never resized;
        // `process` just filled it, `BLOCK` is 128, and the slice is dropped before the
        // next `process` call.
        let left = unsafe { std::slice::from_raw_parts(left_ptr, BLOCK) };
        // SAFETY: `right_ptr` is the instance's right buffer, likewise 4096 floats from `new`
        // and never resized; `process` just filled it, `BLOCK` is 128, and the slice is
        // dropped before the next `process` call.
        let right = unsafe { std::slice::from_raw_parts(right_ptr, BLOCK) };
        for sample in left.iter().chain(right.iter()) {
            peak = peak.max(sample.abs());
        }
    }
    peak
}

#[test]
fn an_instance_that_never_began_a_load_renders_silence_not_a_fallback_tone() {
    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    instance.note_on(69, 100);

    let peak = render_peak(&mut instance);

    assert_eq!(
        instance.active_voices(),
        0,
        "an unloaded instance allocated a voice; the zone lookup or fallback arming changed"
    );
    assert_eq!(
        peak, 0.0,
        "an unloaded instance produced output (peak {peak}); if the fallback is now armed at \
         construction, note that a sine tone is not a fix for missing orchestral samples"
    );
}

#[test]
fn beginning_a_load_arms_the_fallback_so_the_instance_is_audible() {
    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    // `clear_zones` is the direct DSP reset operation, and it is
    // the only thing that arms the fallback. This test reaches it directly.
    instance.clear_zones();
    instance.note_on(69, 100);

    let peak = render_peak(&mut instance);

    assert_eq!(
        instance.active_voices(),
        1,
        "an armed instance did not allocate a voice for a held note"
    );
    assert!(
        peak > 0.05,
        "an armed instance rendered peak {peak}, expected an audible fallback tone"
    );
}
