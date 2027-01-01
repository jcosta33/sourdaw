//! Declared CLAP audio bus layout, port metadata and process scratch.

use crate::traits::AudioPort;
use crate::traits::ClapAuxOutputs;
use crate::traits::ClapDetectorBinding;
use clap_sys::audio_buffer::clap_audio_buffer;
use std::sync::atomic::AtomicU64;

/// Maximum audio buffer size this host supports (must match the max_frames_count passed to activate).
///
/// Restates the engine's `MAX_CALLBACK_FRAMES`: this crate cannot depend on
/// the engine, so the value lives here too, and a compile-time equality
/// assert keeps the pair equal. A figure below the engine's callback ceiling
/// would not fail loudly: both process paths — `process_audio_internal` here
/// and the VST3 wrapper — clamp `num_samples` to `MAX_BUFFER`, so a larger
/// callback would be silently truncated to this many frames per block.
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
/// `count` is a plugin-supplied `u32`, and its value needs an untrusted
/// allocation bound because each declared port costs a buffer table row.
/// The scanner admits the same port count, so a scanned plugin can be wired here.
/// Real plugins declare a handful.
pub(super) const MAX_RUNTIME_AUDIO_PORTS: u32 = 64;

/// The most audio channels, per direction, a runtime layout will allocate for.
///
/// Scratch is channels × MAX_BUFFER samples per direction, so the cap is a
/// memory bound: a plugin declaring an absurd channel count on a legal number
/// of ports is describing something no host can feed.
pub(super) const MAX_RUNTIME_AUDIO_CHANNELS: u32 = 256;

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
    /// tables below point into what these fields keep alive.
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

pub(super) static NEXT_AUDIO_LAYOUT: AtomicU64 = AtomicU64::new(1);

mod bus;
mod ports;
mod scratch;

pub(super) use ports::{bounded_clap_name, describe_audio_ports};
pub(super) use scratch::{
    copy_inputs_to_outputs, fill_detector_scratch, fill_input_scratch, read_output_scratch,
    silence_outputs, sum_aux_output,
};
