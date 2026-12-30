mod policy;
mod roots;
#[cfg(test)]
mod tests;
mod types;

pub use policy::PluginScanPolicy;
pub(crate) use roots::{
    default_plugin_scan_roots, normalize_path_lexically, path_has_symlink_component,
};
pub use types::{AuthorizedDirectory, AuthorizedScanRoot, ScanPathRefusal, ScanRootOpenError};
