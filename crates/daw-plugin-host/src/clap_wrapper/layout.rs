//! Declared CLAP audio bus layout, port metadata and process scratch.

use super::error::ClapError;
use super::error::PortDirection;
use super::instance::ClapWrapper;
use crate::clap_midi_events::ClapNotePort;
use crate::traits::AudioPort;
use crate::traits::AudioPortConnection;
use crate::traits::AudioPortDirection;
use crate::traits::AudioPortIdentity;
use crate::traits::AudioPortRole;
use crate::traits::AudioPortUnavailable;
use crate::traits::ClapAuxOutput;
use crate::traits::ClapAuxOutputBinding;
use crate::traits::ClapAuxOutputs;
use crate::traits::ClapDetectorBinding;
use crate::traits::ProgrammeBinding;
use clap_sys::audio_buffer::clap_audio_buffer;
use clap_sys::ext::audio_ports::clap_audio_port_info;
use clap_sys::ext::audio_ports::clap_plugin_audio_ports;
use clap_sys::ext::audio_ports::CLAP_AUDIO_PORT_IS_MAIN;
use clap_sys::ext::audio_ports::CLAP_EXT_AUDIO_PORTS;
use clap_sys::ext::note_ports::clap_note_port_info;
use clap_sys::ext::note_ports::clap_plugin_note_ports;
use clap_sys::ext::note_ports::CLAP_EXT_NOTE_PORTS;
use clap_sys::ext::note_ports::CLAP_NOTE_DIALECT_CLAP;
use clap_sys::ext::note_ports::CLAP_NOTE_DIALECT_MIDI;
use clap_sys::ext::note_ports::CLAP_NOTE_DIALECT_MIDI_MPE;
use clap_sys::id::CLAP_INVALID_ID;
use clap_sys::plugin::clap_plugin;
use std::mem;
use std::ptr;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

/// Maximum audio buffer size this host supports (must match the max_frames_count passed to activate).
///
/// Lockstep restatement of `daw_engine::audio_thread::MAX_CALLBACK_FRAMES`:
/// no crate edge exists from this crate to the engine, so the value is
/// restated here per the lockstep rule, and `sourdaw-native`'s
/// `host/native_bridge.rs` welds the pair with a compile-time equality assert.
/// A figure below the engine's callback ceiling would not fail loudly: both
/// process paths — `process_audio_internal` here and the VST3 wrapper —
/// clamp `num_samples` to `MAX_BUFFER`, so a larger callback would be
/// silently truncated to this many frames per block.
pub const MAX_BUFFER: usize = 4096;

/// The fewest frames this host promises a `process` call will carry, stated
/// to `activate` as `min_frames_count`.
///
/// One, the floor CLAP bounds the range by, because it is the only promise the
/// engine keeps: a callback is split at a loop seam into spans as short as the
/// distance to the loop end, and a device may run at any period. Promising more
/// lets a plugin size scratch or assert from a bound the host then breaks.
pub const MIN_PROCESS_FRAMES: u32 = 1;

/// The most audio ports, per direction, the runtime will wire for one plugin.
///
/// The same bound and reason as the scanner's: `count` is a plugin-supplied
/// `u32` and an untrusted allocation bound here, because each declared port
/// costs a buffer table row. Real plugins declare a handful.
pub(super) const MAX_RUNTIME_AUDIO_PORTS: u32 = 64;

/// The most audio channels, per direction, a runtime layout will allocate for.
///
/// Scratch is channels × MAX_BUFFER samples per direction, so the cap is a
/// memory bound: a plugin declaring an absurd channel count on a legal number
/// of ports is describing something no host can feed.
pub(super) const MAX_RUNTIME_AUDIO_CHANNELS: u32 = 256;

// ── Declared audio bus layout ───────────────────────────────────────────

/// One direction's scratch audio, the channel pointers into it, and the buffer
/// descriptors the plugin is handed.
pub(super) type PortBuffers = (Box<[f32]>, Vec<*mut f32>, Vec<clap_audio_buffer>);

#[derive(Default)]
pub(super) struct ClapProcessPorts<'a> {
    pub(super) detector: Option<(ClapDetectorBinding, &'a [f32])>,
    pub(super) auxiliary: ClapAuxOutputs<'a>,
}

/// The plugin's declared audio port layout and the preallocated buffers that
/// honour it.
///
/// CLAP's process contract is explicit: "Audio buffers, they must have the
/// same count as specified by `clap_plugin_audio_ports->count()`. The index
/// maps to `clap_plugin_audio_ports->get()`" — one `clap_audio_buffer` per
/// declared port, each carrying that port's own channel count. The port list
/// is readable only while the plugin is deactivated, so it is read once at
/// load and the tables are built there; the audio thread fills and reads
/// scratch and performs no allocation and no pointer arithmetic of its own.
///
/// A plugin that does not implement `clap.audio-ports` "won't have audio
/// ports" — the spec's own words — so it is handed zero buffers and its slot
/// passes audio through, which is the truthful treatment of a note effect.
pub(super) struct AudioBusLayout {
    pub(super) generation: u64,
    pub(super) previous_detector_channel: Option<usize>,
    pub(super) aux_return_allowed: bool,
    pub(super) ports: Vec<AudioPort>,
    pub(super) programme_input: Option<ClapProgramme>,
    pub(super) programme_output: Option<ClapProgramme>,
    /// One flat sample scratch per direction, sized to that direction's
    /// declared channels × MAX_BUFFER and carved up per port by the buffer
    /// tables below. Channels past the engine's stereo pair stay zeroed on the
    /// way in: the input buffers are read-only to the plugin, so nothing
    /// re-dirties them between blocks.
    pub(super) input_scratch: Box<[f32]>,
    pub(super) output_scratch: Box<[f32]>,
    /// The per-channel pointer arrays each direction's buffer table points
    /// into. Owned here because `clap_audio_buffer.data32` holds a raw address
    /// only: the table stays valid exactly as long as this storage does.
    ///
    /// Held for the arrays' lifetime and never read as a value — the buffer
    /// tables below point into what these fields keep alive — for the same
    /// reason `Vst3Module` holds its platform module and host context.
    #[allow(dead_code)]
    pub(super) input_channel_ptrs: Vec<*mut f32>,
    #[allow(dead_code)]
    pub(super) output_channel_ptrs: Vec<*mut f32>,
    /// The `clap_audio_buffer` table itself, one row per declared port with
    /// that port's own channel count and a channel pointer array carved out
    /// of the scratch above. Every pointer is computed once at load against
    /// scratch whose address never moves for the wrapper's life.
    pub(super) input_buffers: Vec<clap_audio_buffer>,
    pub(super) output_buffers: Vec<clap_audio_buffer>,
}

pub(super) struct ClapProgramme {
    pub(super) sample_offset: usize,
    pub(super) channels: usize,
}

impl ClapProgramme {
    pub(super) fn bind(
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

pub(super) static NEXT_AUDIO_LAYOUT: AtomicU64 = AtomicU64::new(1);

impl AudioBusLayout {
    /// The layout of a plugin that declares no audio ports.
    pub(super) fn portless() -> Self {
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
    pub(super) fn declared(input_ports: &[u32], output_ports: &[u32]) -> Result<Self, ClapError> {
        Self::build(input_ports, output_ports, Vec::new(), Vec::new())
    }

    pub(super) fn build(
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

pub(super) fn describe_audio_ports(
    direction: AudioPortDirection,
    descriptors: &[clap_audio_port_info],
) -> impl Iterator<Item = AudioPort> + '_ {
    // CLAP requires the single marked main port, when present, to be first.
    // The callback retains its first-row mapping for old or malformed plugins.
    let malformed_roles = descriptors
        .iter()
        .skip(1)
        .any(|port| port.flags & CLAP_AUDIO_PORT_IS_MAIN != 0);
    descriptors.iter().enumerate().map(move |(index, info)| {
        let name = bounded_clap_name(&info.name);
        let role = if info.flags & CLAP_AUDIO_PORT_IS_MAIN != 0 {
            AudioPortRole::Main
        } else {
            AudioPortRole::Auxiliary
        };
        let duplicate_id = descriptors
            .iter()
            .enumerate()
            .any(|(other_index, other)| other_index != index && other.id == info.id);
        let availability = if info.id == CLAP_INVALID_ID || duplicate_id {
            Err(AudioPortUnavailable::AmbiguousIdentity)
        } else if malformed_roles || !matches!(info.channel_count, 1 | 2) {
            Err(AudioPortUnavailable::UnsupportedLayout)
        } else if name.is_none() {
            Err(AudioPortUnavailable::UnreadableMetadata)
        } else {
            Ok(AudioPortIdentity::Clap(info.id))
        };
        AudioPort {
            direction,
            name,
            role: Some(role),
            channels: Some(info.channel_count as usize),
            availability,
            connection: AudioPortConnection::Disconnected,
        }
    })
}

/// Read a display string out of a fixed-size CLAP char array, or `None` when it
/// carries no terminator within its own bounds.
///
/// `CStr::from_ptr` on one of these arrays trusts the plugin to have placed a
/// NUL somewhere; a name that fills the array reads past it. The scanner has
/// always failed closed on exactly this; the runtime host owes it the same
/// refusal rather than an unbounded read.
pub(super) fn bounded_clap_name(value: &[std::os::raw::c_char]) -> Option<String> {
    let length = value.iter().position(|character| *character == 0)?;
    let bytes = value[..length]
        .iter()
        .map(|character| *character as u8)
        .collect::<Vec<_>>();
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

impl ClapWrapper {
    /// Read the plugin's declared audio port layout.
    ///
    /// Must run before `activate`: CLAP states the port scan "has to be done
    /// while the plugin is deactivated". A plugin without `clap.audio-ports`
    /// has no audio ports — the spec's own rule — and loads as portless rather
    /// than as the stereo pair a hardcode would invent. A plugin whose port
    /// list cannot be read in full is refused: half a port list is a buffer
    /// table this host cannot honestly build.
    ///
    /// # Safety
    /// `plugin_ref` must be a live, initialised, deactivated `clap_plugin` instance
    /// (or a sound test double), called on the thread that owns its main-thread calls.
    pub(super) unsafe fn read_audio_bus_layout(
        plugin_ref: &clap_plugin,
    ) -> Result<AudioBusLayout, ClapError> {
        // SAFETY: this fn's contract is `query_extension`'s, and
        // `clap_plugin_audio_ports` is the struct CLAP defines for `CLAP_EXT_AUDIO_PORTS`.
        let extension = unsafe {
            Self::query_extension::<clap_plugin_audio_ports>(plugin_ref, CLAP_EXT_AUDIO_PORTS)
        };
        if extension.is_null() {
            return Ok(AudioBusLayout::portless());
        }
        // SAFETY: non-null (checked above); CLAP keeps an extension struct valid for
        // the life of the instance, which outlives this call.
        let audio_ports = unsafe { &*extension };
        let read_direction = |is_input: bool| -> Result<Vec<clap_audio_port_info>, ClapError> {
            let direction = if is_input {
                PortDirection::Input
            } else {
                PortDirection::Output
            };
            let count = audio_ports
                .count
                .ok_or(ClapError::AudioPortsNoCount { direction })?;
            // SAFETY: `count` is the extension's own callback, matched as `Some`, called
            // on the live, deactivated instance on its main thread (this fn's contract).
            let count = unsafe { count(plugin_ref as *const clap_plugin, is_input) };
            if count > MAX_RUNTIME_AUDIO_PORTS {
                return Err(ClapError::AudioPortCountExceedsBounds { direction });
            }
            let get = audio_ports
                .get
                .ok_or(ClapError::AudioPortsNoInfo { direction })?;
            let mut ports = Vec::with_capacity(count as usize);
            for index in 0..count {
                // SAFETY: `clap_audio_port_info` is a C struct of integers, a char
                // array and a raw pointer, for all of which all-zero bytes are valid.
                let mut info: clap_audio_port_info = unsafe { mem::zeroed() };
                // SAFETY: `get` is the extension's own callback, matched as `Some`;
                // `index < count`, and `info` is a live, writable out-parameter.
                if !unsafe { get(plugin_ref as *const clap_plugin, index, is_input, &mut info) } {
                    return Err(ClapError::AudioPortNoInfo { direction, index });
                }
                ports.push(info);
            }
            Ok(ports)
        };
        let inputs = read_direction(true)?;
        let outputs = read_direction(false)?;
        let input_widths: Vec<_> = inputs.iter().map(|port| port.channel_count).collect();
        let output_widths: Vec<_> = outputs.iter().map(|port| port.channel_count).collect();
        AudioBusLayout::build(
            &input_widths,
            &output_widths,
            describe_audio_ports(AudioPortDirection::Input, &inputs).collect(),
            describe_audio_ports(AudioPortDirection::Output, &outputs).collect(),
        )
    }

    /// The port that takes note events in the dialect this host sends, if any.
    ///
    /// The host's note events are `clap_event_note` — the CLAP dialect — so
    /// the port is the first *input* note port that lists that dialect, and
    /// channel messages follow the keys there only if it also lists a MIDI
    /// one. A plugin with no `clap.note-ports` has no note input at all, and a
    /// plugin whose ports speak only MIDI-family dialects cannot read what
    /// this host would send it; both answer `None` rather than have events
    /// routed at a port that will not understand them.
    ///
    /// # Safety
    /// `plugin_ref` must be a live, initialised `clap_plugin` instance (or a sound
    /// test double), called on the thread that owns its main-thread calls.
    pub(super) unsafe fn read_note_input_port(plugin_ref: &clap_plugin) -> Option<ClapNotePort> {
        // SAFETY: this fn's contract is `query_extension`'s, and
        // `clap_plugin_note_ports` is the struct CLAP defines for `CLAP_EXT_NOTE_PORTS`.
        let extension = unsafe {
            Self::query_extension::<clap_plugin_note_ports>(plugin_ref, CLAP_EXT_NOTE_PORTS)
        };
        if extension.is_null() {
            return None;
        }
        // SAFETY: non-null (checked above); CLAP keeps an extension struct valid for
        // the life of the instance, which outlives this call.
        let note_ports = unsafe { &*extension };
        let count = note_ports.count?;
        // SAFETY: `count` is the extension's own callback, matched as `Some`, called
        // on the live instance on its main thread (this fn's contract).
        let input_ports = unsafe { count(plugin_ref as *const clap_plugin, true) };
        if input_ports > MAX_RUNTIME_AUDIO_PORTS {
            return None;
        }
        let get = note_ports.get?;
        (0..input_ports).find_map(|index| {
            // SAFETY: `clap_note_port_info` is a C struct of integers and a char
            // array, for all of which all-zero bytes are valid.
            let mut info: clap_note_port_info = unsafe { mem::zeroed() };
            // SAFETY: `get` is the extension's own callback, matched as `Some`;
            // `index < input_ports`, and `info` is a live, writable out-parameter.
            let described =
                unsafe { get(plugin_ref as *const clap_plugin, index, true, &mut info) };
            if !described || info.supported_dialects & CLAP_NOTE_DIALECT_CLAP == 0 {
                return None;
            }
            Some(ClapNotePort {
                index: u16::try_from(index).ok()?,
                takes_midi: info.supported_dialects
                    & (CLAP_NOTE_DIALECT_MIDI | CLAP_NOTE_DIALECT_MIDI_MPE)
                    != 0,
            })
        })
    }
}

impl ClapWrapper {
    pub(crate) fn descriptor_id(&self) -> Option<&str> {
        self.descriptor_id.as_deref()
    }

    /// Resolve an independent mono input on the currently activated layout.
    /// This is a control-side lookup. The callback receives only its address.
    pub(crate) fn resolve_detector_input(&self, port_id: u32) -> Option<ClapDetectorBinding> {
        if !self.activated
            || !self
                .audio
                .programme_input
                .as_ref()
                .is_some_and(|port| port.channels == 2)
            || !self
                .audio
                .programme_output
                .as_ref()
                .is_some_and(|port| port.channels == 2)
        {
            return None;
        }
        let binding = ProgrammeBinding::resolve(
            AudioPortDirection::Input,
            &self.audio.ports,
            &AudioPortIdentity::Clap(port_id),
        )?;
        let port = &self.audio.ports[binding.row];
        if port.role != Some(AudioPortRole::Auxiliary)
            || port.connection != AudioPortConnection::Disconnected
            || binding.channels != 1
            || self.audio.input_buffers.get(binding.row)?.channel_count != 1
        {
            return None;
        }
        let channel = self.audio.input_buffers[..binding.row]
            .iter()
            .map(|input| input.channel_count as usize)
            .sum();
        Some(ClapDetectorBinding {
            layout: self.audio.generation,
            channel,
        })
    }

    /// Resolve a declared mono or stereo output while holding the instance's control claim.
    pub(crate) fn resolve_aux_output(&self, port_id: u32) -> Option<ClapAuxOutputBinding> {
        if !self.activated || !self.audio.aux_return_allowed || self.has_pending_latency_change() {
            return None;
        }
        let identity = AudioPortIdentity::Clap(port_id);
        let (row, port) = self
            .audio
            .ports
            .iter()
            .filter(|port| port.direction == AudioPortDirection::Output)
            .enumerate()
            .find(|(_, port)| {
                port.availability.as_ref() == Ok(&identity)
                    && port.role == Some(AudioPortRole::Auxiliary)
                    && port.connection == AudioPortConnection::Disconnected
                    && matches!(port.channels, Some(1 | 2))
            })?;
        let declared = port.channels?;
        let width = self.audio.output_buffers.get(row)?.channel_count as usize;
        if width != declared {
            return None;
        }
        let channel: usize = self.audio.output_buffers[..row]
            .iter()
            .map(|output| output.channel_count as usize)
            .sum();
        Some(ClapAuxOutputBinding {
            layout: self.audio.generation,
            channels: [channel, channel + usize::from(width == 2)],
        })
    }
}

/// Write silence over the engine's bus, for a block whose output the plugin
/// did not produce.
pub(super) fn silence_outputs(outputs: &mut [&mut [f32]], num_samples: usize) {
    for out in outputs.iter_mut() {
        let len = num_samples.min(out.len());
        out[..len].fill(0.0);
    }
}

/// Copy the engine's stereo channels into the declared input scratch.
///
/// Programme is confined to its own confirmed or legacy input row. The
/// other rows hold silence unless addressed by a separate detector binding.
pub(super) fn fill_input_scratch(audio: &mut AudioBusLayout, inputs: &[&[f32]], n_samp: usize) {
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

pub(super) fn fill_detector_scratch(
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

pub(super) fn sum_aux_output(audio: &AudioBusLayout, auxiliary: ClapAuxOutput<'_>, frames: usize) {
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
pub(super) fn read_output_scratch(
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
pub(super) fn copy_inputs_to_outputs(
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
