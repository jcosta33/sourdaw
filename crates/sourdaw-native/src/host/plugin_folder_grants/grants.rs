//! Reading and changing the stored plugin folder grants.

use std::path::{Path, PathBuf};

use crate::host::plugin_scan_policy::default_plugin_scan_roots;

use super::refusal::PluginFolderRefusal;
use super::store::{
    production_store_location, read_grants, save_grants, MAX_PLUGIN_FOLDER_GRANTS, WRITE_LOCK,
};
use super::validate_folder;
use super::validation::{resolve_forbidden_root, revalidate, ForbiddenRoots};

/// One stored grant and whether it grants anything right now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GrantStatus {
    pub(crate) path: PathBuf,
    pub(crate) unavailable: Option<PluginFolderRefusal>,
}

/// Every folder the plugin scan loads code from: the platform's plugin folders,
/// resolved the way picks are, and every stored plugin folder grant.
///
/// A renderer write into any of them plants native code the next scan runs.
/// A stored grant counts even while it is unavailable: once its folder is back
/// it is authority again, with whatever was written there in the meantime.
pub(crate) fn plugin_code_roots() -> Vec<PathBuf> {
    super::plugin_code_roots_at(production_store_location().as_deref())
}

/// [`plugin_code_roots`] over the grant store at `store`, if any.
pub(crate) fn plugin_code_roots_at(store: Option<&Path>) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = default_plugin_scan_roots()
        .iter()
        .map(|root| resolve_forbidden_root(root))
        .collect();
    if let Some(location) = store {
        roots.extend(read_grants(location));
    }
    roots
}

/// Record a folder the user picked in a native folder dialog, answering with
/// the canonical path that was granted.
///
/// Picking a granted folder again changes nothing. A pick inside a granted
/// folder is refused, naming it; a pick containing granted folders replaces
/// them, so stored grants never overlap one another.
pub(crate) fn grant_at(
    location: &Path,
    forbidden: &ForbiddenRoots,
    requested: &Path,
) -> Result<PathBuf, PluginFolderRefusal> {
    let canonical = validate_folder(requested, forbidden)?;
    let _serialized = WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut grants = read_grants(location);

    if grants.contains(&canonical) {
        return Ok(canonical);
    }
    if let Some(grant) = grants.iter().find(|grant| canonical.starts_with(grant)) {
        return Err(PluginFolderRefusal::InsideGrant {
            path: canonical,
            grant: grant.clone(),
        });
    }
    grants.retain(|grant| !grant.starts_with(&canonical));
    if grants.len() >= MAX_PLUGIN_FOLDER_GRANTS {
        return Err(PluginFolderRefusal::TooMany);
    }
    grants.push(canonical.clone());
    save_grants(location, &grants)?;
    Ok(canonical)
}

/// Remove the stored grant for exactly `path`. Revoking a folder that is not
/// granted succeeds: revocation only ever narrows authority.
pub(crate) fn revoke_at(location: &Path, path: &Path) -> Result<(), PluginFolderRefusal> {
    let _serialized = WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut grants = read_grants(location);
    let before = grants.len();
    grants.retain(|grant| grant != path);
    if grants.len() == before {
        return Ok(());
    }
    save_grants(location, &grants)
}

/// Every stored grant, in grant order, with the reason it grants nothing now.
pub(crate) fn list_at(location: &Path, forbidden: &ForbiddenRoots) -> Vec<GrantStatus> {
    read_grants(location)
        .into_iter()
        .map(|path| GrantStatus {
            unavailable: revalidate(&path, forbidden).err(),
            path,
        })
        .collect()
}

/// The stored grants that are authority right now, in grant order.
pub(crate) fn valid_grants_at(location: &Path, forbidden: &ForbiddenRoots) -> Vec<PathBuf> {
    list_at(location, forbidden)
        .into_iter()
        .filter(|status| status.unavailable.is_none())
        .map(|status| status.path)
        .collect()
}
