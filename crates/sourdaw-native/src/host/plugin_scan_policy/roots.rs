//! Platform scan-root resolution and the lexical path checks around it.

use std::fs;
use std::path::{Component, Path, PathBuf};

use super::types::{unresolvable_scan_path, ScanPathRefusal};
use crate::commands::filesystem::canonicalize_through_missing_tail;

/// An allowed root as the checks have to compare it: resolved as a request
/// is, and normalized lexically only when no part of it is on disk.
///
/// A root that is not absolute is never resolved. On Windows a rooted path
/// with no drive resolves against the process's current drive, so its answer
/// would change with the working directory; no request it could match is
/// authorized anyway, because every request must be absolute.
pub(super) fn resolve_allowed_root(allowed_root: &Path) -> PathBuf {
    if !allowed_root.is_absolute() {
        return normalize_path_lexically(allowed_root);
    }
    canonicalize_through_missing_tail(allowed_root)
        .unwrap_or_else(|_| normalize_path_lexically(allowed_root))
}

/// `path` as a scan would open it: canonical when it exists, otherwise its
/// deepest existing ancestor canonicalized with the missing names re-appended.
///
/// A `..` in the missing part is refused rather than resolved. Past a missing
/// component the OS resolves nothing, so resolving it by text names some
/// other path, one that may reach a link this check never inspected.
pub(super) fn resolve_scan_path(path: &Path) -> Result<PathBuf, ScanPathRefusal> {
    match fs::canonicalize(path) {
        Ok(canonical) => Ok(canonical),
        Err(error) if path.exists() => Err(unresolvable_scan_path(path, &error)),
        Err(_) => canonicalize_through_missing_tail(path)
            .map_err(|_| ScanPathRefusal::Unauthorized(path.to_path_buf())),
    }
}

/// The platform's plugin folders, **most specific first**.
///
/// The order is priority, not decoration. A plugin installed in two of these
/// folders is one plugin with two copies, and the scan keeps the first one it
/// meets, so a per-user install has to precede the machine-wide one and the
/// machine-wide one has to precede the network share. Both format families
/// order the same way, which is also the order the VST3 specification lays
/// down for its own folders.
pub(crate) fn default_plugin_scan_roots() -> Vec<PathBuf> {
    let mut paths = Vec::new();

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            paths.push(home.join("Library/Audio/Plug-Ins/VST3"));
            paths.push(home.join("Library/Audio/Plug-Ins/CLAP"));
            paths.push(home.join("Library/Audio/Plug-Ins/Components"));
        }

        paths.push(PathBuf::from("/Library/Audio/Plug-Ins/VST3"));
        paths.push(PathBuf::from("/Library/Audio/Plug-Ins/CLAP"));
        paths.push(PathBuf::from("/Library/Audio/Plug-Ins/Components"));
        paths.push(PathBuf::from("/Network/Library/Audio/Plug-Ins/VST3"));
    }

    #[cfg(target_os = "windows")]
    paths.extend(windows_scan_roots(
        dirs::data_local_dir().as_deref(),
        windows_known_folders::program_files_common().as_deref(),
    ));

    #[cfg(target_os = "linux")]
    {
        if let Some(home) = dirs::home_dir() {
            paths.push(home.join(".vst3"));
            paths.push(home.join(".clap"));
        }

        // `lib` and `lib64` are the same rung: which one a distribution uses for
        // 64-bit objects is the distribution's choice, and a machine that has
        // both keeps unrelated plugins in them.
        paths.push(PathBuf::from("/usr/lib/vst3"));
        paths.push(PathBuf::from("/usr/lib64/vst3"));
        paths.push(PathBuf::from("/usr/lib/clap"));
        paths.push(PathBuf::from("/usr/local/lib/vst3"));
        paths.push(PathBuf::from("/usr/local/lib64/vst3"));
    }

    paths
}

/// The Windows plugin folders, from the two shell known folders both formats
/// name them by: `FOLDERID_LocalAppData` for the per-user ones and
/// `FOLDERID_ProgramFilesCommon` — what `%COMMONPROGRAMFILES%` expands to — for
/// the machine-wide ones.
///
/// Known folders, never a drive literal: Windows need not be installed on `C:`,
/// and an administrator can relocate Program Files. Never environment variables
/// either: the process environment is whatever launched Sourdaw, and a scan root
/// is an authority the native layer owns (see the security policy, section 1).
/// A folder the shell cannot name is left out rather than guessed.
///
/// Pure over the folders it is handed, so the rule is tested on every host and
/// only the shell query is Windows code.
#[cfg(any(target_os = "windows", test))]
pub(super) fn windows_scan_roots(
    local_app_data: Option<&Path>,
    program_files_common: Option<&Path>,
) -> Vec<PathBuf> {
    let per_user = local_app_data.map(|folder| folder.join("Programs").join("Common"));
    [per_user.as_deref(), program_files_common]
        .into_iter()
        .flatten()
        .flat_map(|common| [common.join("VST3"), common.join("CLAP")])
        .collect()
}

#[cfg(target_os = "windows")]
pub(super) mod windows_known_folders {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{
        FOLDERID_ProgramFilesCommon, SHGetKnownFolderPath, KF_FLAG_DEFAULT,
    };

    /// `FOLDERID_ProgramFilesCommon`, the folder the VST3 SDK's own Windows
    /// host module resolves its machine-wide plug-in folder from.
    pub(in crate::host::plugin_scan_policy) fn program_files_common() -> Option<PathBuf> {
        // SAFETY: the folder ID is a static GUID and `None` selects the
        // calling user's token; on success the out-pointer is a shell-allocated,
        // NUL-terminated buffer this function owns until the free below.
        let folder =
            unsafe { SHGetKnownFolderPath(&FOLDERID_ProgramFilesCommon, KF_FLAG_DEFAULT, None) }
                .ok()?;
        // SAFETY: `folder` is the live NUL-terminated buffer returned above, not
        // freed until this borrow has been copied into an owned `OsString`.
        let path = PathBuf::from(OsString::from_wide(unsafe { folder.as_wide() }));
        // SAFETY: `folder` was allocated with the COM task allocator, is released
        // exactly once here, and no borrow of it outlives the copy above.
        unsafe { CoTaskMemFree(Some(folder.as_ptr().cast_const().cast())) };
        Some(path)
    }
}

pub(crate) fn normalize_path_lexically(path: &Path) -> PathBuf {
    let mut normalized_path = PathBuf::new();

    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized_path.pop();
            }
            Component::Normal(segment) => normalized_path.push(segment),
            Component::Prefix(prefix) => normalized_path.push(prefix.as_os_str()),
            Component::RootDir => normalized_path.push(component.as_os_str()),
        }
    }

    normalized_path
}

pub(crate) fn path_has_symlink_component(path: &Path) -> Result<bool, ScanPathRefusal> {
    let mut current_path = PathBuf::new();

    for component in path.components() {
        current_path.push(component.as_os_str());
        // A Windows verbatim prefix (`\\?\C:`) alone cannot be lstat'ed, and
        // neither it nor the root can be a link, so inspection starts at the
        // first named component.
        if matches!(component, Component::Prefix(_) | Component::RootDir) {
            continue;
        }
        match fs::symlink_metadata(&current_path) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Ok(true);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => {
                return Err(ScanPathRefusal::Uninspectable {
                    path: current_path,
                    cause: error.to_string(),
                });
            }
        }
    }

    Ok(false)
}
