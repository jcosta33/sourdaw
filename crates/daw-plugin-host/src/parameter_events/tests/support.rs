//! The shared drain helper for the parameter-event unit tests.

use crate::parameter_events::{PluginParameterEvent, PluginParameterEventQueue};

pub(super) fn drained(queue: &PluginParameterEventQueue) -> Vec<PluginParameterEvent> {
    let mut out = Vec::new();
    queue.drain(&mut out);
    out
}
