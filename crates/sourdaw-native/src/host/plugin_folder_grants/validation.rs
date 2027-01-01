//! Validation of a chosen plugin folder against the places it may not overlap.

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use crate::commands::filesystem::{
    built_in_roots, canonicalize_through_missing_tail, grant_registry, FileRefusal,
};
use crate::host::plugin_scan_policy::{
    default_plugin_scan_roots, normalize_path_lexically, path_has_symlink_component,
};

use super::refusal::PluginFolderRefusal;

/// The places a plugin folder may not overlap, as data.
///
/// Data rather than lookups so tests supply temporary stand-ins: the real home
/// directory, plugin folders and application storage are the developer's own,
/// and no test may depend on or write into them.
#[derive(Debug, Clone, Default)]
pub(crate) struct ForbiddenRoots {
    /// The user's home directory. A pick that is it or contains it would hand
    /// the scan every file the user owns.
    pub(crate) home: Option<PathBuf>,
    /// The platform default plugin folders. A grant inside one is redundant and
    /// one containing one would duplicate its rank; keeping them disjoint keeps
    /// the default folders' priority order the only one that applies to them.
    pub(crate) default_roots: Vec<PathBuf>,
    /// The storage the renderer may write without any user pick. A plugin
    /// folder overlapping it would let a page plant native code that the scan
    /// and the loader then execute.
    pub(crate) app_storage_roots: Vec<PathBuf>,
    /// The paths the user granted the renderer read-write access to through
    /// a file or folder pick. A plugin folder overlapping one would let a page
    /// replace a plugin with its own code, whichever pick came first.
    pub(crate) renderer_writable_grants: Vec<PathBuf>,
}

/// Why the forbidden set could not be resolved. Each variant carries the
/// refusal of the resolver that failed, which owns its wording.
#[derive(Debug)]
pub(crate) enum ForbiddenRootsError {
    /// The app's own storage roots could not be located.
    AppStorage(FileRefusal),
    /// The renderer's read-write file grants could not be read.
    RendererGrants(FileRefusal),
}

impl fmt::Display for ForbiddenRootsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AppStorage(refusal) | Self::RendererGrants(refusal) => refusal.fmt(formatter),
        }
    }
}

impl std::error::Error for ForbiddenRootsError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::AppStorage(refusal) | Self::RendererGrants(refusal) => Some(refusal),
        }
    }
}

impl ForbiddenRoots {
    /// The real forbidden set, resolved the way picks are: canonical where the
    /// folder exists, through its deepest existing ancestor where it does not.
    ///
    /// A refused runtime scope is an error, never an empty storage set: without
    /// the scope no folder can be shown to lie outside the app's own storage.
    pub(crate) fn production() -> Result<Self, ForbiddenRootsError> {
        Ok(Self {
            home: dirs::home_dir().map(|home| fs::canonicalize(&home).unwrap_or(home)),
            default_roots: default_plugin_scan_roots()
                .iter()
                .map(|root| resolve_forbidden_root(root))
                .collect(),
            app_storage_roots: built_in_roots()
                .map_err(ForbiddenRootsError::AppStorage)?
                .iter()
                .map(|root| resolve_forbidden_root(root))
                .collect(),
            renderer_writable_grants: grant_registry::persisted_read_write_paths()
                .map_err(ForbiddenRootsError::RendererGrants)?,
        })
    }
}

pub(super) fn resolve_forbidden_root(root: &Path) -> PathBuf {
    canonicalize_through_missing_tail(root).unwrap_or_else(|_| normalize_path_lexically(root))
}

/// Validate a folder the user picked, answering with its canonical path.
///
/// The checks every grant re-runs on every use;
/// [`grant_at`](super::grants::grant_at) adds the ones against the grants
/// already stored.
pub(crate) fn validate_folder(
    requested: &Path,
    forbidden: &ForbiddenRoots,
) -> Result<PathBuf, PluginFolderRefusal> {
    if requested.as_os_str().is_empty() {
        return Err(PluginFolderRefusal::Empty);
    }
    if !requested.is_absolute() {
        return Err(PluginFolderRefusal::Relative(requested.to_path_buf()));
    }
    // Every component, not only the last: a link anywhere along the path lets
    // whoever controls it point the grant somewhere else later. On Windows
    // `is_symlink` also reports junctions, so they are refused here too.
    match path_has_symlink_component(requested) {
        Ok(true) => return Err(PluginFolderRefusal::SymbolicLink(requested.to_path_buf())),
        Ok(false) => {}
        Err(refusal) => {
            return Err(PluginFolderRefusal::Uninspectable {
                path: requested.to_path_buf(),
                refusal,
            })
        }
    }
    let canonical = fs::canonicalize(requested).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            PluginFolderRefusal::Missing(requested.to_path_buf())
        } else {
            PluginFolderRefusal::Unreadable {
                path: requested.to_path_buf(),
                cause: error.to_string(),
            }
        }
    })?;
    if !canonical.is_dir() {
        return Err(PluginFolderRefusal::NotADirectory(canonical));
    }
    if canonical.parent().is_none() {
        return Err(PluginFolderRefusal::FilesystemRoot(canonical));
    }
    if forbidden
        .home
        .as_ref()
        .is_some_and(|home| home.starts_with(&canonical))
    {
        return Err(PluginFolderRefusal::HomeOrAncestor(canonical));
    }
    if let Some(default) = first_overlap(&canonical, &forbidden.default_roots) {
        return Err(PluginFolderRefusal::OverlapsDefaultFolder {
            path: canonical,
            default,
        });
    }
    if let Some(storage) = first_overlap(&canonical, &forbidden.app_storage_roots) {
        return Err(PluginFolderRefusal::OverlapsAppStorage {
            path: canonical,
            storage,
        });
    }
    if let Some(grant) = first_overlap(&canonical, &forbidden.renderer_writable_grants) {
        return Err(PluginFolderRefusal::OverlapsWritableFileGrant {
            path: canonical,
            grant,
        });
    }
    Ok(canonical)
}

/// The first root that `path` is inside of or contains. `starts_with` is
/// component-wise, so a sibling sharing a name prefix is not an overlap.
fn first_overlap(path: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    roots
        .iter()
        .find(|root| path.starts_with(root) || root.starts_with(path))
        .cloned()
}

/// Whether a stored grant grants anything right now: it must pass the pick
/// validator again and still resolve to exactly the path that was granted.
pub(super) fn revalidate(
    granted: &Path,
    forbidden: &ForbiddenRoots,
) -> Result<(), PluginFolderRefusal> {
    let now = validate_folder(granted, forbidden)?;
    if now != granted {
        return Err(PluginFolderRefusal::ResolvesElsewhere {
            granted: granted.to_path_buf(),
            now,
        });
    }
    Ok(())
}
