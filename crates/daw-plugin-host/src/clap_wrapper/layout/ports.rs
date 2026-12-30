//! CLAP audio and note port reads, declarations and routing lookups.

use super::super::error::ClapError;
use super::super::error::PortDirection;
use super::super::instance::ClapWrapper;
use super::AudioBusLayout;
use super::MAX_RUNTIME_AUDIO_PORTS;
use crate::clap_midi_events::ClapNotePort;
use crate::traits::AudioPort;
use crate::traits::AudioPortConnection;
use crate::traits::AudioPortDirection;
use crate::traits::AudioPortIdentity;
use crate::traits::AudioPortRole;
use crate::traits::AudioPortUnavailable;
use crate::traits::ClapAuxOutputBinding;
use crate::traits::ClapDetectorBinding;
use crate::traits::ProgrammeBinding;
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

pub(in crate::clap_wrapper) fn describe_audio_ports(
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
/// NUL somewhere; a name that fills the array reads past it, so the runtime
/// host refuses it rather than performing an unbounded read.
pub(in crate::clap_wrapper) fn bounded_clap_name(value: &[std::os::raw::c_char]) -> Option<String> {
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
    pub(in crate::clap_wrapper) unsafe fn read_audio_bus_layout(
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
            super::describe_audio_ports(AudioPortDirection::Input, &inputs).collect(),
            super::describe_audio_ports(AudioPortDirection::Output, &outputs).collect(),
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
    pub(in crate::clap_wrapper) unsafe fn read_note_input_port(
        plugin_ref: &clap_plugin,
    ) -> Option<ClapNotePort> {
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
