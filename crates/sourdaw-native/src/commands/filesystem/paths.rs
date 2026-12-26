use super::grant_registry;
use super::refusals::FileRefusal;
use crate::host::runtime_scope::{RuntimeScope, SCOPE_NAMESPACE};
use grant_registry::GrantMode;
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

pub(crate) const APP_DIR_NAME: &str = "com.sourdaw.app";
pub(crate) const IPC_TEMP_DIR_NAME: &str = "sourdaw_ipc";

/// The folder Sourdaw keeps its own projects in, under the user's documents.
///
/// A built-in root rather than a grant: it is the application's own storage,
/// the way the data and cache directories are, and a musician who saves a
/// project into the app's own project folder has not picked anything for the
/// app to remember.
pub(crate) const PROJECT_DIR_NAME: &str = "Sourdaw Projects";

/// The application-data subdirectory no file command may resolve into.
///
/// The app data directory itself is a built-in root, so anything Sourdaw keeps
/// there is writable by the renderer through `write_file_bytes`. State that
/// decides what the renderer may reach cannot live under that rule — a forged
/// grant document would survive the relaunch and be read back as authority —
/// so it lives here instead, behind a refusal that outranks every root and
/// every grant.
pub(crate) const PRIVATE_DIR_NAME: &str = "private";
pub(crate) const MAX_FILE_IPC_BYTES: u64 = 1024 * 1024 * 1024;
pub(crate) const MAX_RENDERER_PATH_BYTES: usize = 4096;

pub(crate) fn resolve_existing_file_path(path: &str) -> Result<PathBuf, FileRefusal> {
    let resolved = resolve_renderer_path(path)?;
    let canonical = canonicalize_existing_path(&resolved)?;
    ensure_allowed_root(&canonical, GrantMode::Read)?;
    if !canonical.is_file() {
        return Err(FileRefusal::NotAFile);
    }
    Ok(canonical)
}

pub(crate) fn resolve_existing_directory_path(path: &str) -> Result<PathBuf, FileRefusal> {
    let resolved = resolve_renderer_path(path)?;
    let canonical = canonicalize_existing_path(&resolved)?;
    ensure_allowed_root(&canonical, GrantMode::Read)?;
    if !canonical.is_dir() {
        return Err(FileRefusal::NotADirectory);
    }
    Ok(canonical)
}

pub(crate) fn native_stage_path(target: &Path, token: &str) -> Option<PathBuf> {
    let name = target.file_name()?.to_str()?;
    Some(target.with_file_name(format!(".{name}.sourdaw-export-{token}.tmp")))
}

pub(crate) fn open_stage_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    options.open(path)
}

/// Staging names belong to native export and recording, even under a recursive user grant.
/// Ordinary writers must refuse them before creation as well as after canonicalisation;
/// otherwise a second atomic write can replace the file that a token later commits.
pub(crate) fn refuse_export_staging_path(path: &Path) -> Result<(), FileRefusal> {
    for component in path.components() {
        // Match the spellings Windows and case-insensitive volumes may deliver to this name.
        let name = component.as_os_str().to_string_lossy();
        let name = name.trim_end_matches(['.', ' ']).to_uppercase();
        let Some((target, suffix)) = name.rsplit_once(".SOURDAW-EXPORT-") else {
            continue;
        };
        let Some(token) = suffix.strip_suffix(".TMP") else {
            continue;
        };
        if target.starts_with('.') && uuid::Uuid::parse_str(token).is_ok() {
            return Err(FileRefusal::ExportStagingPath);
        }
    }
    Ok(())
}

pub(crate) fn resolve_writable_file_path(path: &str) -> Result<PathBuf, FileRefusal> {
    let resolved = resolve_renderer_path(path)?;
    refuse_export_staging_path(&resolved)?;
    if let Ok(canonical) = canonicalize_existing_path(&resolved) {
        ensure_allowed_root(&canonical, GrantMode::ReadWrite)?;
        if canonical.is_dir() {
            return Err(FileRefusal::IsADirectory);
        }
        return Ok(canonical);
    }

    // The destination does not exist yet, so the check runs against the whole
    // path with its existing part resolved — not against the nearest existing
    // ancestor alone. A grant, and the projects root, name a directory that may
    // itself be the missing part, and an ancestor-only check answers about the
    // directory *above* the root rather than about the destination.
    if resolved.parent().is_none() {
        return Err(FileRefusal::NoParentDirectory);
    }
    let destination = canonicalize_through_missing_tail(&resolved)?;
    ensure_allowed_root(&destination, GrantMode::ReadWrite)?;
    // The checked path is the one returned, never the caller's spelling of it.
    // Windows normalises a path on the way to the filesystem — a trailing
    // period or space on a segment is trimmed — so returning the untouched
    // input lets the write land somewhere the guard never saw. The resolved
    // form has already been through canonicalisation, which is where that
    // normalisation happens.
    Ok(destination)
}

pub(crate) fn require_extension(
    path: PathBuf,
    extension: &str,
    label: &str,
) -> Result<PathBuf, FileRefusal> {
    let actual = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if !actual.eq_ignore_ascii_case(extension) {
        return Err(FileRefusal::ExtensionMismatch {
            label: label.to_string(),
            extension: extension.to_string(),
        });
    }
    Ok(path)
}

pub(crate) fn resolve_renderer_path(path: &str) -> Result<PathBuf, FileRefusal> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(FileRefusal::EmptyRendererPath);
    }
    if trimmed.len() > MAX_RENDERER_PATH_BYTES {
        return Err(FileRefusal::RendererPathTooLong);
    }

    let input = Path::new(trimmed);
    if input.is_absolute() {
        return normalize_absolute_path(input);
    }

    reject_relative_parent_segments(input)?;
    Ok(ipc_temp_dir()?.join(input))
}

pub(crate) fn ensure_file_ipc_size(size: u64, command: &str) -> Result<(), FileRefusal> {
    if size > MAX_FILE_IPC_BYTES {
        return Err(FileRefusal::PayloadTooLarge {
            command: command.to_string(),
        });
    }
    Ok(())
}

pub(crate) fn ipc_temp_dir() -> Result<PathBuf, FileRefusal> {
    if let Some(path) = scoped_path("native/ipc")? {
        return Ok(path);
    }
    Ok(std::env::temp_dir().join(IPC_TEMP_DIR_NAME))
}

/// The runtime scope's path for `relative`, with its refusal as the source.
pub(crate) fn scoped_path(relative: &str) -> Result<Option<PathBuf>, FileRefusal> {
    RuntimeScope::path(relative).map_err(FileRefusal::RuntimeScope)
}

pub(crate) fn reject_relative_parent_segments(path: &Path) -> Result<(), FileRefusal> {
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return Err(FileRefusal::ParentDirectoryTraversal);
        }
    }
    Ok(())
}

pub(crate) fn normalize_absolute_path(path: &Path) -> Result<PathBuf, FileRefusal> {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::Normal(segment) => normalized.push(segment),
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(FileRefusal::EscapesFilesystemRoot);
                }
            }
        }
    }
    Ok(normalized)
}

pub(crate) fn canonicalize_existing_path(path: &Path) -> Result<PathBuf, FileRefusal> {
    path.canonicalize()
        .map_err(|_| FileRefusal::NotFoundOrNotAccessible)
}

/// Resolve `path` as far as the filesystem allows, keeping what is missing.
///
/// `canonicalize` refuses a path that does not exist, and both a save target
/// and an application directory on first launch are exactly that. This walks up
/// to the deepest ancestor that does exist, canonicalises it, and re-appends
/// the components below it. Those components do not exist, so they cannot be
/// symlinks; every link in the part that does exist has already been followed,
/// which is what makes the result comparable against another resolved path.
pub(crate) fn canonicalize_through_missing_tail(path: &Path) -> Result<PathBuf, FileRefusal> {
    if let Ok(canonical) = path.canonicalize() {
        return Ok(canonical);
    }

    let mut missing: Vec<OsString> = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        let name = current
            .file_name()
            .ok_or(FileRefusal::NoExistingParentDirectory)?
            .to_os_string();
        let parent = current
            .parent()
            .ok_or(FileRefusal::NoExistingParentDirectory)?
            .to_path_buf();
        missing.push(name);

        if let Ok(canonical_parent) = parent.canonicalize() {
            let mut resolved = canonical_parent;
            for segment in missing.iter().rev() {
                resolved.push(segment);
            }
            return Ok(resolved);
        }
        current = parent;
    }
}

/// Refuse a path that is neither inside a built-in root nor granted.
///
/// The private-state refusal runs first, and it is not an optimisation: the
/// grant document lives there, and a renderer that could write it would be
/// handing itself a recursive read-write grant on `/` for the next launch. The
/// check therefore has to outrank both the built-in roots — the private
/// directory sits inside the app data root — and the registry, so that a user
/// grant on an ancestor cannot reach it either.
///
/// After that, order matters only for cost: the built-in roots are the app's
/// own storage and admit both modes, so they answer before the registry.
/// `starts_with` is component-wise throughout, so no root or grant admits a
/// sibling directory whose name merely shares its prefix.
pub(crate) fn ensure_allowed_root(
    resolved_path: &Path,
    mode: GrantMode,
) -> Result<(), FileRefusal> {
    if is_private_state_path(resolved_path) {
        // Refused with the same message as anything else outside the roots.
        // A distinct one would tell a probing renderer that it had found the
        // directory holding the state that decides what it may reach.
        return Err(FileRefusal::OutsideAllowedRoots);
    }
    if mode == GrantMode::ReadWrite {
        refuse_export_staging_path(resolved_path)?;
    }

    for root in built_in_roots()? {
        if let Ok(resolved_root) = canonicalize_through_missing_tail(&root) {
            if resolved_path.starts_with(resolved_root) {
                return Ok(());
            }
        }
    }
    if grant_registry::admits(resolved_path, mode) {
        return Ok(());
    }
    Err(FileRefusal::OutsideAllowedRoots)
}

/// The roots Sourdaw owns, readable and writable without a user pick.
///
/// Each one is storage the application itself created: the IPC scratch space
/// exports cross through, its data and cache directories, and the folder it
/// keeps projects in. The user's documents, downloads, desktop and music
/// folders were roots here once (#3313); they are the user's, not the app's,
/// and reach them now only through a grant the user made in a dialog.
///
/// A plugin folder grant may not overlap any of these: the renderer writes
/// here without a pick, so an overlapping plugin folder would let a page plant
/// native code that the scan and the loader execute.
pub(crate) fn built_in_roots() -> Result<Vec<PathBuf>, FileRefusal> {
    let mut roots = vec![ipc_temp_dir()?];

    if let Some(data_dir) = application_data_directory()? {
        roots.push(data_dir);
    }
    if let Some(cache_dir) = scoped_path("native/cache")? {
        roots.push(cache_dir);
    } else if let Some(cache_dir) = dirs::cache_dir() {
        roots.push(cache_dir.join(APP_DIR_NAME));
    }
    if let Some(project_dir) = project_directory()? {
        roots.push(project_dir);
    }

    Ok(roots)
}

/// Whether `resolved_path` is inside the directory only native code may touch.
///
/// Matched as "the component after the application data directory, whatever
/// its spelling" rather than as a resolved prefix, because a byte comparison
/// against the resolved private path is escapable. `canonicalize_through_missing_tail`
/// re-appends a component that does not exist yet using the caller's own
/// spelling, so before the first launch creates the directory, `PRIVATE`
/// resolves to `PRIVATE` and misses a prefix test that says `private` — while a
/// case-insensitive volume, which is the default on macOS and on Windows, reads
/// the file straight back out of `private` at the next launch. Which names the
/// filesystem may deliver there is [`names_private_directory`]'s question.
///
/// A missing private directory still refuses: the path a renderer would write
/// the grant document to does not exist yet either, and a check that only
/// applied once the directory was there would leave exactly one launch during
/// which the document could be planted.
///
/// A refused runtime scope answers every path as private: with no scope to
/// say where native state lives, no path can be shown to lie outside it.
pub(crate) fn is_private_state_path(resolved_path: &Path) -> bool {
    let Ok(scope) = RuntimeScope::root() else {
        return true;
    };
    let scoped = scope.is_some();
    let in_namespace = resolved_path.components().any(|component| {
        component
            .as_os_str()
            .to_string_lossy()
            .trim_end_matches(['.', ' '])
            .to_uppercase()
            == SCOPE_NAMESPACE.to_uppercase()
    });
    if in_namespace {
        // Only the selected scope's public native roots may escape the namespace
        // refusal. Chromium state, sibling scopes and private native state never do.
        let in_public_root = scoped
            && built_in_roots().is_ok_and(|roots| {
                roots.iter().any(|root| {
                    canonicalize_through_missing_tail(root)
                        .is_ok_and(|root| resolved_path.starts_with(root))
                })
            });
        if !in_public_root {
            return true;
        }
    }
    if let Some(legacy_data) = dirs::data_dir().map(|root| root.join(APP_DIR_NAME)) {
        if scoped
            && canonicalize_through_missing_tail(&legacy_data)
                .is_ok_and(|root| path_is_below_private_root(resolved_path, &root))
        {
            return true;
        }
        if private_path_below(resolved_path, &legacy_data) {
            return true;
        }
    }
    if scoped {
        let legacy_roots = [
            Some(std::env::temp_dir().join(IPC_TEMP_DIR_NAME)),
            dirs::cache_dir().map(|root| root.join(APP_DIR_NAME)),
            dirs::document_dir().map(|root| root.join(PROJECT_DIR_NAME)),
        ];
        if legacy_roots.into_iter().flatten().any(|root| {
            canonicalize_through_missing_tail(&root)
                .is_ok_and(|root| path_is_below_private_root(resolved_path, &root))
        }) {
            return true;
        }
    }
    match application_data_directory() {
        Ok(Some(application_data)) => private_path_below(resolved_path, &application_data),
        Ok(None) => false,
        Err(_) => true,
    }
}

pub(crate) fn private_path_below(resolved_path: &Path, application_data: &Path) -> bool {
    let Ok(resolved_root) = canonicalize_through_missing_tail(application_data) else {
        return false;
    };
    if !path_is_below_private_root(resolved_path, &resolved_root) {
        return false;
    }
    resolved_path
        .components()
        .nth(resolved_root.components().count())
        .is_some_and(|component| names_private_directory(&component.as_os_str().to_string_lossy()))
}

// Canonicalization retains caller spelling in a missing tail. Refusal must still
// cover names Windows/macOS can later deliver to the same private state root.
pub(crate) fn path_is_below_private_root(path: &Path, root: &Path) -> bool {
    let mut components = path.components();
    root.components().all(|expected| {
        components.next().is_some_and(|actual| {
            actual
                .as_os_str()
                .to_string_lossy()
                .trim_end_matches(['.', ' '])
                .to_uppercase()
                == expected
                    .as_os_str()
                    .to_string_lossy()
                    .trim_end_matches(['.', ' '])
                    .to_uppercase()
        })
    })
}

/// Whether `component` is a name the filesystem may deliver to the private
/// directory.
///
/// Windows trims trailing periods and spaces from every segment on the way to
/// the filesystem, so `private.` and `private ` both open `private`. Its
/// volumes then fold case, as macOS volumes do by default — and NTFS folds by
/// Unicode upcasing, not by ASCII, so the dotless `ı` in `prıvate` upcases to
/// `I` and opens the same directory. The comparison folds the same way, and it
/// folds on every platform: over-refusing a handful of names nothing else uses
/// costs a case-sensitive volume nothing, and the alternative is a refusal
/// that behaves differently on the host that needs it most.
///
/// Folding here rather than leaning on the directory already existing is what
/// makes this testable: the eager creation at addon construction is defence in
/// depth, and no `cargo test` compiles it.
pub(crate) fn names_private_directory(component: &str) -> bool {
    component.trim_end_matches(['.', ' ']).to_uppercase() == PRIVATE_DIR_NAME.to_uppercase()
}

/// Create the private directory before anything can resolve a path into it.
///
/// Once it exists, canonicalisation corrects the spelling of the component a
/// caller supplied, so every later resolution lands on the one path the
/// refusal was written against instead of on a variant of it. Called at addon
/// construction rather than lazily from the registry: `ensure_allowed_root`
/// answers an application-data path from the built-in roots without ever
/// consulting the registry, so a lazy creation would still be pending during
/// the first renderer command a fresh profile guards.
///
/// Ensures the private state directory exists for both production and test
/// addon initializations. [`create_private_state_directory`] is where the
/// work is, and that is what tests drive directly.
#[cfg(any(feature = "napi-addon", not(test)))]
pub(crate) fn ensure_private_state_directory() {
    let directory = match private_state_directory() {
        Ok(Some(directory)) => directory,
        Ok(None) => return,
        Err(error) => {
            eprintln!("[Filesystem] No private native state directory to create: {error}");
            return;
        }
    };
    if let Err(error) = create_private_state_directory(&directory) {
        eprintln!("[Filesystem] Failed to create the private native state directory: {error}");
    }
}

pub(crate) fn create_private_state_directory(directory: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)
}

pub(crate) fn application_data_directory() -> Result<Option<PathBuf>, FileRefusal> {
    if let Some(path) = scoped_path("native/data")? {
        return Ok(Some(path));
    }
    Ok(dirs::data_dir().map(|root| root.join(APP_DIR_NAME)))
}

/// The application-data subdirectory that holds native-only state.
///
/// Everything under it is unreachable from any file command, whatever the
/// renderer names and whatever the user has granted, so state that decides
/// what the renderer may reach can be stored without the renderer being able
/// to author it.
pub(crate) fn private_state_directory() -> Result<Option<PathBuf>, FileRefusal> {
    Ok(application_data_directory()?.map(|root| root.join(PRIVATE_DIR_NAME)))
}

/// Where Sourdaw keeps its own projects.
pub(crate) fn project_directory() -> Result<Option<PathBuf>, FileRefusal> {
    if let Some(path) = scoped_path("native/projects")? {
        return Ok(Some(path));
    }
    Ok(dirs::document_dir().map(|root| root.join(PROJECT_DIR_NAME)))
}
