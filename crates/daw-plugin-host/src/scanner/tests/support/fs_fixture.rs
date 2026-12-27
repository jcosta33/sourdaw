use crate::pinned_directory::PinnedDirectory;
use crate::scanner::walk::scan_directory_bounded;
use crate::scanner::BoundedScanErrors;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub(crate) fn unique_temp_scan_root(test_name: &str) -> PathBuf {
    let unique_suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock should be after unix epoch")
        .as_nanos();
    std::env::temp_dir().join(format!(
        "sourdaw-{test_name}-{}-{unique_suffix}",
        std::process::id()
    ))
}

/// A link to a directory, in each platform's ordinary form: a symlink on
/// unix, a junction on Windows (made without the symlink privilege).
pub(crate) fn link_directory(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("directory symlink created");
    #[cfg(windows)]
    {
        // `mklink` takes the drive spelling, not the verbatim one.
        let plain = |path: &Path| {
            PathBuf::from(
                path.to_string_lossy()
                    .trim_start_matches(r"\\?\")
                    .to_string(),
            )
        };
        let status = std::process::Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(plain(link))
            .arg(plain(target))
            .status()
            .expect("cmd runs");
        assert!(status.success(), "junction {} created", link.display());
    }
}

/// A canonical temp tree holding `root/Vendor/Kept.clap` and, beside the
/// root, `outside/Planted.clap`. Canonical because the walk refuses a
/// root reached through any link, and macOS's temp folder sits under one.
pub(crate) fn kept_and_planted_tree(test_name: &str) -> PathBuf {
    let temp_root = unique_temp_scan_root(test_name);
    fs::create_dir_all(temp_root.join("root").join("Vendor")).expect("root created");
    fs::create_dir_all(temp_root.join("outside")).expect("outside created");
    let temp_root = fs::canonicalize(&temp_root).expect("temp tree resolves");
    fs::write(
        temp_root.join("root").join("Vendor").join("Kept.clap"),
        b"kept",
    )
    .expect("kept fixture written");
    fs::write(temp_root.join("outside").join("Planted.clap"), b"planted")
        .expect("planted fixture written");
    temp_root
}

/// A test root as the walk must be handed it. macOS's temp folder sits
/// under a link, and Windows compares the opened folder's own spelling.
pub(crate) fn canonical(root: &Path) -> PathBuf {
    fs::canonicalize(root).expect("test root resolves")
}

pub(crate) fn walk(root: &PinnedDirectory) -> (Vec<String>, Vec<String>) {
    let mut candidates = Vec::new();
    let mut errors = BoundedScanErrors::new(usize::MAX);
    let mut notices = Vec::new();
    let deadline = Instant::now() + std::time::Duration::from_secs(5);
    let _ = scan_directory_bounded(
        root,
        &mut candidates,
        &mut errors,
        &mut notices,
        (usize::MAX, deadline),
    );
    let names = candidates
        .iter()
        .filter_map(|candidate| candidate.path.file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .collect();
    (names, errors.into_parts().0)
}
