//! Audio-thread scratch fill, pass-through and output copying.

use super::AudioBusLayout;
use super::MAX_BUFFER;
use crate::traits::ClapAuxOutput;
use crate::traits::ClapDetectorBinding;

/// Write silence over the engine's bus, for a block whose output the plugin
/// did not produce.
pub(in crate::clap_wrapper) fn silence_outputs(outputs: &mut [&mut [f32]], num_samples: usize) {
    for out in outputs.iter_mut() {
        let len = num_samples.min(out.len());
        out[..len].fill(0.0);
    }
}

/// Copy the engine's stereo channels into the declared input scratch.
///
/// Programme is confined to its own confirmed or legacy input row. The
/// other rows hold silence unless addressed by a separate detector binding.
pub(in crate::clap_wrapper) fn fill_input_scratch(
    audio: &mut AudioBusLayout,
    inputs: &[&[f32]],
    n_samp: usize,
) {
    let Some(programme) = &audio.programme_input else {
        return;
    };
    let channels = inputs.len().min(2).min(programme.channels);
    for (channel, source) in inputs.iter().enumerate().take(channels) {
        let offset = programme.sample_offset + channel * MAX_BUFFER;
        let destination = &mut audio.input_scratch[offset..][..n_samp];
        let len = source.len().min(n_samp);
        destination[..len].copy_from_slice(&source[..len]);
        destination[len..].fill(0.0);
    }
}

pub(in crate::clap_wrapper) fn fill_detector_scratch(
    audio: &mut AudioBusLayout,
    detector: Option<(ClapDetectorBinding, &[f32])>,
    frames: usize,
) {
    let detector = detector.filter(|(binding, _)| {
        binding.layout == audio.generation
            && binding.channel < audio.input_scratch.len() / MAX_BUFFER
    });
    let channel = detector.map(|(binding, _)| binding.channel);
    if let Some(previous) = audio
        .previous_detector_channel
        .filter(|previous| Some(*previous) != channel)
    {
        let offset = previous * MAX_BUFFER;
        audio.input_scratch[offset..][..MAX_BUFFER].fill(0.0);
    }
    audio.previous_detector_channel = channel;
    if let Some((binding, samples)) = detector {
        let offset = binding.channel * MAX_BUFFER;
        let destination = &mut audio.input_scratch[offset..][..frames];
        let count = samples.len().min(frames);
        destination[..count].copy_from_slice(&samples[..count]);
        destination[count..].fill(0.0);
    }
}

pub(in crate::clap_wrapper) fn sum_aux_output(
    audio: &AudioBusLayout,
    auxiliary: ClapAuxOutput<'_>,
    frames: usize,
) {
    let binding = auxiliary.binding;
    for (channel, target) in [auxiliary.left, auxiliary.right].into_iter().enumerate() {
        let offset = binding.channels[channel] * MAX_BUFFER;
        for (dst, src) in target
            .iter_mut()
            .zip(&audio.output_scratch[offset..][..frames])
        {
            *dst += *src;
        }
    }
}

/// Copy the declared output scratch back onto the engine's stereo bus.
///
/// Only the *main* output port — the first declared one — is the engine's
/// stereo return. Its own channel count decides how many scratch channels are
/// copied, and every later port is auxiliary: its buses go to their own
/// scratch. Only an explicitly routed auxiliary is read, separately from
/// programme, into its receiving Bus. Declared channel 0 is
/// the engine's left and channel 1 its right. A main port declaring a single
/// channel is mono, and a mono plugin on a stereo bus sounds from the middle —
/// every DAW duplicates it to both channels, where a literal copy would leave
/// the right channel silent.
pub(in crate::clap_wrapper) fn read_output_scratch(
    audio: &AudioBusLayout,
    outputs: &mut [&mut [f32]],
    n_samp: usize,
) {
    let Some(programme) = &audio.programme_output else {
        return;
    };
    let copy_channel = |channel: usize, out: &mut [f32]| {
        let len = n_samp.min(out.len());
        let offset = programme.sample_offset + channel * MAX_BUFFER;
        out[..len].copy_from_slice(&audio.output_scratch[offset..][..len]);
    };
    if outputs.is_empty() {
        return;
    }
    match programme.channels {
        1 => {
            if let Some(left) = outputs.first_mut() {
                copy_channel(0, left);
            }
            if let Some(right) = outputs.get_mut(1) {
                copy_channel(0, right);
            }
        }
        _ => {
            for (channel, out) in outputs.iter_mut().enumerate() {
                if channel >= programme.channels {
                    break;
                }
                copy_channel(channel, out);
            }
        }
    }
}

/// Pass the block through unchanged, for every case where the plugin must not
/// be handed it: not activated, or not in the CLAP processing state, or without
/// declared audio ports.
pub(in crate::clap_wrapper) fn copy_inputs_to_outputs(
    inputs: &[&[f32]],
    outputs: &mut [&mut [f32]],
    num_samples: usize,
) {
    for (ch, out) in outputs.iter_mut().enumerate() {
        if ch < inputs.len() {
            let len = num_samples.min(inputs[ch].len()).min(out.len());
            out[..len].copy_from_slice(&inputs[ch][..len]);
        }
    }
}
