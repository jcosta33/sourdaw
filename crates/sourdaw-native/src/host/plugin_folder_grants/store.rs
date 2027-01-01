//! Persistence for plugin folder grants in the private native state directory.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::commands::filesystem::replace_file_atomically;

use super::refusal::PluginFolderRefusal;

pub(super) const GRANT_FILE_NAME: &str = "plugin-folder-grants.json";

/// Schema version of the persisted grant document.
///
/// Whole-document: a mismatch reads as no grants at all. Reading a partially
/// understood list as wider than the user made it is the failure that matters,
/// and only an all-or-nothing gate rules it out.
pub(super) const GRANT_SCHEMA_VERSION: u32 = 1;

/// Refuse to parse a document larger than folder picks could have written.
pub(super) const MAX_GRANT_FILE_BYTES: u64 = 1024 * 1024;

/// The most plugin folders Sourdaw remembers.
pub(crate) const MAX_PLUGIN_FOLDER_GRANTS: usize = 64;

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct PersistedGrant {
    pub(super) path: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct PersistedGrants {
    pub(super) schema_version: u32,
    pub(super) grants: Vec<PersistedGrant>,
}

/// Serializes read-modify-write of the grant file within this process. The
/// main process is the only writer; other processes only read.
pub(super) static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Where the production grant document lives.
///
/// A refused runtime scope has no store, so it grants no folder and every
/// grant or revoke is refused.
#[cfg(not(test))]
pub(crate) fn production_store_location() -> Option<PathBuf> {
    store_location_in(
        crate::commands::filesystem::private_state_directory().map_err(|e| e.to_string()),
    )
}

/// The grant document inside the private state directory `private_state` names.
pub(super) fn store_location_in<Refusal>(
    private_state: Result<Option<PathBuf>, Refusal>,
) -> Option<PathBuf> {
    let directory = private_state.ok().flatten()?;
    Some(directory.join(GRANT_FILE_NAME))
}

/// Tests never touch the developer's own grant file: a unit test that inherited
/// real grants would pass or fail on what happens to be on that machine. A test
/// that needs a store installs a temporary one for its own thread with
/// [`with_store_location_for_test`].
#[cfg(test)]
pub(crate) fn production_store_location() -> Option<PathBuf> {
    TEST_STORE_LOCATION.with(|location| location.borrow().clone())
}

#[cfg(test)]
thread_local! {
    static TEST_STORE_LOCATION: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// Point [`production_store_location`] at `location` on this thread for the
/// duration of `body`. Thread-local, so tests running alongside keep seeing no
/// store.
#[cfg(test)]
pub(crate) fn with_store_location_for_test<T>(location: &Path, body: impl FnOnce() -> T) -> T {
    struct Restore(Option<PathBuf>);
    impl Drop for Restore {
        fn drop(&mut self) {
            TEST_STORE_LOCATION.with(|location| *location.borrow_mut() = self.0.take());
        }
    }

    let previous =
        TEST_STORE_LOCATION.with(|current| current.replace(Some(location.to_path_buf())));
    let _restore = Restore(previous);
    body()
}

/// The stored paths, or none when the document is missing, oversized, corrupt,
/// from another schema version or over the cap.
pub(super) fn read_grants(location: &Path) -> Vec<PathBuf> {
    read_grant_document(location)
        .map(|document| {
            document
                .grants
                .into_iter()
                .map(|grant| PathBuf::from(grant.path))
                .collect()
        })
        .unwrap_or_default()
}

fn read_grant_document(location: &Path) -> Option<PersistedGrants> {
    use std::io::Read;

    // Bounded on the read rather than on a `metadata` call, so a file replaced
    // by a link to a character device cannot report a length of zero and then
    // return bytes until memory runs out.
    let mut bytes = Vec::new();
    fs::File::open(location)
        .ok()?
        .take(MAX_GRANT_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_GRANT_FILE_BYTES {
        eprintln!(
            "[Plugin] Ignoring an oversized plugin folder grant list at {}",
            location.display()
        );
        return None;
    }
    let document: PersistedGrants = serde_json::from_slice(&bytes).ok()?;
    if document.schema_version != GRANT_SCHEMA_VERSION
        || document.grants.len() > MAX_PLUGIN_FOLDER_GRANTS
    {
        return None;
    }
    Some(document)
}

pub(super) fn save_grants(location: &Path, grants: &[PathBuf]) -> Result<(), PluginFolderRefusal> {
    let directory = location.parent().ok_or_else(|| {
        PluginFolderRefusal::StoreUnavailable("the grant file has no parent directory".to_string())
    })?;
    fs::create_dir_all(directory)
        .map_err(|error| PluginFolderRefusal::StoreUnavailable(error.to_string()))?;
    let document = PersistedGrants {
        schema_version: GRANT_SCHEMA_VERSION,
        grants: grants
            .iter()
            .map(|grant| PersistedGrant {
                path: grant.to_string_lossy().into_owned(),
            })
            .collect(),
    };
    let bytes = serde_json::to_vec_pretty(&document)
        .map_err(|error| PluginFolderRefusal::StoreUnavailable(error.to_string()))?;
    replace_file_atomically(location, |file| {
        use std::io::Write;
        file.write_all(&bytes)
            .map_err(|error| format!("Failed to write the plugin folder grants: {error}"))
    })
    .map_err(|error| PluginFolderRefusal::StoreUnavailable(error.to_string()))
}
