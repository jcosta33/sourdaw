use super::errors::ResampleError;
use super::model::SPEECH_MODEL_SAMPLE_RATE_HZ;
use super::sensitive::{SensitiveF64Buffers, SensitiveResampler, SensitiveResamplerOutput};
use audioadapter_buffers::direct::SequentialSliceOfVecs;
use rubato::{
    Async, FixedAsync, Resampler, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
};

/// Convert interleaved multi-channel audio to mono by averaging channels.
pub(crate) fn to_mono(samples: &[f32], channels: usize) -> Vec<f32> {
    samples
        .chunks(channels)
        .map(|frame| frame.iter().sum::<f32>() / channels as f32)
        .collect()
}

/// Runs a fallible resampler step while retaining its f64 input under RAII
/// erasure. The guard exists before the supplied operation begins, so both an
/// error return and panic unwind erase the converted microphone samples.
pub(crate) fn with_sensitive_resampler_input<T>(
    input: Vec<f64>,
    operation: impl FnOnce(&[Vec<f64>]) -> Result<T, ResampleError>,
) -> Result<T, ResampleError> {
    let input = SensitiveF64Buffers(vec![input]);
    operation(&input.0)
}

/// Resample mono audio from `src_rate` to 16 kHz using rubato.
pub(crate) fn resample_to_16k(input: &[f32], src_rate: u32) -> Result<Vec<f32>, ResampleError> {
    if input.is_empty() {
        return Ok(vec![]);
    }

    let params = SincInterpolationParameters {
        sinc_len: 256,
        f_cutoff: Some(0.95),
        interpolation: SincInterpolationType::Linear,
        oversampling_factor: 256,
        window: WindowFunction::BlackmanHarris2,
    };

    let ratio = SPEECH_MODEL_SAMPLE_RATE_HZ / f64::from(src_rate);

    let mut resampler = SensitiveResampler(
        Async::<f64>::new_sinc(ratio, 2.0, &params, 1024, 1, FixedAsync::Input)
            .map_err(ResampleError::Create)?,
    );

    let input_f64 = input.iter().map(|&sample| sample as f64).collect();
    let frames = input.len();
    let resampled = with_sensitive_resampler_input(input_f64, |channels| {
        let adapter =
            SequentialSliceOfVecs::new(channels, 1, frames).map_err(ResampleError::Buffer)?;
        let needed = resampler.0.process_all_needed_output_len(frames);
        let mut output = SensitiveResamplerOutput(vec![0.0; needed]);
        let (_input, output_len) = resampler
            .0
            .process_all_into_buffer(&adapter, &mut output.buffer_mut()?, frames, None)
            .map_err(ResampleError::Process)?;
        output.copy_f32(output_len)
    })?;

    Ok(resampled)
}
