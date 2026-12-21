use serde::Serialize;

/// Payload emitted for each incoming MIDI message.
#[derive(Debug, Clone, Serialize)]
pub struct MidiMessagePayload {
    pub port: String,
    pub timestamp: u64,
    pub data: Vec<u8>,
}

const MIN_MIDI_MESSAGE_BYTES: usize = 2;
const MAX_MIDI_MESSAGE_BYTES: usize = 3;

pub(crate) fn build_midi_message_payload(
    port: &str,
    timestamp: u64,
    message: &[u8],
) -> Option<MidiMessagePayload> {
    if !(MIN_MIDI_MESSAGE_BYTES..=MAX_MIDI_MESSAGE_BYTES).contains(&message.len()) {
        return None;
    }

    Some(MidiMessagePayload {
        port: port.to_owned(),
        timestamp,
        data: message.to_vec(),
    })
}
