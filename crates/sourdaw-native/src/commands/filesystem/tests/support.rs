use super::super::*;
use std::path::{Path, PathBuf};

/// A directory the user owns and Sourdaw does not: the documents folder,
/// which was a blanket root before #3313 and is now reachable only through
/// a grant. Resolved the same way the guard resolves a destination, so a
/// grant written here and the path the resolver computes are comparable.
pub(super) fn user_documents_directory() -> PathBuf {
    let home = dirs::home_dir().expect("an account should have a home directory");
    canonicalize_through_missing_tail(&home.join("Documents"))
        .expect("the home directory should resolve")
}

pub(super) fn grant_of(canonical: PathBuf, mode: GrantMode, recursive: bool) -> FileGrant {
    FileGrant {
        canonical,
        mode,
        recursive,
    }
}

pub(super) fn writable(path: &Path) -> Result<PathBuf, String> {
    resolve_writable_file_path(&path.to_string_lossy()).map_err(|e| e.to_string())
}

pub(super) struct FileCommandOutcomes {
    pub(super) read: Result<Vec<u8>, String>,
    pub(super) list: Result<Vec<DirectoryEntry>, String>,
    pub(super) write: Result<(), String>,
}

pub(super) async fn run_file_commands(
    read_path: &Path,
    list_path: &Path,
    write_path: &Path,
    write_data: &[u8],
) -> FileCommandOutcomes {
    let write = write_file_bytes(write_path.to_string_lossy().into_owned(), write_data).await;
    let read = read_file_bytes(read_path.to_string_lossy().into_owned()).await;
    let list = list_directory(list_path.to_string_lossy().into_owned()).await;

    FileCommandOutcomes { read, list, write }
}

pub(super) struct TempAuthorityDir {
    pub(super) root: PathBuf,
}

impl TempAuthorityDir {
    pub(super) fn create_owned_scratch() -> Self {
        Self::create_below(&ipc_temp_dir().unwrap(), "owned")
    }

    pub(super) fn create_external_sibling() -> Self {
        Self::create_below(&std::env::temp_dir(), "external")
    }

    pub(super) fn create_below(parent: &Path, label: &str) -> Self {
        let root = parent.join(format!(
            "sourdaw-temp-authority-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).expect("test authority directory should be created");
        Self { root }
    }

    pub(super) fn path(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }
}

impl Drop for TempAuthorityDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

pub(super) fn private_state_path(name: &str) -> PathBuf {
    spelled_private_state_path(PRIVATE_DIR_NAME, name)
}

/// The grant document's own filename, taken from the location the registry
/// writes rather than repeated here, so the two cannot drift apart.
pub(super) fn grant_document_name() -> String {
    grant_registry::grant_file_location()
        .unwrap()
        .and_then(|location| {
            location
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .expect("an account should have an application data directory")
}

/// A path under the private directory written the way a caller spelled it.
///
/// Resolved exactly as a renderer's path would be, so a spelling the
/// filesystem has nothing to correct against survives into the comparison.
pub(super) fn spelled_private_state_path(private_spelling: &str, name: &str) -> PathBuf {
    let application_data = dirs::data_dir()
        .expect("an account should have an application data directory")
        .join(APP_DIR_NAME);
    canonicalize_through_missing_tail(&application_data.join(private_spelling).join(name))
        .expect("the application data directory should resolve")
}

pub(super) struct TempExportDir {
    pub(super) root: PathBuf,
}

impl TempExportDir {
    pub(super) fn create(test_name: &str) -> Self {
        let root = ipc_temp_dir().unwrap().join(format!(
            "sourdaw-atomic-export-{test_name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).expect("test export directory should be created");
        Self { root }
    }

    pub(super) fn path(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }
}

impl Drop for TempExportDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

pub(super) fn temp_file_residue(directory: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(directory)
        .expect("test export directory should be listable")
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "tmp"))
        .collect()
}
