use audioadapter_buffers::direct::InterleavedSlice;
use rubato::{
    Async, FixedAsync, Indexing, Resampler, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
};

use super::bank::LevainBankError;

/// How many sinc taps the bank resampler runs, and the shape of its window.
///
/// The settings `commands::speech` already resamples microphone audio with,
/// reused rather than re-tuned: a bank is converted once, off the audio thread,
/// so quality is the only axis that matters and these are the crate's own
/// high-quality defaults.
const RESAMPLER_SINC_LEN: usize = 256;
const RESAMPLER_OVERSAMPLING: usize = 256;
const RESAMPLER_CHUNK_FRAMES: usize = 1024;
const RESAMPLER_CUTOFF: f32 = 0.95;
/// The widest ratio departure from the nominal one the resampler is built to
/// accept. The ratio never moves after construction here, so this is headroom
/// the crate requires rather than a range this caller uses.
const RESAMPLER_MAX_RELATIVE_RATIO: f64 = 2.0;

/// Where a frame index in material at `from_hz` lands once the material is
/// converted to `to_hz`.
///
/// The same rounding [`resample_interleaved`] sizes its output by, so the last
/// frame of a sample maps onto the last frame of its conversion.
pub(super) fn scale_frames(frame: u32, from_hz: u32, to_hz: u32) -> u32 {
    if from_hz == to_hz {
        return frame;
    }
    (f64::from(frame) * f64::from(to_hz) / f64::from(from_hz)).round() as u32
}

/// Convert interleaved PCM from `from_hz` to `to_hz`, preserving channel
/// identity and answering exactly `round(frames · to / from)` frames, with the
/// resampler's startup delay off the head.
///
/// The resampler's output lags its input by `output_delay()` frames, so the
/// head of what it produces is interpolator warm-up rather than material. This
/// drives it directly instead of calling `process_all_into_buffer`, because
/// that method only trims the delay inside its whole-chunk loop: a clip no
/// longer than one chunk never enters that loop, keeps the warm-up at its head,
/// and loses exactly as much real material off its tail when the caller
/// truncates. Here the chunks, the partial remainder and the silent pumping
/// that flushes the delay are all fed by hand, and the answer is the frames at
/// `[delay, delay + target)` — the same trim for a 700-frame sample as for a
/// 44 100-frame one.
///
/// The target is this caller's own rounding rather than the crate's, so the
/// frame count can never disagree with the one the loop points above are
/// scaled by.
///
/// Deinterleaving is the adapter's job: `InterleavedSlice` presents the buffer
/// to rubato as channels, and the output adapter writes the converted channels
/// back interleaved, so no intermediate planar copy of the bank exists.
pub(super) fn resample_interleaved(
    input: &[f32],
    channels: u8,
    from_hz: u32,
    to_hz: u32,
) -> Result<(Vec<f32>, u32), LevainBankError> {
    let channels = channels as usize;
    debug_assert_ne!(
        from_hz, to_hz,
        "a same-rate conversion is a caller defect: the material is already at the target rate"
    );
    let frames = input.len() / channels;
    if from_hz == to_hz || frames == 0 {
        return Ok((input.to_vec(), frames as u32));
    }
    let target_frames = scale_frames(frames as u32, from_hz, to_hz) as usize;

    let parameters = SincInterpolationParameters {
        sinc_len: RESAMPLER_SINC_LEN,
        f_cutoff: Some(RESAMPLER_CUTOFF),
        interpolation: SincInterpolationType::Linear,
        oversampling_factor: RESAMPLER_OVERSAMPLING,
        window: WindowFunction::BlackmanHarris2,
    };
    let ratio = f64::from(to_hz) / f64::from(from_hz);
    let mut resampler = Async::<f32>::new_sinc(
        ratio,
        RESAMPLER_MAX_RELATIVE_RATIO,
        &parameters,
        RESAMPLER_CHUNK_FRAMES,
        channels,
        FixedAsync::Input,
    )
    .map_err(LevainBankError::ResamplerCreate)?;

    let delay = resampler.output_delay();
    let chunk_frames = resampler.input_frames_next();
    // Every call writes a whole output chunk wherever it is pointed, so the
    // buffer holds what the answer needs plus one chunk of headroom for the
    // call that reaches it.
    let capacity = delay + target_frames + resampler.output_frames_max();

    let source =
        InterleavedSlice::new(input, channels, frames).map_err(LevainBankError::ResamplerInput)?;
    let mut converted = vec![0.0_f32; capacity * channels];
    let mut indexing = Indexing {
        input_offset: 0,
        output_offset: 0,
        active_channels_mask: None,
        partial_len: None,
    };
    {
        let mut destination =
            InterleavedSlice::new_mut(converted.as_mut_slice(), channels, capacity)
                .map_err(LevainBankError::ResamplerOutput)?;
        let mut produced = 0usize;
        let mut frames_left = frames;
        while frames_left > chunk_frames {
            let (taken, made) = resampler
                .process_into_buffer(&source, &mut destination, Some(&indexing))
                .map_err(LevainBankError::Resample)?;
            frames_left -= taken;
            produced += made;
            indexing.input_offset += taken;
            indexing.output_offset += made;
        }
        if frames_left > 0 {
            indexing.partial_len = Some(frames_left);
            let (_taken, made) = resampler
                .process_into_buffer(&source, &mut destination, Some(&indexing))
                .map_err(LevainBankError::Resample)?;
            produced += made;
            indexing.output_offset += made;
        }
        // Silence from here on: the material is spent, and what is still owed
        // is the delay's worth of it the resampler has not let out yet.
        indexing.partial_len = Some(0);
        while produced < delay + target_frames {
            let (_taken, made) = resampler
                .process_into_buffer(&source, &mut destination, Some(&indexing))
                .map_err(LevainBankError::Resample)?;
            produced += made;
            indexing.output_offset += made;
        }
    }

    converted.truncate((delay + target_frames) * channels);
    converted.drain(..delay * channels);
    Ok((converted, target_frames as u32))
}
