//! Owner/behavior-grouped tests for the native graph command pipeline.

mod clips;
mod device;
mod hosted_touch;
mod ledger;
mod live;
mod mapping;
mod midi;
mod offline;
mod probe;
mod registry;
mod samples;
mod support;
mod wire;

pub(super) use live::preparation::pause_after_native_model_preparation;
