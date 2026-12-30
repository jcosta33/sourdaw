//! Audio bus layout construction and programme binding.

use super::super::error::ClapError;
use super::super::error::PortDirection;
use super::AudioBusLayout;
use super::ClapProgramme;
use super::PortBuffers;
use super::MAX_BUFFER;
use super::MAX_RUNTIME_AUDIO_CHANNELS;
use super::NEXT_AUDIO_LAYOUT;
use crate::traits::AudioPort;
use crate::traits::AudioPortDirection;
use crate::traits::ProgrammeBinding;
use clap_sys::audio_buffer::clap_audio_buffer;
use std::ptr;
use std::sync::atomic::Ordering;

impl AudioBusLayout {
    /// The layout of a plugin that declares no audio ports.
    pub(in crate::clap_wrapper) fn portless() -> Self {
        Self {
            generation: 0,
            previous_detector_channel: None,
            aux_return_allowed: false,
            ports: Vec::new(),
            programme_input: None,
            programme_output: None,
            input_scratch: Box::new([]),
            output_scratch: Box::new([]),
            input_channel_ptrs: Vec::new(),
            output_channel_ptrs: Vec::new(),
            input_buffers: Vec::new(),
            output_buffers: Vec::new(),
        }
    }

    /// The layout for a declared port list: channel counts per port, inputs
    /// then outputs, in declaration order.
    ///
    /// Free of any plugin call so the buffer arithmetic is testable against
    /// plain numbers, and so the load path only owes the reading.
    #[cfg(test)]
    pub(in crate::clap_wrapper) fn declared(
        input_ports: &[u32],
        output_ports: &[u32],
    ) -> Result<Self, ClapError> {
        Self::build(input_ports, output_ports, Vec::new(), Vec::new())
    }

    pub(in crate::clap_wrapper) fn build(
        input_ports: &[u32],
        output_ports: &[u32],
        mut input_descriptions: Vec<AudioPort>,
        mut output_descriptions: Vec<AudioPort>,
    ) -> Result<Self, ClapError> {
        let build = |ports: &[u32], direction: PortDirection| -> Result<PortBuffers, ClapError> {
            let total_channels: u32 = ports.iter().copied().try_fold(0u32, |sum, channels| {
                sum.checked_add(channels)
                    .filter(|_| channels > 0)
                    .ok_or(ClapError::PortChannelCountUnusable { direction })
            })?;
            if total_channels > MAX_RUNTIME_AUDIO_CHANNELS {
                return Err(ClapError::AudioChannelCountExceedsBounds { direction });
            }
            let mut scratch = vec![0.0f32; total_channels as usize * MAX_BUFFER].into_boxed_slice();
            let mut pointers = Vec::with_capacity(total_channels as usize);
            for channel in 0..total_channels as usize {
                // SAFETY: `scratch` holds `total_channels * MAX_BUFFER` samples and
                // `channel < total_channels`, so the offset stays inside the allocation.
                pointers.push(unsafe { scratch.as_mut_ptr().add(channel * MAX_BUFFER) });
            }
            let buffers = ports
                .iter()
                .scan(0usize, |offset, channels| {
                    let port = clap_audio_buffer {
                        // `clap_audio_buffer.data32` is `*mut *mut f32` for both
                        // directions; the input buffers are read-only by
                        // contract, and the cast states the struct's shape.
                        // SAFETY: `offset` is the sum of the earlier ports' channel
                        // counts, each > 0, so it is below `pointers.len()` (the total).
                        data32: unsafe { pointers.as_ptr().add(*offset) } as *mut *mut f32,
                        data64: ptr::null_mut(),
                        channel_count: *channels,
                        latency: 0,
                        constant_mask: 0,
                    };
                    *offset += *channels as usize;
                    Some(port)
                })
                .collect();
            Ok((scratch, pointers, buffers))
        };

        let (input_scratch, input_channel_ptrs, input_buffers) =
            build(input_ports, PortDirection::Input)?;
        let (output_scratch, output_channel_ptrs, output_buffers) =
            build(output_ports, PortDirection::Output)?;
        let programme_input = ClapProgramme::bind(
            AudioPortDirection::Input,
            input_ports,
            &mut input_descriptions,
        );
        let programme_output = ClapProgramme::bind(
            AudioPortDirection::Output,
            output_ports,
            &mut output_descriptions,
        );
        input_descriptions.extend(output_descriptions);
        Ok(Self {
            generation: NEXT_AUDIO_LAYOUT.fetch_add(1, Ordering::Relaxed),
            previous_detector_channel: None,
            aux_return_allowed: false,
            ports: input_descriptions,
            programme_input,
            programme_output,
            input_scratch,
            output_scratch,
            input_channel_ptrs,
            output_channel_ptrs,
            input_buffers,
            output_buffers,
        })
    }
}

impl ClapProgramme {
    pub(in crate::clap_wrapper) fn bind(
        direction: AudioPortDirection,
        widths: &[u32],
        ports: &mut [AudioPort],
    ) -> Option<Self> {
        let programme = ProgrammeBinding::bind((0, *widths.first()? as usize), direction, ports)?;
        let preceding_channels: usize = widths[..programme.row]
            .iter()
            .map(|width| *width as usize)
            .sum();
        Some(Self {
            sample_offset: preceding_channels * MAX_BUFFER,
            channels: programme.channels,
        })
    }
}
