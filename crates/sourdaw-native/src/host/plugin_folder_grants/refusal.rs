//! Refusal reasons for a plugin folder pick or a stored grant.

use std::fmt;
use std::path::PathBuf;

use crate::host::plugin_scan_policy::ScanPathRefusal;

use super::store::MAX_PLUGIN_FOLDER_GRANTS;

/// Why a folder cannot be, or no longer is, a plugin folder.
///
/// `Display` is the text a musician reads, both as the refusal of a pick and as
/// the reason a granted folder is listed unavailable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginFolderRefusal {
    Empty,
    Relative(PathBuf),
    Missing(PathBuf),
    Unreadable {
        path: PathBuf,
        cause: String,
    },
    /// The scan policy could not inspect the path for a symbolic link.
    Uninspectable {
        path: PathBuf,
        refusal: ScanPathRefusal,
    },
    NotADirectory(PathBuf),
    SymbolicLink(PathBuf),
    FilesystemRoot(PathBuf),
    HomeOrAncestor(PathBuf),
    OverlapsDefaultFolder {
        path: PathBuf,
        default: PathBuf,
    },
    OverlapsAppStorage {
        path: PathBuf,
        storage: PathBuf,
    },
    OverlapsWritableFileGrant {
        path: PathBuf,
        grant: PathBuf,
    },
    InsideGrant {
        path: PathBuf,
        grant: PathBuf,
    },
    TooMany,
    ResolvesElsewhere {
        granted: PathBuf,
        now: PathBuf,
    },
    StoreUnavailable(String),
}

impl fmt::Display for PluginFolderRefusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => write!(formatter, "No folder was chosen."),
            Self::Relative(path) => write!(
                formatter,
                "The plugin folder path must be absolute: {}.",
                path.display()
            ),
            Self::Missing(path) => write!(
                formatter,
                "The folder {} could not be found. If it is on a drive that is not connected, connect it and try again.",
                path.display()
            ),
            Self::Unreadable { path, cause } => write!(
                formatter,
                "The folder {} could not be read: {cause}.",
                path.display()
            ),
            Self::Uninspectable { path, refusal } => write!(
                formatter,
                "The folder {} could not be read: {refusal}.",
                path.display()
            ),
            Self::NotADirectory(path) => {
                write!(formatter, "{} is a file, not a folder.", path.display())
            }
            Self::SymbolicLink(path) => write!(
                formatter,
                "The folder {} is, or is inside, a symbolic link. Choose the folder the link points to instead.",
                path.display()
            ),
            Self::FilesystemRoot(path) => write!(
                formatter,
                "{} is the top of a drive. Choose the folder your plugins are in instead.",
                path.display()
            ),
            Self::HomeOrAncestor(path) => write!(
                formatter,
                "{} is your home folder or contains it. Choose the folder your plugins are in instead.",
                path.display()
            ),
            Self::OverlapsDefaultFolder { path, default } => write!(
                formatter,
                "{} is inside or contains the default plugin folder {}, which Sourdaw already scans.",
                path.display(),
                default.display()
            ),
            Self::OverlapsAppStorage { path, storage } => write!(
                formatter,
                "{} is inside or contains {}, where Sourdaw keeps its own files. A plugin folder cannot overlap them.",
                path.display(),
                storage.display()
            ),
            Self::OverlapsWritableFileGrant { path, grant } => write!(
                formatter,
                "{} is inside or contains {}, a folder Sourdaw can write project files into, so plugins there could be replaced. Choose a folder only plugin installers write to.",
                path.display(),
                grant.display()
            ),
            Self::InsideGrant { path, grant } => write!(
                formatter,
                "{} is inside {}, which is already a plugin folder.",
                path.display(),
                grant.display()
            ),
            Self::TooMany => write!(
                formatter,
                "Sourdaw can remember at most {MAX_PLUGIN_FOLDER_GRANTS} plugin folders. Remove one before adding another."
            ),
            Self::ResolvesElsewhere { granted, now } => write!(
                formatter,
                "The folder {} now leads to {}. Add it again if that is where your plugins are.",
                granted.display(),
                now.display()
            ),
            Self::StoreUnavailable(cause) => {
                write!(formatter, "The plugin folder list could not be saved: {cause}.")
            }
        }
    }
}

impl std::error::Error for PluginFolderRefusal {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Uninspectable { refusal, .. } => Some(refusal),
            _ => None,
        }
    }
}
