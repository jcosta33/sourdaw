//! Application state and the records the command layer shares across plugin, timeline and
//! offline-render lifetimes.

mod app;
mod plugin_records;
mod retirement;
mod store_access;
mod timeline_pool;

pub use self::app::{AppState, LivePluginInstances};
#[cfg(test)]
pub(crate) use self::plugin_records::HeldVendorCalls;
pub use self::plugin_records::{
    EditorTeardownSignal, EnginePluginControlError, EnginePluginInstanceData, PluginInstanceData,
    PluginRegistryEntry, PluginWindowRecords,
};
pub(crate) use self::retirement::retain_retired_engine_plugin_in;
#[cfg(test)]
use self::retirement::*;
pub(crate) use self::store_access::locked_or_poisoned;
#[cfg(test)]
use self::store_access::*;
pub use self::timeline_pool::{
    LegacyMaterialRefusal, TimelineSample, TimelineSamplePool, DEFAULT_TIMELINE_SAMPLE_POOL_BYTES,
};

#[cfg(test)]
mod tests;
