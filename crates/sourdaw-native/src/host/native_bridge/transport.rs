//! Engine-to-host transport and MIDI event conversion.

use daw_engine::plugin_slot::{MidiChannelMessage, MidiNoteEvent, TransportState};
use daw_plugin_host::{HostMidiEvent, HostMidiMessage, HostTransport};

/// Translate the engine's transport into the plugin host's own shape.
///
/// The two types are deliberately separate — the engine is free to carry state
/// no CLAP plugin has a field for — so the mapping lives here, at the seam, and
/// is a plain function so it can be checked without an audio thread.
pub(super) fn host_transport_from(transport: &TransportState) -> HostTransport {
    HostTransport {
        tempo: transport.tempo,
        time_sig_num: transport.time_sig_num,
        time_sig_denom: transport.time_sig_denom,
        is_playing: transport.is_playing,
        song_pos_beats: transport.song_pos_beats,
        song_pos_seconds: transport.song_pos_seconds,
    }
}

/// The event a hosted plugin is handed for one the engine delivered: its key
/// or channel message, its channel, and the sample it applies at.
pub(super) fn host_midi_event(event: &MidiNoteEvent) -> HostMidiEvent {
    HostMidiEvent {
        note: event.note,
        velocity: event.velocity,
        channel: event.channel,
        is_note_on: event.is_note_on,
        frame_offset: event.frame_offset,
        message: host_midi_message(event.message),
    }
}

fn host_midi_message(message: MidiChannelMessage) -> HostMidiMessage {
    match message {
        MidiChannelMessage::Note => HostMidiMessage::Note,
        MidiChannelMessage::ControlChange { controller, value } => {
            HostMidiMessage::ControlChange { controller, value }
        }
        MidiChannelMessage::PitchBend { value } => HostMidiMessage::PitchBend { value },
        MidiChannelMessage::ChannelPressure { value } => HostMidiMessage::ChannelPressure { value },
    }
}
