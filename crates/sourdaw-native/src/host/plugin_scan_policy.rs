mod policy;
mod roots;
mod types;
#[cfg(test)]
mod tests;

pub use policy::PluginScanPolicy;
pub(crate) use roots::{
    default_plugin_scan_roots, normalize_path_lexically, path_has_symlink_component,
};
pub use types::{AuthorizedDirectory, AuthorizedScanRoot, ScanPathRefusal, ScanRootOpenError};
