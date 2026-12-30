//! What this host puts on a VST3 plugin's audio buses, agreed once at
//! activation and replaced together on an I/O or component restart.
//!
//! VST3 makes the host responsible for the whole bus picture. `ProcessData`
//! must carry *every* bus the component declared — a plugin reads
//! `numInputs`/`numOutputs` and indexes into the arrays it was given, so a host
//! that passes one bus to a plugin with two reads past the end of the host's own
//! array. And the arrangement on the main pair is whatever the host last stated
//! through `setBusArrangements`; a host that never calls it leaves a
//! surround-capable plugin on the default it shipped, which is not the stereo
//! pair the engine's plugin slots carry.
//!
//! The layout is therefore read, negotiated and frozen here, before the first
//! block. Everything the audio thread needs is a plain channel count it can
//! index; nothing in this module runs on the audio thread.

mod activation;
mod declaration;
mod geometry;
mod negotiation;

pub use crate::traits::AudioPortDirection as BusDirection;
pub use geometry::{
    arrangement_channels, host_arrangement, main_bus_candidates, silent_channel_flags, BusGeometry,
    BusLayout, BusLayoutError, HOST_CHANNELS,
};

pub(crate) use activation::activate_audio_buses;
#[cfg(test)]
pub(crate) use geometry::permitted_programme_row;
pub(crate) use geometry::validate_process_bus_widths;
pub(crate) use negotiation::{negotiate_bus_layout, readback_matches};
