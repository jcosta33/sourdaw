//! Real CLAP plugin wrapper — loads .clap shared libraries and hosts them.
//!
//! Flow: dlopen → clap_entry.init() → factory.create_plugin(host, id) → plugin.activate() → plugin.process()
//!
//! RT-safety: `process_audio_internal` and `process_with_midi` are called on the audio thread,
//! or on an offline instance's render thread — CLAP's `[audio-thread]` either way.
//! All scratch buffers are preallocated in `new` — no heap allocation occurs
//! on the RT path.

mod editor;
mod error;
#[cfg(feature = "engine-owned-command-fixture")]
mod fixture;
mod host_events;
mod instance;
mod layout;
mod parameters;
mod processing;
mod seam;
mod state;

#[cfg(test)]
mod tests;

pub use error::{ClapError, PortDirection};
pub use instance::ClapWrapper;
pub use layout::{MAX_BUFFER, MIN_PROCESS_FRAMES};
