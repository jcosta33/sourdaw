//! The native transport's maps, its loop region, and where its playhead is.
//!
//! ## Why this is not part of the graph batch
//!
//! `graph.rs` records the transport ownership law: the graph's `set-transport`
//! owns `is_playing` and the song position, and nothing else. Tempo, meter and
//! the loop region are a different producer's truth — the arrangement's tempo
//! map, its time-signature map and the transport store's loop — and they change
//! on their own schedule, not once per play. Smuggling them into the live
//! topology batch would tie a tempo edit to a topology replacement and give one
//! command two owners. So they arrive here, on their own command, and the
//! engine holds them until the next one replaces them.
//!
//! ## Frames are derived here, never sent
//!
//! Every position on the wire is seconds, exactly as `set-transport`'s
//! `positionSeconds` is. The renderer does not know the device sample rate the
//! engine actually opened, so a frame count it computed would be right only by
//! coincidence. The conversion uses the live engine's own rate
//! ([`seconds_to_frames`](crate::commands::graph::seconds_to_frames)), which is the one number that cannot be wrong.
//!
//! ## Reading the playhead back
//!
//! [`engine_transport_position`] is a poll, not a push. The engine publishes
//! its position into a triple buffer once per audio callback; this reads the
//! latest value without waking the renderer, so the renderer decides its own
//! rate — one read per animation frame, never one per audio block. The reading
//! is deliberately taken from the transport channel rather than from
//! `GraphProgressSnapshot`, whose `playhead_frame` is the command-admission
//! ledger's release evidence and means a happens-before, not a cursor position.
//! That channel is the whole of the *position*, batch count included: the two
//! channels are published one after another at the end of every callback, so a
//! reader taking one field from each can pair a count with a playhead the
//! engine never held at the same moment.
//!
//! The master peak, and every strip peak, on the same reply are the fields
//! drawn from elsewhere, and it is allowed to be because they claim nothing
//! about the position beside them — see [`EngineTransportPosition`]. A field
//! that did make such a claim would have to arrive on the transport channel
//! or not at all.

mod maps;
mod pcm;
mod position;
mod wire;

pub use self::maps::set_transport_maps;
pub(crate) use self::maps::{loop_region, transport_maps_commands, TransportMapsRefusal};
pub use self::pcm::engine_master_pcm_chunk;
pub use self::position::engine_transport_position;
pub use self::wire::{
    AuthoredLoopBoundsPayload, ClapAuxReturnReadinessPayload, EngineCaptureClock,
    EngineCaptureClockQuality, EngineCaptureClockQuery, EngineTransportPosition,
    FermenterTelemetryPayload, LoopRegionPayload, TempoSegmentPayload, TimeSignatureSegmentPayload,
    TransportMapsApplied, TransportMapsPayload, TunerTelemetryPayload,
};

#[cfg(test)]
mod tests;
