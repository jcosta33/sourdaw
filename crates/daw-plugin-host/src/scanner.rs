//! Native plugin scanning: the bounded directory walk, the neutral scan data
//! model, per-format refusal text and CLAP descriptor extraction.
//!
//! The implementation is split by responsibility — scan bounds, errors, data
//! types, format detection, validation, the bounded walk and CLAP metadata
//! extraction. Only this module's re-exports are public API, so callers keep
//! importing `daw_plugin_host::scanner::{...}`.

mod clap_metadata;
mod error;
mod format;
mod limits;
mod types;
mod validation;
mod walk;

pub use clap_metadata::{
    clap_bundle_executable_path, clap_library_path, extract_clap_instance_metadata,
    extract_clap_metadata,
};
pub use error::{ParameterTextDefect, ParameterTextField, ScanError};
pub use format::{
    category_from_clap_features, stable_id, unsupported_format_refusal, FormatScanSupport,
    PluginFormat, AUDIO_UNIT_REFUSAL, VST2_REFUSAL,
};
pub use limits::MAX_SCANNED_BUNDLE_PLUGINS;
pub use types::{
    ClapDescriptorMetadata, QuarantinedPlugin, ScanResult, ScannedAudioChannelCounts,
    ScannedDescriptor, ScannedInstance, ScannedInstanceCapabilities, ScannedParameterDescriptor,
    ScannedPlugin, AUDIO_PORTS_EXTENSION_ABSENT_REASON, CAPABILITY_METADATA_UNAVAILABLE_REASON,
    EDITOR_SUPPORT_UNQUERIED_REASON, PARAMETER_METADATA_UNAVAILABLE_REASON,
};
pub use validation::{
    bundle_sibling_id, scanned_bundle_plugins, scanned_plugin, validate_scanned_bundle,
    validate_scanned_instance,
};
pub use walk::{open_refusal_row, scan_directory_bounded, BoundedScanErrors, ScanCandidate};

pub(crate) use clap_metadata::owned_feature_list;

#[cfg(test)]
mod tests;
