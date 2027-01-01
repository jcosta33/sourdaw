//! Effects owned by the scheduler: table, lifecycle, MIDI state and processing glue.

pub(in crate::scheduler) mod effect;
pub(in crate::scheduler) mod lifecycle;
pub(in crate::scheduler) mod midi_delivery;
pub(in crate::scheduler) mod midi_releases;
pub(in crate::scheduler) mod processing;
pub(in crate::scheduler) mod registry;
pub(in crate::scheduler) mod table;
