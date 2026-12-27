//! Native MIDI input, port identity policy and the Push transport.

mod messages;
mod ports;
mod push;
mod state;

pub use self::messages::MidiMessagePayload;
pub(crate) use self::ports::assign_port_ids;
#[cfg(all(test, unix))]
pub(crate) use self::ports::stable_port_name;
pub use self::ports::{close_midi_input, list_midi_inputs, open_midi_input, MidiDeviceInfo};
pub use self::push::{
    close_push_transport, open_push_transport, send_push_midi, write_push2_display,
};
pub use self::state::{MidiState, PushState};

#[cfg(test)]
mod tests;
