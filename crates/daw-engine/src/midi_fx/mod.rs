//! MIDI effects for the native engine: a fixed-capacity event buffer, a
//! per-effect MIDI FX chain and its built-in effects, the arpeggiator, and the
//! deterministic probability evaluator.
//!
//! Everything an effect runs on the audio callback is fixed-size. The event
//! buffer sheds channel messages rather than keys, and the probability roll is
//! hashed from the event's stable identity so renders replay identically.
//! The submodules split the domain by owner: `event_buffer` owns the shared
//! event queue, `chain` the FX chain and its parameter addressing, `arpeggiator`
//! the note-stepping effect, and `probability` the roll law.

mod arpeggiator;
mod chain;
mod event_buffer;
mod probability;

pub use arpeggiator::{
    ArpMode, Arpeggiator, ARPEGGIATOR_MAX_OCTAVE_RANGE, ARPEGGIATOR_MAX_RATE_BEATS,
    ARPEGGIATOR_MIN_RATE_BEATS,
};
pub use chain::{MidiFx, MidiFxChain, MidiFxParam, VelocityScaler, MIDI_FX_CHAIN_CAPACITY};
pub use event_buffer::{MidiEventBuffer, MIDI_EVENT_BUFFER_CAPACITY};
pub use probability::{
    deterministic_probability_roll, hash_probability_id, probability_percent_to_cutoff,
    ProbabilityEvaluator, PROBABILITY_CUTOFF_RANGE,
};

#[cfg(test)]
#[path = "tests/arp_overflow_tests.rs"]
mod arp_overflow_tests;
#[cfg(test)]
#[path = "tests/mod.rs"]
mod tests;
