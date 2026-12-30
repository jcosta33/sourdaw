//! The CLAP audio processing path, transport, processing gate and write retention.

mod events;
mod render;
mod state;
mod writes;

pub(super) use events::{event_order_scratch, merge_event_order};
pub(super) use state::{empty_transport_event, fill_transport_event, process_failed};
