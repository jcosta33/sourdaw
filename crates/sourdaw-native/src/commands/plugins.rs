//! Plugin scanning, loading, and parameter management.

// Re-export PluginParameter from daw-plugin-host for TypeScript binding generation
pub use crate::host::hosted_reload::{HostedPluginDocument, HostedReloadRequest};
pub use daw_plugin_host::PluginParameter;

mod admission;
mod attach;
mod bypass;
mod gates;
mod host_runtime;
mod hosted_recovery;
mod load;
mod params;
mod plugin_error;
mod plugin_state;
mod plugin_types;
mod registration;
mod registry;
mod scan_budget;
mod scan_registry;
mod scan_roots;
mod scan_run;
mod tails;
mod unload;

pub use self::attach::AttachedPlugin;
pub use self::bypass::set_plugin_bypass;
pub use self::load::load_plugin;
pub use self::params::{
    format_plugin_parameter_value, get_plugin_parameters, set_plugin_parameter,
};
pub use self::plugin_state::{get_plugin_state_bytes, set_plugin_state_bytes};
pub use self::plugin_types::{
    PluginActivationDisposition, PluginActivationReply, PluginInstance, PluginUnloadReply,
};
pub use self::scan_roots::{get_default_plugin_paths, is_scan_path_authorized};
pub use self::scan_run::scan_plugins;
pub use self::tails::send_plugin_midi;
pub use self::tails::{
    read_clap_aux_outputs, read_plugin_tails, read_vst3_aux_outputs, ClapAuxOutputOption,
    PluginTailReading, Vst3AuxOutputOption,
};
pub use self::unload::unload_plugin;

pub(crate) use self::admission::activation_refusal_reason;
pub(crate) use self::attach::{
    attach_command_headroom, attach_dormant_plugins, DORMANT_ATTACH_CHUNK,
};
pub(crate) use self::gates::{
    hold_plugin_runtime_gate, lock_plugin_lifecycle, try_lock_plugin_lifecycle,
    PluginLifecycleLease,
};
pub(crate) use self::host_runtime::{
    construct_runtime_on_ui_thread, create_hosted_runtime, host_backend, PreOpenChecks,
};
pub(crate) use self::plugin_error::PluginCommandError;
pub(crate) use self::plugin_types::HostBackend;
pub(crate) use self::registry::VettedRegistryEntry;
pub(crate) use self::scan_budget::{MAX_SCAN_CANDIDATES, SCANNED_PLUGIN_KEY_CAPACITY};
pub(crate) use self::unload::{editor_thread, remove_plugin_window};

#[cfg(test)]
pub(crate) use self::{
    admission::*, gates::*, host_runtime::*, load::*, params::*, plugin_state::*, registration::*,
    registry::*, scan_budget::*, scan_registry::*, scan_roots::*, scan_run::*, tails::*, unload::*,
};

#[cfg(test)]
mod tests;
