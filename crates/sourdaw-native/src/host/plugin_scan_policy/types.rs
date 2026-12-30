//! Scan-root types and the refusals that authorizing a path can return.

use std::fmt;
use std::path::{Path, PathBuf};

use daw_plugin_host::pinned_directory::{DirectoryIdentity, PinRefusal};

/// Whether an authorized scan root existed as a real directory when the
/// policy inspected it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthorizedDirectory {
    /// The directory existed at authorization time and carried this platform
    /// identity.
    Present(DirectoryIdentity),
    /// The path did not exist or was not a directory at authorization time.
    Absent,
}

/// A scan root the policy authorized, bound to the directory identity on disk
/// at authorization time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizedScanRoot {
    pub canonical: PathBuf,
    pub directory: AuthorizedDirectory,
}

/// Why authorizing and binding a scan root failed.
#[derive(Debug)]
pub enum ScanRootOpenError {
    Policy(ScanPathRefusal),
    Pin(PinRefusal),
}

/// Why a path was not authorized as a scan root or plugin file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScanPathRefusal {
    Empty,
    Relative(PathBuf),
    /// The path exists but did not canonicalize; `cause` is the OS error text.
    Unresolvable {
        path: PathBuf,
        cause: String,
    },
    /// A component could not be inspected for a symlink; `cause` is the OS error text.
    Uninspectable {
        path: PathBuf,
        cause: String,
    },
    /// The path is inside no allowed root and no granted folder, or reaches
    /// one through a symlink.
    Unauthorized(PathBuf),
}

impl fmt::Display for ScanPathRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("Plugin scan path cannot be empty"),
            Self::Relative(path) => {
                write!(f, "Plugin scan path must be absolute: {}", path.display())
            }
            Self::Unresolvable { path, cause } => write!(
                f,
                "Plugin scan path cannot be resolved: {}: {}",
                path.display(),
                cause
            ),
            Self::Uninspectable { path, cause } => write!(
                f,
                "Plugin scan path cannot be inspected: {}: {}",
                path.display(),
                cause
            ),
            Self::Unauthorized(path) => write!(
                f,
                "Unauthorized plugin scan path: {}. It is not inside a default plugin folder or a folder added in plugin settings.",
                path.display()
            ),
        }
    }
}

impl std::error::Error for ScanPathRefusal {}

pub(super) fn unresolvable_scan_path(path: &Path, error: &std::io::Error) -> ScanPathRefusal {
    ScanPathRefusal::Unresolvable {
        path: path.to_path_buf(),
        cause: error.to_string(),
    }
}
