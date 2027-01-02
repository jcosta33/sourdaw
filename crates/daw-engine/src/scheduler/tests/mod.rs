//! Core scheduler tests, grouped by the owner each subject exercises.

#[cfg(debug_assertions)]
mod alloc_guards;
mod capture_bus;
mod contracts;
mod device_resting;
mod effect_index;
mod effect_table;
mod midi_capacity;
mod retirement;
pub(in crate::scheduler) mod support;
