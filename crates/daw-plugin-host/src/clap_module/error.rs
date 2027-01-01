//! CLAP module error type and the file fingerprint that detects replacements.

use crate::scanner::ScanError;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// Why a CLAP bundle could not be resolved, fingerprinted, loaded, or shared.
///
/// Built only on the control/scan path; never on an audio thread.
#[derive(Debug)]
pub enum ClapModuleError {
    /// The bundle path does not resolve to a loadable library path.
    LibraryPath(ScanError),
    /// The module file's metadata could not be read for its fingerprint.
    Unreadable {
        module: PathBuf,
        cause: std::io::Error,
    },
    /// The dynamic loader refused the library.
    CannotLoad {
        bundle: PathBuf,
        cause: libloading::Error,
    },
    /// The library exports no `clap_entry`.
    NoEntrySymbol {
        bundle: PathBuf,
        cause: libloading::Error,
    },
    /// The library's `clap_entry` symbol is null.
    NullEntry { bundle: PathBuf },
    /// The bundle path contains a NUL byte.
    InvalidPath { bundle: PathBuf },
    /// `clap_entry.init` returned false.
    InitRefused { bundle: PathBuf },
    /// A live instance still holds an older build under the same key.
    SharedBuildOutdated { key: PathBuf },
}

impl std::fmt::Display for ClapModuleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::LibraryPath(error) => write!(f, "{error}"),
            Self::Unreadable { module, cause } => {
                write!(f, "Cannot read CLAP module {}: {cause}", module.display())
            }
            Self::CannotLoad { bundle, cause } => {
                write!(
                    f,
                    "Failed to load CLAP plugin at {}: {cause}",
                    bundle.display()
                )
            }
            Self::NoEntrySymbol { bundle, cause } => {
                write!(f, "No clap_entry symbol in {}: {cause}", bundle.display())
            }
            Self::NullEntry { .. } => f.write_str("clap_entry symbol is null"),
            Self::InvalidPath { .. } => f.write_str("Invalid plugin path"),
            Self::InitRefused { .. } => f.write_str("clap_entry.init() returned false"),
            Self::SharedBuildOutdated { key } => write!(
                f,
                "An older build of {} is still loaded by another instance; remove those \
                 instances or restart Sourdaw to load the updated plugin",
                key.display()
            ),
        }
    }
}

impl std::error::Error for ClapModuleError {}

impl From<ScanError> for ClapModuleError {
    fn from(error: ScanError) -> Self {
        Self::LibraryPath(error)
    }
}

/// What a CLAP binary file was when it was loaded: enough to detect when the
/// file at a path has been replaced while an older image is still resident.
///
/// On Unix, device + inode catches atomic replace-by-rename even when size and
/// modification time match. On Windows, size and modification time decide.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ModuleFileFingerprint {
    size_bytes: u64,
    modified: SystemTime,
    identity: Option<(u64, u64)>,
}

pub(super) fn module_file_fingerprint(
    path: &Path,
) -> Result<ModuleFileFingerprint, ClapModuleError> {
    let unreadable = |cause: std::io::Error| ClapModuleError::Unreadable {
        module: path.to_path_buf(),
        cause,
    };
    let metadata = fs::metadata(path).map_err(unreadable)?;
    Ok(ModuleFileFingerprint {
        size_bytes: metadata.len(),
        modified: metadata.modified().map_err(unreadable)?,
        identity: file_identity(&metadata),
    })
}

#[cfg(unix)]
fn file_identity(metadata: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Some((metadata.dev(), metadata.ino()))
}

#[cfg(not(unix))]
fn file_identity(_metadata: &fs::Metadata) -> Option<(u64, u64)> {
    None
}
