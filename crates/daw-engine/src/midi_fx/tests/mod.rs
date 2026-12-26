//! MIDI FX tests grouped by subject: the event buffer, the FX chain and
//! velocity scaler, the arpeggiator, and the probability evaluator. The shared
//! note fixture lives in `support`.

mod arpeggiator;
mod chain;
mod event_buffer;
mod probability;
mod support;

pub(super) use support::note_on;
