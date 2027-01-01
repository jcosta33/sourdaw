use std::path::{Path, PathBuf};

use super::store::{save_grants, GRANT_FILE_NAME};

/// Store `grants` at `location` as the grant command would, without the
/// folder checks, so a test can hold a grant whose folder is missing.
pub(crate) fn store_grants(location: &Path, grants: &[PathBuf]) {
    save_grants(location, grants).expect("grant store should be written");
}

/// A temporary directory, canonicalized so no test path carries the
/// platform's own temp-directory symlink (`/var` on macOS).
pub(crate) struct TempTree {
    pub(crate) root: PathBuf,
}

impl TempTree {
    pub(crate) fn create(test_name: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "sourdaw-plugin-folder-{test_name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).expect("temp tree should be created");
        let root = std::fs::canonicalize(&root).expect("temp tree should resolve");
        Self { root }
    }

    pub(crate) fn dir(&self, relative: &str) -> PathBuf {
        let path = self.root.join(relative);
        std::fs::create_dir_all(&path).expect("temp folder should be created");
        path
    }

    pub(crate) fn store(&self) -> PathBuf {
        self.root.join("private").join(GRANT_FILE_NAME)
    }

    pub(crate) fn path(&self, relative: &str) -> PathBuf {
        self.root.join(relative)
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

pub(crate) fn write(path: &Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("parent should be created");
    }
    std::fs::write(path, bytes).expect("file should be written");
}
