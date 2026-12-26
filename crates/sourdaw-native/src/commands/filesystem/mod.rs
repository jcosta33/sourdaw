//! The native file commands, and the grants that bound them.
//!
//! Every path the renderer names is resolved here and checked against a root
//! before any I/O happens. Two kinds of root exist and they are not
//! interchangeable: the built-in ones the application owns outright
//! ([`built_in_roots`]), and the individual paths a user picked in a native
//! dialog, held in [`grant_registry`]. Nothing else is reachable, whatever the
//! renderer sends.

pub mod grant_registry;
mod refusals;

use crate::host::runtime_scope::{RuntimeScope, SCOPE_NAMESPACE};
use grant_registry::{FileGrant, GrantMode};
use hound::{WavSpec, WavWriter};
#[cfg(any(feature = "napi-addon", test))]
use refusals::ExportFileError;
pub use refusals::FileRefusal;
pub(crate) use refusals::{AtomicWriteError, WavWriteError};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

pub(crate) const APP_DIR_NAME: &str = "com.sourdaw.app";
const IPC_TEMP_DIR_NAME: &str = "sourdaw_ipc";

/// The folder Sourdaw keeps its own projects in, under the user's documents.
///
/// A built-in root rather than a grant: it is the application's own storage,
/// the way the data and cache directories are, and a musician who saves a
/// project into the app's own project folder has not picked anything for the
/// app to remember.
const PROJECT_DIR_NAME: &str = "Sourdaw Projects";

/// The application-data subdirectory no file command may resolve into.
///
/// The app data directory itself is a built-in root, so anything Sourdaw keeps
/// there is writable by the renderer through `write_file_bytes`. State that
/// decides what the renderer may reach cannot live under that rule — a forged
/// grant document would survive the relaunch and be read back as authority —
/// so it lives here instead, behind a refusal that outranks every root and
/// every grant.
const PRIVATE_DIR_NAME: &str = "private";
const MAX_FILE_IPC_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_RENDERER_PATH_BYTES: usize = 4096;

#[derive(Debug, Serialize, Deserialize)]
pub struct AudioFileInfo {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
    pub duration_ms: Option<u64>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DirectoryEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub size_bytes: u64,
}

pub async fn read_audio_file(path: String) -> Result<Vec<u8>, String> {
    read_existing_file(&path).map_err(|e| e.to_string())
}

fn read_existing_file(path: &str) -> Result<Vec<u8>, FileRefusal> {
    let file_path = resolve_existing_file_path(path)?;
    std::fs::read(&file_path).map_err(FileRefusal::FileUnreadable)
}

pub async fn write_audio_file(path: String, data: Vec<u8>) -> Result<(), String> {
    write_writable_file(&path, &data).map_err(|e| e.to_string())
}

fn write_writable_file(path: &str, data: &[u8]) -> Result<(), FileRefusal> {
    let file_path = resolve_writable_file_path(path)?;
    ensure_parent_directory(&file_path)?;
    write_bytes_atomically(&file_path, data)
}

/// Write raw bytes to a file.
///
/// The payload arrives as bytes rather than as a JSON number array, so a
/// multi-megabyte export crosses at exactly its byte length. The destination
/// path is a separate argument for the same reason: the byte channel carries the
/// payload and nothing else.
///
/// Path resolution and directory creation match `write_audio_file` exactly, so
/// the same bytes land at the same location.
pub async fn write_file_bytes(path: String, data: &[u8]) -> Result<(), String> {
    ensure_file_ipc_size(data.len() as u64, "write_file_bytes")
        .and_then(|()| write_writable_file(&path, data))
        .map_err(|e| e.to_string())
}

pub(crate) fn ensure_parent_directory(file_path: &Path) -> Result<(), FileRefusal> {
    if let Some(parent) = file_path.parent() {
        std::fs::create_dir_all(parent).map_err(FileRefusal::DirectoryUncreatable)?;
    }
    Ok(())
}

fn write_bytes_atomically(file_path: &Path, data: &[u8]) -> Result<(), FileRefusal> {
    replace_file_atomically(file_path, |file| file.write_all(data)).map_err(|error| match error {
        AtomicWriteError::File(refusal) => refusal,
        AtomicWriteError::Write(cause) => FileRefusal::FileUnwritable(cause),
    })
}

/// Replace the file at `path` with whatever `write` produces, atomically.
///
/// Writing straight to `path` truncates it before the replacement bytes are
/// durable, so an I/O failure or process death mid-write leaves a previously
/// complete project, mixdown, or stem empty or partial. Every exported-file
/// write this crate routes — the byte and audio commands above, the
/// post-processed WAV render, and the pitch-edit commit — goes through this
/// helper so the guarantee holds the same way on each. The `.sdaw`
/// collaboration bundle save lives in another crate (`daw-collab`) and is
/// tracked as its own issue, not here:
///
/// * `write` fills a newly created sibling of `path` — same directory, hence
///   the same filesystem and the same allowed root. `create_new` plus a UUID
///   name guarantees the temp file is this writer's alone; a shared name would
///   let a concurrent writer truncate this one's half-written file and publish
///   the interleaving of both.
/// * The temp file is fsynced and closed, and only then renamed onto `path`:
///   the bytes moved over the destination are already durable, and a rename
///   within one filesystem never exposes a partially written file. std's
///   rename replaces an existing destination on every platform this addon
///   ships to (POSIX `rename(2)`; Windows `MOVEFILE_REPLACE_EXISTING`
///   semantics), so no remove-then-rename window is ever opened. Closing
///   before the rename matters on Windows, where renaming from a handle the
///   writer still holds can fail with a sharing violation.
/// * On Unix the parent directory is synced after the rename, best effort, so
///   the rename itself — not just the file's data — survives a crash.
/// * Any failure removes the temp file and leaves `path` exactly as it was.
pub(crate) fn replace_file_atomically<WriteError>(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> Result<(), WriteError>,
) -> Result<(), AtomicWriteError<WriteError>> {
    refuse_export_staging_path(path)?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(FileRefusal::NoFileName)?;
    let temp_path = path.with_file_name(format!("{file_name}.{}.tmp", uuid::Uuid::new_v4()));

    // The temp file is closed (by the end of this closure) before the rename
    // below runs; the scoping exists to guarantee that order on Windows.
    let write_result = (|| {
        let mut temp_file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(FileRefusal::TemporaryFileUncreatable)?;
        write(&mut temp_file).map_err(AtomicWriteError::Write)?;
        temp_file
            .sync_all()
            .map_err(|e| AtomicWriteError::File(FileRefusal::TemporaryFileUnsynced(e)))
    })();

    match write_result {
        Ok(()) => {
            std::fs::rename(&temp_path, path).map_err(|e| {
                let _ = std::fs::remove_file(&temp_path);
                FileRefusal::FinishedFileUnmovable(e)
            })?;
            sync_parent_directory_best_effort(path);
            Ok(())
        }
        Err(error) => {
            let _ = std::fs::remove_file(&temp_path);
            Err(error)
        }
    }
}

/// Sync the directory holding `path` after a successful replace, Unix only.
///
/// The file's bytes are already durable when this runs; syncing the directory
/// makes the rename — the replacement of the old inode's name — durable too.
/// Windows cannot open a directory through std for syncing and NTFS journals
/// the rename, so there is nothing to do there. Best effort, because at this
/// point the replacement is already complete and visible: a failure here only
/// weakens crash-durability back to the level of every unsynced rename, never
/// the file's contents.
#[cfg(unix)]
fn sync_parent_directory_best_effort(path: &Path) {
    if let Some(parent) = path.parent() {
        if let Ok(directory) = std::fs::File::open(parent) {
            let _ = directory.sync_all();
        }
    }
}

#[cfg(not(unix))]
fn sync_parent_directory_best_effort(_path: &Path) {}

/// Write a WAV so that `path` is replaced only by a complete, finalized file.
///
/// `WavWriter::create` truncates its target immediately, so writing straight
/// to `path` would destroy any pre-existing render there and — on a mid-write
/// or finalize failure such as disk full — leave a truncated, headerless WAV
/// that a later existence check mistakes for the render. This wrapper supplies
/// only the WAV-specific part of the replace: the hound writer over the temp
/// file `replace_file_atomically` hands it. `finalize` flushes the buffered
/// writer, so every sample and the corrected header are inside the fsync the
/// helper performs.
pub(crate) fn write_wav_atomically<SampleError>(
    path: &Path,
    spec: WavSpec,
    write_samples: impl FnOnce(
        &mut WavWriter<std::io::BufWriter<&mut std::fs::File>>,
    ) -> Result<(), SampleError>,
) -> Result<(), AtomicWriteError<WavWriteError<SampleError>>> {
    replace_file_atomically(path, |file| {
        let mut writer =
            WavWriter::new(std::io::BufWriter::new(file), spec).map_err(WavWriteError::Header)?;
        write_samples(&mut writer).map_err(WavWriteError::Samples)?;
        writer.finalize().map_err(WavWriteError::Finalize)
    })
}

/// Read a file's bytes, returned verbatim rather than as a JSON number array.
///
/// Path resolution matches `read_audio_file` exactly; only the transport of the
/// result differs, and the shell decides that.
pub async fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
    read_bounded_file(&path).map_err(|e| e.to_string())
}

fn read_bounded_file(path: &str) -> Result<Vec<u8>, FileRefusal> {
    let file_path = resolve_existing_file_path(path)?;
    let file_size = std::fs::metadata(&file_path)
        .map_err(FileRefusal::FileMetadataUnreadable)?
        .len();
    ensure_file_ipc_size(file_size, "read_file_bytes")?;
    std::fs::read(&file_path).map_err(FileRefusal::FileUnreadable)
}

pub async fn list_directory(path: String) -> Result<Vec<DirectoryEntry>, String> {
    read_directory_entries(&path).map_err(|e| e.to_string())
}

fn read_directory_entries(path: &str) -> Result<Vec<DirectoryEntry>, FileRefusal> {
    let dir_path = resolve_existing_directory_path(path)?;

    let mut entries = Vec::new();
    let read_dir = std::fs::read_dir(&dir_path).map_err(FileRefusal::DirectoryUnreadable)?;

    for entry in read_dir {
        let entry = entry.map_err(FileRefusal::EntryUnreadable)?;
        let metadata = entry.metadata().map_err(FileRefusal::MetadataUnreadable)?;

        entries.push(DirectoryEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            path: entry.path().to_string_lossy().to_string(),
            is_directory: metadata.is_dir(),
            size_bytes: metadata.len(),
        });
    }

    entries.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then(a.name.cmp(&b.name))
    });

    Ok(entries)
}

/// Grant the renderer access to one path the user picked.
///
/// The one production route into [`grant_registry`], and it is reachable only
/// from the desktop shell's main process: the command is withheld from the
/// renderer's command surface, so a page cannot widen its own reach by asking.
/// The shell calls it with the path a native dialog is about to return —
/// recursively writable for a directory pick, the single file for a save, that
/// file read-only for an open.
pub async fn grant_path(path: String, mode: String, recursive: bool) -> Result<(), String> {
    grant_picked_path(&path, &mode, recursive).map_err(|e| e.to_string())
}

fn grant_picked_path(path: &str, mode: &str, recursive: bool) -> Result<(), FileRefusal> {
    let mode = parse_grant_mode(mode)?;
    let requested = normalize_absolute_path(Path::new(path.trim()))?;
    let canonical = grant_registry::resolve_grant_target(&requested)?;
    grant_registry::refuse_write_grant_in_plugin_folder(
        &canonical,
        mode,
        &crate::host::plugin_folder_grants::plugin_code_roots(),
    )?;
    grant_registry::grant(FileGrant {
        canonical,
        mode,
        recursive,
    });
    Ok(())
}

fn parse_grant_mode(mode: &str) -> Result<GrantMode, FileRefusal> {
    match mode {
        "read" => Ok(GrantMode::Read),
        "readwrite" => Ok(GrantMode::ReadWrite),
        other => Err(FileRefusal::UnknownGrantMode {
            mode: other.to_string(),
        }),
    }
}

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

fn native_stage_path(target: &Path, token: &str) -> Option<PathBuf> {
    let name = target.file_name()?.to_str()?;
    Some(target.with_file_name(format!(".{name}.sourdaw-export-{token}.tmp")))
}

fn open_stage_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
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
fn refuse_export_staging_path(path: &Path) -> Result<(), FileRefusal> {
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

fn resolve_renderer_path(path: &str) -> Result<PathBuf, FileRefusal> {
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
fn scoped_path(relative: &str) -> Result<Option<PathBuf>, FileRefusal> {
    RuntimeScope::path(relative).map_err(FileRefusal::RuntimeScope)
}

fn reject_relative_parent_segments(path: &Path) -> Result<(), FileRefusal> {
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return Err(FileRefusal::ParentDirectoryTraversal);
        }
    }
    Ok(())
}

fn normalize_absolute_path(path: &Path) -> Result<PathBuf, FileRefusal> {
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

fn canonicalize_existing_path(path: &Path) -> Result<PathBuf, FileRefusal> {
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
fn ensure_allowed_root(resolved_path: &Path, mode: GrantMode) -> Result<(), FileRefusal> {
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
fn is_private_state_path(resolved_path: &Path) -> bool {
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

fn private_path_below(resolved_path: &Path, application_data: &Path) -> bool {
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
fn path_is_below_private_root(path: &Path, root: &Path) -> bool {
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
fn names_private_directory(component: &str) -> bool {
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

fn create_private_state_directory(directory: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)
}

fn application_data_directory() -> Result<Option<PathBuf>, FileRefusal> {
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
fn project_directory() -> Result<Option<PathBuf>, FileRefusal> {
    if let Some(path) = scoped_path("native/projects")? {
        return Ok(Some(path));
    }
    Ok(dirs::document_dir().map(|root| root.join(PROJECT_DIR_NAME)))
}

#[cfg(any(feature = "napi-addon", test))]
const MAX_EXPORT_CHUNK_BYTES: usize = 1024 * 1024;
#[cfg(any(feature = "napi-addon", test))]
const MAX_EXPORT_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;
#[cfg(any(feature = "napi-addon", test))]
const EXPORT_MANIFEST_VERSION: u32 = 2;

#[cfg(any(feature = "napi-addon", test))]
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportTempRecord {
    token: String,
    target: PathBuf,
    temp: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity: Option<ExportFileIdentity>,
}

#[derive(Debug)]
enum LiveFileIdentityError {
    FileUninspectable(std::io::Error),
    NotARegularFile,
    #[cfg(windows)]
    ReparsePoint,
    #[cfg(windows)]
    IdentityBufferSize(std::num::TryFromIntError),
    #[cfg(windows)]
    Unidentifiable(std::io::Error),
    #[cfg(not(any(unix, windows)))]
    IdentityUnavailable,
}

impl std::fmt::Display for LiveFileIdentityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::FileUninspectable(error) => write!(f, "Cannot inspect file: {error}"),
            Self::NotARegularFile => f.write_str("File is not regular"),
            #[cfg(windows)]
            Self::ReparsePoint => f.write_str("File is a reparse point"),
            #[cfg(windows)]
            Self::IdentityBufferSize(error) => std::fmt::Display::fmt(error, f),
            #[cfg(windows)]
            Self::Unidentifiable(error) => write!(f, "Cannot identify file: {error}"),
            #[cfg(not(any(unix, windows)))]
            Self::IdentityUnavailable => f.write_str("File identity unavailable"),
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "platform", deny_unknown_fields)]
enum ExportFileObjectId {
    Unix { device: u64, inode: u64 },
    Windows { volume: u64, file_id: [u8; 16] },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportFileCreationTime {
    seconds: u64,
    nanos: u32,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportFileIdentity {
    object: ExportFileObjectId,
    created: Option<ExportFileCreationTime>,
}

fn same_live_object(actual: &ExportFileIdentity, expected: &ExportFileIdentity) -> bool {
    actual.object == expected.object
}

fn live_file_identity(file: &std::fs::File) -> Result<ExportFileIdentity, LiveFileIdentityError> {
    let metadata = file
        .metadata()
        .map_err(LiveFileIdentityError::FileUninspectable)?;
    if !metadata.is_file() {
        return Err(LiveFileIdentityError::NotARegularFile);
    }
    // Creation metadata is optional for a live, retained object. After restart it is
    // required alongside the object ID, which the filesystem may otherwise reuse.
    let created = metadata
        .created()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| ExportFileCreationTime {
            seconds: time.as_secs(),
            nanos: time.subsec_nanos(),
        });
    Ok(ExportFileIdentity {
        object: live_file_object_id(file, &metadata)?,
        created,
    })
}

#[cfg(unix)]
fn live_file_object_id(
    _file: &std::fs::File,
    metadata: &std::fs::Metadata,
) -> Result<ExportFileObjectId, LiveFileIdentityError> {
    use std::os::unix::fs::MetadataExt;
    Ok(ExportFileObjectId::Unix {
        device: metadata.dev(),
        inode: metadata.ino(),
    })
}

#[cfg(windows)]
fn live_file_object_id(
    file: &std::fs::File,
    metadata: &std::fs::Metadata,
) -> Result<ExportFileObjectId, LiveFileIdentityError> {
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct FileIdInfo {
        volume: u64,
        file_id: [u8; 16],
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            file: std::os::windows::io::RawHandle,
            information_class: i32,
            information: *mut std::ffi::c_void,
            size: u32,
        ) -> i32;
    }
    if metadata.file_attributes() & 0x400 != 0 {
        return Err(LiveFileIdentityError::ReparsePoint);
    }
    let mut identity = FileIdInfo {
        volume: 0,
        file_id: [0; 16],
    };
    let size = u32::try_from(std::mem::size_of::<FileIdInfo>())
        .map_err(LiveFileIdentityError::IdentityBufferSize)?;
    // SAFETY: FILE_ID_INFO is a volume serial followed by FILE_ID_128. Class
    // 0x12 fills this exact repr(C) buffer, whose size is passed alongside it;
    // the borrowed File keeps its handle valid for the call.
    let result = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            0x12,
            std::ptr::from_mut(&mut identity).cast(),
            size,
        )
    };
    if result == 0 {
        return Err(LiveFileIdentityError::Unidentifiable(
            std::io::Error::last_os_error(),
        ));
    }
    Ok(ExportFileObjectId::Windows {
        volume: identity.volume,
        file_id: identity.file_id,
    })
}

#[cfg(not(any(unix, windows)))]
fn live_file_object_id(
    _file: &std::fs::File,
    _metadata: &std::fs::Metadata,
) -> Result<ExportFileObjectId, LiveFileIdentityError> {
    Err(LiveFileIdentityError::IdentityUnavailable)
}

#[cfg(any(feature = "napi-addon", test))]
fn export_file_identity(file: &std::fs::File) -> Result<ExportFileIdentity, ExportFileError> {
    live_file_identity(file).map_err(|error| match error {
        LiveFileIdentityError::FileUninspectable(error) => {
            ExportFileError::FileUninspectable(error)
        }
        LiveFileIdentityError::NotARegularFile => ExportFileError::NotARegularFile,
        #[cfg(windows)]
        LiveFileIdentityError::ReparsePoint => ExportFileError::ReparsePoint,
        #[cfg(windows)]
        LiveFileIdentityError::IdentityBufferSize(error) => {
            ExportFileError::IdentityBufferSize(error)
        }
        #[cfg(windows)]
        LiveFileIdentityError::Unidentifiable(error) => ExportFileError::Unidentifiable(error),
        #[cfg(not(any(unix, windows)))]
        LiveFileIdentityError::IdentityUnavailable => ExportFileError::IdentityUnavailable,
    })
}

#[cfg(any(feature = "napi-addon", test))]
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportManifest {
    version: u32,
    records: Vec<ExportTempRecord>,
    authentication: String,
}

#[cfg(any(feature = "napi-addon", test))]
struct ExportFileTransaction {
    record: ExportTempRecord,
    generation: u64,
    file: Option<std::fs::File>,
    sealed: bool,
}

#[cfg(any(feature = "napi-addon", test))]
struct ExportFileLock {
    file: std::fs::File,
}

#[cfg(any(feature = "napi-addon", test))]
impl ExportFileLock {
    fn acquire(file: std::fs::File) -> Result<Self, ExportFileError> {
        file.try_lock()
            .map_err(|_| ExportFileError::OwnedByAnotherHost)?;
        Ok(Self { file })
    }
}

#[cfg(any(feature = "napi-addon", test))]
impl Drop for ExportFileLock {
    fn drop(&mut self) {
        // Passive duplicates must not extend ownership beyond this acquired owner's lifetime.
        let _ = self.file.unlock();
    }
}

#[cfg(any(feature = "napi-addon", test))]
/// One host holds an OS lock for its entire lifetime. Recovery never races another live host.
/// The authenticated manifest is private native state, never renderer-authored delete authority.
pub(crate) struct ExportFileRegistry {
    _lock: ExportFileLock,
    initializing: bool,
    manifest_path: PathBuf,
    key: [u8; 32],
    transactions: std::collections::BTreeMap<String, ExportFileTransaction>,
}

#[cfg(any(feature = "napi-addon", test))]
fn export_manifest_mac(
    key: &[u8; 32],
    version: u32,
    records: &[ExportTempRecord],
) -> Result<String, ExportFileError> {
    use sha2::{Digest, Sha256};
    let bytes =
        serde_json::to_vec(&(version, records)).map_err(ExportFileError::RecordsUnserializable)?;
    let mut inner_pad = [0x36_u8; 64];
    let mut outer_pad = [0x5c_u8; 64];
    for (index, byte) in key.iter().enumerate() {
        inner_pad[index] ^= byte;
        outer_pad[index] ^= byte;
    }
    let mut inner = Sha256::new();
    inner.update(inner_pad);
    inner.update(bytes);
    let mut outer = Sha256::new();
    outer.update(outer_pad);
    outer.update(inner.finalize());
    Ok(outer
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

#[cfg(any(feature = "napi-addon", test))]
fn refuse_export_symlink(path: &Path) -> Result<(), ExportFileError> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(ExportFileError::StateIsSymlink),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(ExportFileError::StateUninspectable(error)),
    }
}

#[cfg(any(feature = "napi-addon", test))]
fn validate_export_temp(record: &ExportTempRecord) -> Result<(), ExportFileError> {
    if uuid::Uuid::parse_str(&record.token)
        .map_err(|_| ExportFileError::InvalidRecoveryToken)?
        .to_string()
        != record.token
    {
        return Err(ExportFileError::InvalidRecoveryToken);
    }
    let parent = record
        .target
        .parent()
        .ok_or(ExportFileError::TargetHasNoParent)?;
    let expected = native_stage_path(&record.target, &record.token)
        .ok_or(ExportFileError::InvalidTargetName)?;
    if !record.target.is_absolute()
        || record.temp != expected
        || parent
            .canonicalize()
            .map_err(ExportFileError::TargetParentUnresolvable)?
            != parent
    {
        return Err(ExportFileError::InvalidRecoveryRecord);
    }
    refuse_export_symlink(&record.temp)?;
    if let Ok(metadata) = std::fs::symlink_metadata(&record.temp) {
        if !metadata.is_file() {
            return Err(ExportFileError::RecordNotARegularFile);
        }
    }
    Ok(())
}

#[cfg(any(feature = "napi-addon", test))]
/// Hold the inspected object through its pathname operation. Observed substitution
/// refuses; pathname rename/unlink can still race another same-user process.
fn verified_export_temp(
    record: &ExportTempRecord,
    retained: Option<&std::fs::File>,
) -> Result<Option<std::fs::File>, ExportFileError> {
    validate_export_temp(record)?;
    let file = match open_stage_no_follow(&record.temp) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(ExportFileError::TemporaryFileUninspectable(error)),
    };
    let expected = record
        .identity
        .as_ref()
        .ok_or(ExportFileError::NoRecordedIdentity)?;
    let actual = export_file_identity(&file)?;
    if !same_live_object(&actual, expected) {
        return Err(ExportFileError::TemporaryIdentityChanged);
    }
    if let Some(retained) = retained {
        if !same_live_object(&export_file_identity(retained)?, expected) {
            return Err(ExportFileError::RetainedIdentityChanged);
        }
    } else if expected.created.is_none() || actual.created != expected.created {
        return Err(ExportFileError::IdentityUnprovenAfterRestart);
    }
    Ok(Some(file))
}

/// Validate a new native recording destination without creating its parent.
pub(crate) fn new_recording_destination(path: &str) -> Result<PathBuf, String> {
    let target = require_extension(
        resolve_writable_file_path(path).map_err(|error| error.to_string())?,
        "wav",
        "Recording",
    )
    .map_err(|error| error.to_string())?;
    let parent = target.parent().ok_or("Recording has no parent directory")?;
    if !parent.is_dir() {
        return Err("Recording parent directory does not exist".into());
    }
    match std::fs::symlink_metadata(&target) {
        Ok(_) => Err("Recording destination already exists".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(target),
        Err(error) => Err(format!("Cannot inspect recording destination: {error}")),
    }
}

fn verify_recording_stage(
    path: &Path,
    retained: &std::fs::File,
    expected: &ExportFileIdentity,
) -> Result<std::fs::File, String> {
    let inspected = open_stage_no_follow(path)
        .map_err(|error| format!("Cannot inspect recording stage: {error}"))?;
    let actual = live_file_identity(&inspected).map_err(|error| error.to_string())?;
    let held = live_file_identity(retained).map_err(|error| error.to_string())?;
    if !same_live_object(&actual, expected) || !same_live_object(&held, expected) {
        return Err("Recording stage identity changed".into());
    }
    Ok(inspected)
}

/// Stage a complete file beside its destination and publish without replacement.
/// As with export, a same-user pathname operation can race the identity check.
pub(crate) fn publish_new_recording(
    path: &str,
    target: &Path,
    write: impl FnOnce(std::fs::File) -> Result<(), String>,
) -> Result<(), String> {
    if new_recording_destination(path)? != target {
        return Err("Recording destination changed".into());
    }
    let token = uuid::Uuid::new_v4().to_string();
    let temp = native_stage_path(target, &token).ok_or("Invalid recording destination name")?;
    #[cfg(test)]
    eprintln!("DIAG stage create begin");
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|error| format!("Cannot create recording stage: {error}"))?;
    let identity = live_file_identity(&file).map_err(|error| {
        format!(
            "Cannot establish recording stage identity: {error}; stage retained at {}",
            temp.display()
        )
    })?;

    let result = (|| {
        let output = file.try_clone().map_err(|error| error.to_string())?;
        #[cfg(test)]
        eprintln!("DIAG stage write begin");
        write(output)?;
        #[cfg(test)]
        eprintln!("DIAG stage sync begin");
        file.sync_all()
            .map_err(|error| format!("Cannot sync recording stage: {error}"))?;
        if new_recording_destination(path)? != target {
            return Err("Recording destination changed".into());
        }
        let inspected = verify_recording_stage(&temp, &file, &identity)?;
        #[cfg(test)]
        eprintln!("DIAG stage hard link begin");
        std::fs::hard_link(&temp, target)
            .map_err(|error| format!("Cannot publish recording without replacement: {error}"))?;
        drop(inspected);
        sync_parent_directory_best_effort(target);
        Ok(())
    })();
    #[cfg(test)]
    eprintln!("DIAG stage cleanup begin");
    let cleanup = (|| {
        let inspected = verify_recording_stage(&temp, &file, &identity)?;
        std::fs::remove_file(&temp)
            .map_err(|error| format!("Cannot remove recording stage: {error}"))?;
        drop(inspected);
        sync_parent_directory_best_effort(target);
        Ok::<(), String>(())
    })();
    #[cfg(test)]
    eprintln!("DIAG stage cleanup complete");
    match (result, cleanup) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), Ok(())) => Err(error),
        (Ok(()), Err(cleanup)) => Err(format!(
            "Recording published, but stage cleanup failed: {cleanup}"
        )),
        (Err(error), Err(cleanup)) => Err(format!("{error}; cleanup failed: {cleanup}")),
    }
}

#[cfg(any(feature = "napi-addon", test))]
impl ExportFileRegistry {
    pub(crate) fn open(directory: &Path) -> Result<Self, ExportFileError> {
        use std::io::Read;
        refuse_export_symlink(directory)?;
        create_private_state_directory(directory).map_err(ExportFileError::StateUncreatable)?;
        let directory = directory
            .canonicalize()
            .map_err(ExportFileError::StateDirectoryUnresolvable)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
                .map_err(ExportFileError::StatePermissionsUnset)?;
        }
        let lock_path = directory.join("export-files.lock");
        refuse_export_symlink(&lock_path)?;
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .map_err(ExportFileError::LockUnopenable)?;
        let lock = ExportFileLock::acquire(lock)?;
        let key_path = directory.join("export-files.key");
        refuse_export_symlink(&key_path)?;
        let mut key = [0_u8; 32];
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&key_path)
        {
            Ok(mut file) => {
                key[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
                key[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
                file.write_all(&key)
                    .and_then(|_| file.sync_all())
                    .map_err(ExportFileError::KeyUnwritable)?;
                sync_parent_directory_best_effort(&key_path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let mut file =
                    std::fs::File::open(&key_path).map_err(ExportFileError::KeyUnreadable)?;
                if file
                    .metadata()
                    .map_err(ExportFileError::KeyUnreadable)?
                    .len()
                    != 32
                {
                    return Err(ExportFileError::InvalidKey);
                }
                file.read_exact(&mut key)
                    .map_err(ExportFileError::KeyUnreadable)?;
            }
            Err(error) => return Err(ExportFileError::KeyUncreatable(error)),
        }
        let manifest_path = directory.join("export-files.json");
        refuse_export_symlink(&manifest_path)?;
        let mut registry = Self {
            _lock: lock,
            initializing: true,
            manifest_path,
            key,
            transactions: std::collections::BTreeMap::new(),
        };
        if registry.manifest_path.exists() {
            let file = std::fs::File::open(&registry.manifest_path)
                .map_err(ExportFileError::ManifestUnreadable)?;
            if file
                .metadata()
                .map_err(ExportFileError::ManifestUnreadable)?
                .len()
                > MAX_EXPORT_MANIFEST_BYTES
            {
                return Err(ExportFileError::ManifestTooLarge);
            }
            let manifest: ExportManifest =
                serde_json::from_reader(file).map_err(ExportFileError::InvalidManifest)?;
            let expected = export_manifest_mac(&registry.key, manifest.version, &manifest.records)?;
            if ![1, EXPORT_MANIFEST_VERSION].contains(&manifest.version)
                || manifest.authentication.len() != expected.len()
                || manifest
                    .authentication
                    .bytes()
                    .zip(expected.bytes())
                    .fold(0_u8, |difference, (a, b)| difference | (a ^ b))
                    != 0
            {
                return Err(ExportFileError::UnauthenticatedManifest);
            }
            if manifest.version == 1 && !manifest.records.is_empty() {
                return Err(ExportFileError::LegacyManifest);
            }
            // Prove the entire document before deleting anything, retaining each proven object.
            let verified: Vec<_> = manifest
                .records
                .iter()
                .map(|record| verified_export_temp(record, None))
                .collect::<Result<_, _>>()?;
            for (record, retained) in manifest.records.iter().zip(&verified) {
                let _current = verified_export_temp(record, retained.as_ref())?;
                match std::fs::remove_file(&record.temp) {
                    Ok(()) => sync_parent_directory_best_effort(&record.temp),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(ExportFileError::RecoveryUnremovable(error)),
                }
            }
        }
        registry.persist()?;
        registry.initializing = false;
        Ok(registry)
    }

    fn persist(&self) -> Result<(), ExportFileError> {
        let records: Vec<_> = self
            .transactions
            .values()
            .map(|transaction| transaction.record.clone())
            .collect();
        let manifest = ExportManifest {
            version: EXPORT_MANIFEST_VERSION,
            authentication: export_manifest_mac(&self.key, EXPORT_MANIFEST_VERSION, &records)?,
            records,
        };
        let bytes =
            serde_json::to_vec(&manifest).map_err(ExportFileError::ManifestUnserializable)?;
        if bytes.len() as u64 > MAX_EXPORT_MANIFEST_BYTES {
            return Err(ExportFileError::ManifestTooLarge);
        }
        Ok(write_bytes_atomically(&self.manifest_path, &bytes)?)
    }

    pub(crate) fn begin(
        &mut self,
        path: String,
        generation: u64,
    ) -> Result<String, ExportFileError> {
        let target = resolve_writable_file_path(&path)?;
        ensure_parent_directory(&target)?;
        // Resolve again after directory creation; every stored parent is canonical and already exists.
        let target = resolve_writable_file_path(&path)?;
        if self
            .transactions
            .values()
            .any(|entry| entry.record.target == target)
        {
            return Err(ExportFileError::AlreadyStaged);
        }
        let token = uuid::Uuid::new_v4().to_string();
        let temp = native_stage_path(&target, &token).ok_or(ExportFileError::InvalidTargetName)?;
        let record = ExportTempRecord {
            token: token.clone(),
            target,
            temp,
            identity: None,
        };
        validate_export_temp(&record)?;
        let key = token.to_string();
        self.transactions.insert(
            key.clone(),
            ExportFileTransaction {
                record: record.clone(),
                generation,
                file: None,
                sealed: false,
            },
        );
        // Crash before create_new is recoverable too; the durable plan precedes the first temp byte.
        if let Err(error) = self.persist() {
            self.transactions.remove(&key);
            return Err(error);
        }
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&record.temp)
        {
            Ok(file) => {
                let identity = export_file_identity(&file)?;
                let transaction = self
                    .transactions
                    .get_mut(&key)
                    .ok_or(ExportFileError::UnknownTransaction)?;
                transaction.record.identity = Some(identity);
                transaction.file = Some(file);
                self.persist()?;
                Ok(key)
            }
            Err(error) => {
                self.transactions.remove(&key);
                self.persist()?;
                Err(ExportFileError::TemporaryFileUncreatable(error))
            }
        }
    }

    fn transaction(
        &mut self,
        token: &str,
        generation: u64,
    ) -> Result<&mut ExportFileTransaction, ExportFileError> {
        let transaction = self
            .transactions
            .get_mut(token)
            .ok_or(ExportFileError::UnknownTransaction)?;
        if transaction.generation != generation {
            return Err(ExportFileError::StaleTransaction);
        }
        Ok(transaction)
    }

    pub(crate) fn append(
        &mut self,
        token: &str,
        data: &[u8],
        generation: u64,
    ) -> Result<(), ExportFileError> {
        if data.len() > MAX_EXPORT_CHUNK_BYTES {
            return Err(ExportFileError::ChunkTooLarge);
        }
        let transaction = self.transaction(token, generation)?;
        if transaction.sealed {
            return Err(ExportFileError::AlreadySealed);
        }
        transaction
            .file
            .as_mut()
            .ok_or(ExportFileError::NoWritableFile)?
            .write_all(data)
            .map_err(ExportFileError::AppendFailed)
    }

    pub(crate) fn seal(&mut self, token: &str, generation: u64) -> Result<(), ExportFileError> {
        let transaction = self.transaction(token, generation)?;
        if transaction.sealed {
            return Err(ExportFileError::AlreadySealed);
        }
        let file = transaction
            .file
            .as_ref()
            .ok_or(ExportFileError::NoWritableFile)?;
        let _verified = verified_export_temp(&transaction.record, Some(file))?
            .ok_or(ExportFileError::TemporaryFileMissing)?;
        file.sync_all().map_err(ExportFileError::SealFailed)?;
        // Keep the created object alive through commit/abort, including after unlink on Unix.
        // Rust's default Windows sharing permits delete/rename while this handle remains open.
        transaction.sealed = true;
        Ok(())
    }

    pub(crate) fn commit(
        &mut self,
        tokens: &[String],
        generation: u64,
    ) -> Result<(), ExportFileError> {
        let unique: std::collections::BTreeSet<_> = tokens.iter().collect();
        if tokens.is_empty() || unique.len() != tokens.len() {
            return Err(ExportFileError::InvalidCommitBatch);
        }
        for token in tokens {
            let transaction = self.transaction(token, generation)?;
            if !transaction.sealed {
                return Err(ExportFileError::NotSealed);
            }
            let _verified = verified_export_temp(&transaction.record, transaction.file.as_ref())?
                .ok_or(ExportFileError::TemporaryFileMissing)?;
            let target = &transaction.record.target;
            if resolve_writable_file_path(target.to_str().ok_or(ExportFileError::InvalidPath)?)?
                != *target
            {
                return Err(ExportFileError::TargetIdentityChanged);
            }
        }
        // Each rename is atomic. Several destinations cannot be one filesystem transaction.
        for token in tokens {
            let record = self.transaction(token, generation)?.record.clone();
            // Recheck authority immediately before this particular irreversible rename.
            if resolve_writable_file_path(
                record.target.to_str().ok_or(ExportFileError::InvalidPath)?,
            )? != record.target
            {
                return Err(ExportFileError::TargetIdentityChanged);
            }
            let transaction = self.transaction(token, generation)?;
            let _verified = verified_export_temp(&record, transaction.file.as_ref())?
                .ok_or(ExportFileError::TemporaryFileMissing)?;
            std::fs::rename(&record.temp, &record.target).map_err(ExportFileError::CommitFailed)?;
            sync_parent_directory_best_effort(&record.target);
            self.transactions.remove(token);
            self.persist()?;
        }
        Ok(())
    }

    pub(crate) fn abort(&mut self, tokens: &[String]) -> Result<(), ExportFileError> {
        let mut errors = Vec::new();
        for token in tokens {
            let Some(transaction) = self.transactions.get(token) else {
                continue;
            };
            let _verified =
                match verified_export_temp(&transaction.record, transaction.file.as_ref()) {
                    Ok(file) => file,
                    Err(error) => {
                        errors.push(error);
                        continue;
                    }
                };
            match std::fs::remove_file(&transaction.record.temp) {
                Ok(()) => {
                    sync_parent_directory_best_effort(&transaction.record.temp);
                    self.transactions.remove(token);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    self.transactions.remove(token);
                }
                Err(error) => errors.push(ExportFileError::AbortUnremovable(error)),
            }
        }
        self.persist()?;
        if errors.is_empty() {
            Ok(())
        } else {
            Err(ExportFileError::Aborted(errors))
        }
    }

    pub(crate) fn abort_all(&mut self) -> Result<(), ExportFileError> {
        let tokens: Vec<_> = self.transactions.keys().cloned().collect();
        self.abort(&tokens)
    }
}

#[cfg(any(feature = "napi-addon", test))]
impl Drop for ExportFileRegistry {
    fn drop(&mut self) {
        if !self.initializing {
            let _ = self.abort_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_mode_denies_reserved_scope_namespace() {
        let fixture = RuntimeScope::test_root();
        grant_registry::with_grants_for_test(
            vec![grant_of(
                fixture
                    .root
                    .parent()
                    .unwrap()
                    .parent()
                    .unwrap()
                    .to_path_buf(),
                GrantMode::ReadWrite,
                true,
            )],
            || {
                assert!(writable(&fixture.root.join("native/data/document")).is_err());
                assert!(writable(&fixture.root.join("chromium/userData/Cookies")).is_err());
            },
        );
    }

    #[test]
    fn a_refused_scope_marks_every_path_private() {
        RuntimeScope::test_in_refused_process(
            concat!(module_path!(), "::a_refused_scope_marks_every_path_private"),
            || {
                // The legacy IPC root is a public built-in root when no scope was asked for.
                let legacy_ipc = std::env::temp_dir()
                    .join(IPC_TEMP_DIR_NAME)
                    .join("audio.wav");
                assert!(is_private_state_path(&legacy_ipc));
            },
        );
    }

    #[test]
    fn a_refused_scope_resolves_no_renderer_path() {
        RuntimeScope::test_in_refused_process(
            concat!(
                module_path!(),
                "::a_refused_scope_resolves_no_renderer_path"
            ),
            || assert!(resolve_renderer_path("audio.wav").is_err()),
        );
    }

    #[test]
    fn a_refused_scope_names_no_private_state_directory() {
        RuntimeScope::test_in_refused_process(
            concat!(
                module_path!(),
                "::a_refused_scope_names_no_private_state_directory"
            ),
            || assert!(private_state_directory().is_err()),
        );
    }

    #[test]
    fn a_refused_scope_names_no_project_directory() {
        RuntimeScope::test_in_refused_process(
            concat!(
                module_path!(),
                "::a_refused_scope_names_no_project_directory"
            ),
            || assert!(project_directory().is_err()),
        );
    }

    #[test]
    fn scoped_native_private_paths_outrank_recursive_grants() {
        RuntimeScope::test_in_process(
            concat!(
                module_path!(),
                "::scoped_native_private_paths_outrank_recursive_grants"
            ),
            |root| {
                grant_registry::with_grants_for_test(
                    vec![grant_of(root.to_path_buf(), GrantMode::ReadWrite, true)],
                    || {
                        for relative in [
                            "native/data/private/grants.json",
                            "native/data/PRIVATE./forged",
                            "chromium/userData/Cookies",
                            "chromium/sessionData/Cache",
                            "logs/main.log",
                        ] {
                            assert!(writable(&root.join(relative)).is_err(), "{relative}");
                        }
                        for relative in [
                            "native/data/document",
                            "native/cache/entry",
                            "native/ipc/audio.wav",
                            "native/projects/project.sourdaw",
                        ] {
                            assert!(writable(&root.join(relative)).is_ok(), "{relative}");
                        }
                    },
                );
            },
        );
    }

    #[test]
    fn foreign_scope_paths_outrank_recursive_grants() {
        RuntimeScope::test_in_process(
            concat!(
                module_path!(),
                "::foreign_scope_paths_outrank_recursive_grants"
            ),
            |root| {
                let parent = root.parent().unwrap();
                let home = parent.parent().unwrap();
                grant_registry::with_grants_for_test(
                    vec![grant_of(home.to_path_buf(), GrantMode::ReadWrite, true)],
                    || {
                        assert!(writable(
                            &parent
                                .join(uuid::Uuid::new_v4().to_string())
                                .join("native/data/document")
                        )
                        .is_err());
                        assert!(writable(&parent.join("chromium/private")).is_err());
                        assert!(writable(
                            &home
                                .join(".SOURDAW-NATıVE-RUNTIME-SCOPES-V1. ")
                                .join(uuid::Uuid::new_v4().to_string())
                                .join("native/data/forged")
                        )
                        .is_err());
                    },
                );
            },
        );
    }

    #[test]
    fn legacy_private_paths_stay_denied_in_scoped_mode() {
        RuntimeScope::test_in_process(
            concat!(
                module_path!(),
                "::legacy_private_paths_stay_denied_in_scoped_mode"
            ),
            |_| {
                let roots = [
                    dirs::data_dir().map(|root| root.join(APP_DIR_NAME)),
                    dirs::cache_dir().map(|root| root.join(APP_DIR_NAME)),
                    Some(std::env::temp_dir().join(IPC_TEMP_DIR_NAME)),
                    dirs::document_dir().map(|root| root.join(PROJECT_DIR_NAME)),
                ];
                for root in roots.into_iter().flatten() {
                    let root = canonicalize_through_missing_tail(&root).unwrap();
                    grant_registry::with_grants_for_test(
                        vec![grant_of(
                            root.parent().unwrap().to_path_buf(),
                            GrantMode::ReadWrite,
                            true,
                        )],
                        || {
                            assert!(writable(&root.join("private/grants.json")).is_err());
                            assert!(writable(&root.join("legacy-document")).is_err());
                            let alias = root.with_file_name(format!(
                                "{}. ",
                                root.file_name().unwrap().to_string_lossy().to_uppercase()
                            ));
                            assert!(writable(&alias.join("prıvate/forged")).is_err());
                        },
                    );
                }
            },
        );
    }

    #[test]
    fn scoped_relative_paths_use_scoped_ipc_root() {
        RuntimeScope::test_in_process(
            concat!(
                module_path!(),
                "::scoped_relative_paths_use_scoped_ipc_root"
            ),
            |root| {
                assert_eq!(
                    resolve_renderer_path("audio.wav").unwrap(),
                    root.join("native/ipc/audio.wav")
                );
                assert_eq!(
                    writable(Path::new("audio.wav")).unwrap(),
                    root.join("native/ipc/audio.wav")
                );
                assert!(resolve_renderer_path("../escape.wav").is_err());
            },
        );
    }

    #[test]
    fn native_application_data_paths_share_one_directory_identity() {
        assert_eq!(APP_DIR_NAME, "com.sourdaw.app");

        let roots = built_in_roots().unwrap();
        if let Some(data_dir) = dirs::data_dir() {
            assert!(roots.contains(&data_dir.join(APP_DIR_NAME)));
        }
        if let Some(cache_dir) = dirs::cache_dir() {
            assert!(roots.contains(&cache_dir.join(APP_DIR_NAME)));
        }

        for source in [
            include_str!("../verified_cached_model.rs"),
            include_str!("../../host/plugin_registry_store.rs"),
        ] {
            assert!(
                source.contains(".join(APP_DIR_NAME)"),
                "every native application-data path must join the shared identity"
            );
            assert!(
                !source.contains(".join(\"com.sourdaw.app\")"),
                "native application-data consumers must not own the directory identity"
            );
        }
    }

    #[test]
    fn should_resolve_relative_renderer_paths_inside_ipc_temp_root() {
        let resolved = resolve_renderer_path("__sourdaw_stems_input_1.wav").unwrap();

        assert!(resolved.starts_with(ipc_temp_dir().unwrap()));
        assert!(resolved.ends_with("__sourdaw_stems_input_1.wav"));
    }

    #[test]
    fn should_reject_parent_segments_in_relative_renderer_paths() {
        let result = resolve_renderer_path("../outside.wav");

        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().to_string(),
            "Renderer path must not contain parent-directory traversal"
        );
    }

    #[test]
    fn webview_boundary_rejects_renderer_paths_over_ipc_limit() {
        let path = format!("/{}", "x".repeat(4096));

        let result = resolve_renderer_path(&path);

        assert_eq!(
            result.unwrap_err().to_string(),
            "Native file path exceeds 4096-byte IPC limit"
        );
    }

    #[test]
    fn webview_boundary_rejects_file_payloads_over_ipc_limit() {
        let result = ensure_file_ipc_size(1_073_741_825, "read_file_bytes");

        assert_eq!(
            result.unwrap_err().to_string(),
            "read_file_bytes payload exceeds 1073741824-byte IPC limit"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_reject_absolute_paths_outside_allowed_roots() {
        let result = resolve_existing_file_path("/etc/passwd");

        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().to_string(),
            "Path is outside allowed native file roots"
        );
    }

    /// A directory the user owns and Sourdaw does not: the documents folder,
    /// which was a blanket root before #3313 and is now reachable only through
    /// a grant. Resolved the same way the guard resolves a destination, so a
    /// grant written here and the path the resolver computes are comparable.
    fn user_documents_directory() -> PathBuf {
        let home = dirs::home_dir().expect("an account should have a home directory");
        canonicalize_through_missing_tail(&home.join("Documents"))
            .expect("the home directory should resolve")
    }

    fn grant_of(canonical: PathBuf, mode: GrantMode, recursive: bool) -> FileGrant {
        FileGrant {
            canonical,
            mode,
            recursive,
        }
    }

    fn writable(path: &Path) -> Result<PathBuf, String> {
        resolve_writable_file_path(&path.to_string_lossy()).map_err(|e| e.to_string())
    }

    /// The reproduction on #3313: a renderer that named a path in the user's
    /// documents folder could write there, because the folder itself was an
    /// allowed root. With no grant it must be refused.
    #[test]
    fn an_ungranted_user_document_is_not_writable() {
        let destination = user_documents_directory().join("sourdaw-grant-probe.txt");

        let error = grant_registry::with_grants_for_test(Vec::new(), || {
            writable(&destination).unwrap_err()
        });

        assert_eq!(error, "Path is outside allowed native file roots");
    }

    #[test]
    fn a_writable_directory_grant_admits_a_file_below_it() {
        let documents = user_documents_directory();
        let destination = documents.join("sourdaw-grant-probe.txt");

        let resolved = grant_registry::with_grants_for_test(
            vec![grant_of(documents, GrantMode::ReadWrite, true)],
            || writable(&destination),
        );

        assert_eq!(resolved.unwrap(), destination);
    }

    #[test]
    fn a_read_grant_refuses_a_writable_resolution() {
        let documents = user_documents_directory();
        let destination = documents.join("sourdaw-grant-probe.txt");

        let error = grant_registry::with_grants_for_test(
            vec![grant_of(documents, GrantMode::Read, true)],
            || writable(&destination).unwrap_err(),
        );

        assert_eq!(error, "Path is outside allowed native file roots");
    }

    #[test]
    fn a_single_file_grant_refuses_a_sibling() {
        let documents = user_documents_directory();
        let granted = documents.join("sourdaw-granted-save.txt");
        let sibling = documents.join("sourdaw-other-save.txt");
        let nested = granted.join("nested-save.txt");

        let (granted_result, sibling_error, nested_error) = grant_registry::with_grants_for_test(
            vec![grant_of(granted.clone(), GrantMode::ReadWrite, false)],
            || {
                (
                    writable(&granted),
                    writable(&sibling).unwrap_err(),
                    writable(&nested).unwrap_err(),
                )
            },
        );

        assert_eq!(granted_result.unwrap(), granted);
        assert_eq!(sibling_error, "Path is outside allowed native file roots");
        assert_eq!(
            nested_error, "Path is outside allowed native file roots",
            "a grant on one file names that file, not a subtree beneath its name"
        );
    }

    #[test]
    fn renderer_temp_authority_requires_owned_scratch_or_explicit_grant() {
        let external = TempAuthorityDir::create_external_sibling();
        let sentinel = external.path("sentinel.txt");
        let refused_destination = external.path("refused-write.txt");
        let granted_destination = external.path("granted-write.txt");
        std::fs::write(&sentinel, b"unrelated temporary data")
            .expect("the external sentinel should be written");

        let scratch = TempAuthorityDir::create_owned_scratch();
        let scratch_relative = scratch
            .root
            .strip_prefix(ipc_temp_dir().unwrap())
            .expect("owned scratch should be below the IPC temp directory");
        let scratch_file = scratch_relative.join("scratch.txt");

        let (external_without_grant, scratch_without_grant) =
            grant_registry::with_grants_for_test(Vec::new(), || {
                crate::block_on_test(async {
                    let external = run_file_commands(
                        &sentinel,
                        &external.root,
                        &refused_destination,
                        b"renderer replacement",
                    )
                    .await;
                    let scratch = run_file_commands(
                        &scratch_file,
                        scratch_relative,
                        &scratch_file,
                        b"owned scratch data",
                    )
                    .await;
                    (external, scratch)
                })
            });

        let external_root = external
            .root
            .canonicalize()
            .expect("the external directory should resolve");
        let external_with_grant = grant_registry::with_grants_for_test(
            vec![grant_of(external_root, GrantMode::ReadWrite, true)],
            || {
                crate::block_on_test(async {
                    run_file_commands(
                        &sentinel,
                        &external.root,
                        &granted_destination,
                        b"granted temporary data",
                    )
                    .await
                })
            },
        );

        assert_eq!(
            external_without_grant.read.unwrap_err(),
            "Path is outside allowed native file roots"
        );
        assert_eq!(
            external_without_grant.list.unwrap_err(),
            "Path is outside allowed native file roots"
        );
        assert_eq!(
            external_without_grant.write.unwrap_err(),
            "Path is outside allowed native file roots"
        );
        assert_eq!(
            std::fs::read(&sentinel).unwrap(),
            b"unrelated temporary data",
            "refused commands must leave unrelated temporary data untouched"
        );
        assert!(
            !refused_destination.exists(),
            "a refused write must not create an external temporary file"
        );

        scratch_without_grant
            .write
            .expect("relative owned scratch should remain writable");
        assert_eq!(scratch_without_grant.read.unwrap(), b"owned scratch data");
        assert!(scratch_without_grant
            .list
            .unwrap()
            .iter()
            .any(|entry| entry.name == "scratch.txt"));

        assert_eq!(
            external_with_grant.read.unwrap(),
            b"unrelated temporary data"
        );
        assert!(external_with_grant
            .list
            .unwrap()
            .iter()
            .any(|entry| entry.name == "sentinel.txt"));
        external_with_grant
            .write
            .expect("an explicit recursive read-write grant should permit writing");
        assert_eq!(
            std::fs::read(&granted_destination).unwrap(),
            b"granted temporary data"
        );
    }

    #[test]
    fn a_read_write_pick_inside_a_plugin_folder_is_refused_and_not_granted() {
        let plugin_folder = crate::host::plugin_folder_grants::plugin_code_roots()
            .into_iter()
            .next()
            .expect("every supported platform defines a plugin folder");
        let pick = plugin_folder.join("Vendor");

        grant_registry::with_grants_for_test(Vec::new(), || {
            let refused = crate::block_on_test(grant_path(
                pick.to_string_lossy().into_owned(),
                "readwrite".to_string(),
                true,
            ));
            assert!(
                refused
                    .as_ref()
                    .is_err_and(|message| message.contains("plugin folder")),
                "unexpected result {refused:?}"
            );
            assert!(!grant_registry::admits(&pick, GrantMode::Read));
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_read_write_pick_through_a_link_into_a_granted_plugin_folder_is_refused() {
        use crate::host::plugin_folder_grants::test_support::{store_grants, TempTree};

        let tree = TempTree::create("grant-path-link");
        let plugin_folder = tree.dir("Granted/Plugins");
        let vendor = tree.dir("Granted/Plugins/Vendor");
        store_grants(&tree.store(), &[plugin_folder]);
        let link = tree.path("Shortcut");
        std::os::unix::fs::symlink(&vendor, &link).expect("link should be created");

        crate::host::plugin_folder_grants::with_store_location_for_test(&tree.store(), || {
            grant_registry::with_grants_for_test(Vec::new(), || {
                let refused = crate::block_on_test(grant_path(
                    link.to_string_lossy().into_owned(),
                    "readwrite".to_string(),
                    true,
                ));
                assert!(
                    refused
                        .as_ref()
                        .is_err_and(|message| message.contains("plugin folder")),
                    "unexpected result {refused:?}"
                );
                assert!(!grant_registry::admits(&vendor, GrantMode::Read));
                assert!(!grant_registry::admits(&link, GrantMode::Read));
            });
        });
    }

    #[tokio::test]
    async fn list_directory_refuses_a_missing_path_with_the_not_accessible_text() {
        let scratch = TempAuthorityDir::create_owned_scratch();
        let missing = scratch.path("missing");

        let error = list_directory(missing.to_string_lossy().into_owned())
            .await
            .unwrap_err();

        assert_eq!(error, "File not found or not accessible");
    }

    #[tokio::test]
    async fn list_directory_refuses_a_file_with_the_not_a_directory_text() {
        let scratch = TempAuthorityDir::create_owned_scratch();
        let file = scratch.path("file.txt");
        std::fs::write(&file, b"x").unwrap();

        let error = list_directory(file.to_string_lossy().into_owned())
            .await
            .unwrap_err();

        assert_eq!(error, "Not a directory");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn list_directory_refuses_an_ungranted_path_with_the_outside_roots_text() {
        let error = list_directory("/etc".to_string()).await.unwrap_err();

        assert_eq!(error, "Path is outside allowed native file roots");
    }

    struct FileCommandOutcomes {
        read: Result<Vec<u8>, String>,
        list: Result<Vec<DirectoryEntry>, String>,
        write: Result<(), String>,
    }

    async fn run_file_commands(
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

    struct TempAuthorityDir {
        root: PathBuf,
    }

    impl TempAuthorityDir {
        fn create_owned_scratch() -> Self {
            Self::create_below(&ipc_temp_dir().unwrap(), "owned")
        }

        fn create_external_sibling() -> Self {
            Self::create_below(&std::env::temp_dir(), "external")
        }

        fn create_below(parent: &Path, label: &str) -> Self {
            let root = parent.join(format!(
                "sourdaw-temp-authority-{label}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&root).expect("test authority directory should be created");
            Self { root }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.root.join(name)
        }
    }

    impl Drop for TempAuthorityDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn private_state_path(name: &str) -> PathBuf {
        spelled_private_state_path(PRIVATE_DIR_NAME, name)
    }

    /// The grant document's own filename, taken from the location the registry
    /// writes rather than repeated here, so the two cannot drift apart.
    fn grant_document_name() -> String {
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
    fn spelled_private_state_path(private_spelling: &str, name: &str) -> PathBuf {
        let application_data = dirs::data_dir()
            .expect("an account should have an application data directory")
            .join(APP_DIR_NAME);
        canonicalize_through_missing_tail(&application_data.join(private_spelling).join(name))
            .expect("the application data directory should resolve")
    }

    /// The grant document decides what every later launch may reach, so no file
    /// command may resolve to it in either direction. It used to sit beside the
    /// app's other data, inside a built-in root, which put a forged document
    /// carrying a recursive read-write grant on `/` one `write_file_bytes`
    /// away.
    #[test]
    fn the_grant_document_is_refused_for_reading_and_for_writing() {
        let location = canonicalize_through_missing_tail(
            &grant_registry::grant_file_location()
                .unwrap()
                .expect("an account should have an application data directory"),
        )
        .expect("the application data directory should resolve");

        assert_eq!(
            ensure_allowed_root(&location, GrantMode::Read)
                .unwrap_err()
                .to_string(),
            "Path is outside allowed native file roots"
        );
        assert_eq!(
            ensure_allowed_root(&location, GrantMode::ReadWrite)
                .unwrap_err()
                .to_string(),
            "Path is outside allowed native file roots"
        );
    }

    /// End to end through the command a renderer would forge with. The
    /// destination is a probe name rather than the grant document itself, so a
    /// mutation run that removes the guard plants a file nobody reads instead
    /// of rewriting the real grants.
    #[tokio::test]
    async fn write_file_bytes_refuses_the_directory_holding_the_grant_document() {
        let destination = private_state_path("sourdaw-forged-grants-probe.json");

        let error = write_file_bytes(
            destination.to_string_lossy().into_owned(),
            br#"{"schema_version":1,"grants":[{"path":"/","mode":"read_write","recursive":true}]}"#,
        )
        .await
        .unwrap_err();

        assert_eq!(error, "Path is outside allowed native file roots");
    }

    /// Before the first launch creates the private directory there is nothing
    /// on disk for canonicalisation to correct a spelling against, so `PRIVATE`
    /// stayed `PRIVATE` and slipped past a refusal written as a byte prefix —
    /// then a case-insensitive volume, the default on macOS and on Windows,
    /// handed the planted document back as `private` at the next launch.
    #[tokio::test]
    async fn a_case_variant_spelling_does_not_reach_the_private_directory() {
        // The premise, stated rather than assumed: NTFS folds by Unicode
        // upcasing, and this is the spelling that fold collapses onto the real
        // directory name while an ASCII fold leaves it alone.
        assert_eq!("prıvate".to_uppercase(), "PRIVATE");

        for spelling in [
            "PRIVATE",
            "Private",
            "pRiVaTe",
            "private.",
            "private..",
            "private ",
            "PRIVATE. ",
            "prıvate",
            "PRıVATE",
            "prıvate. ",
        ] {
            let destination = spelled_private_state_path(spelling, &grant_document_name());

            assert_eq!(
                ensure_allowed_root(&destination, GrantMode::Read)
                    .unwrap_err()
                    .to_string(),
                "Path is outside allowed native file roots",
                "{spelling} must be refused for reading"
            );
            assert_eq!(
                write_file_bytes(
                    destination.to_string_lossy().into_owned(),
                    br#"{"schema_version":1,"grants":[{"path":"/","mode":"read_write","recursive":true}]}"#,
                )
                .await
                .unwrap_err(),
                "Path is outside allowed native file roots",
                "{spelling} must be refused for writing"
            );
        }

        // The control: a refusal that swallowed every neighbouring name would
        // pass every assertion above and quietly take the app's own storage
        // away from it. Checked without writing, because this half is admitted.
        for admitted in ["privates", "private-old"] {
            let destination = spelled_private_state_path(admitted, "state.json");

            assert!(
                ensure_allowed_root(&destination, GrantMode::ReadWrite).is_ok(),
                "{admitted} is an ordinary directory in the app's own data root"
            );
        }
    }

    /// The guard checks the canonical form of a destination but used to hand
    /// back the caller's own spelling of it. Windows trims a trailing period
    /// or space from every segment on the way to the filesystem, so the two
    /// were not the same path and the write landed somewhere unchecked.
    #[tokio::test]
    async fn a_writable_resolution_answers_with_the_path_it_checked() {
        let dir = TempExportDir::create("checked-path");
        let destination = dir.path("new-folder").join("render.wav");

        let resolved = resolve_writable_file_path(&destination.to_string_lossy()).unwrap();

        let canonical_temp = ipc_temp_dir()
            .unwrap()
            .canonicalize()
            .expect("the IPC temp directory should resolve");
        assert!(
            resolved.starts_with(&canonical_temp),
            "{resolved:?} must be the canonical form, below {canonical_temp:?}"
        );
        assert_eq!(
            resolved,
            canonicalize_through_missing_tail(&destination).unwrap()
        );

        write_file_bytes(destination.to_string_lossy().into_owned(), b"render")
            .await
            .unwrap();
        assert_eq!(
            std::fs::read(&resolved).unwrap(),
            b"render",
            "the command must still create the file the caller named"
        );
    }

    /// The eager creation is what stops a caller's spelling from surviving
    /// canonicalisation, so it is worth more than a call nothing compiles.
    #[test]
    fn creating_the_private_directory_succeeds_and_is_repeatable() {
        let dir = TempExportDir::create("private-create");
        let directory = dir.path("app-data").join(PRIVATE_DIR_NAME);

        create_private_state_directory(&directory).expect("the directory should be created");
        assert!(directory.is_dir());

        create_private_state_directory(&directory)
            .expect("creating an existing directory must not fail");
        assert!(directory.is_dir());
    }

    /// The private directory sits inside the application data root, and a user
    /// could be talked into picking that root in a dialog. Neither route may
    /// reach the state that decides what the other routes admit.
    #[test]
    fn a_recursive_grant_on_the_application_data_directory_still_refuses_the_private_directory() {
        let application_data = canonicalize_through_missing_tail(
            &dirs::data_dir()
                .expect("an account should have an application data directory")
                .join(APP_DIR_NAME),
        )
        .expect("the application data directory should resolve");
        let destination = private_state_path("sourdaw-forged-grants-probe.json");

        let error = grant_registry::with_grants_for_test(
            vec![grant_of(application_data, GrantMode::ReadWrite, true)],
            || {
                ensure_allowed_root(&destination, GrantMode::ReadWrite)
                    .unwrap_err()
                    .to_string()
            },
        );

        assert_eq!(error, "Path is outside allowed native file roots");
    }

    #[test]
    fn a_grant_resolves_the_path_it_was_asked_for_and_refuses_a_relative_one() {
        let documents = user_documents_directory();

        assert_eq!(
            grant_registry::resolve_grant_target(&documents.join("new-export.wav")).unwrap(),
            documents.join("new-export.wav"),
            "a save target that does not exist yet still resolves through its parent"
        );
        assert_eq!(
            grant_registry::resolve_grant_target(Path::new("relative/pick.wav"))
                .unwrap_err()
                .to_string(),
            "Granted path must be absolute"
        );
    }

    struct TempExportDir {
        root: PathBuf,
    }

    impl TempExportDir {
        fn create(test_name: &str) -> Self {
            let root = ipc_temp_dir().unwrap().join(format!(
                "sourdaw-atomic-export-{test_name}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&root).expect("test export directory should be created");
            Self { root }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.root.join(name)
        }
    }

    impl Drop for TempExportDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn temp_file_residue(directory: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(directory)
            .expect("test export directory should be listable")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "tmp"))
            .collect()
    }

    /// Regression (issue #2823): the export writers used to call
    /// `std::fs::write` on the destination directly, truncating a previously
    /// complete export before the replacement bytes were durable — a mid-write
    /// failure (disk full, I/O fault) destroyed the only copy. A failure
    /// injected mid-write, after real bytes have reached the temp file, must
    /// leave the destination byte-for-byte untouched and no temp file behind.
    #[test]
    fn a_mid_write_failure_leaves_a_pre_existing_file_untouched() {
        let dir = TempExportDir::create("failure-existing");
        let destination = dir.path("mixdown.wav");
        std::fs::write(&destination, b"previous complete render")
            .expect("pre-existing export should be written");

        let error = replace_file_atomically(&destination, |file| {
            // Real bytes reach the temp file before the injected failure,
            // mirroring an I/O fault partway through an export.
            file.write_all(b"partial bytes")
                .map_err(|e| format!("Write error: {e}"))?;
            Err("injected write failure".to_string())
        })
        .unwrap_err();

        assert!(matches!(error, AtomicWriteError::Write(_)));
        assert_eq!(error.to_string(), "injected write failure");
        assert_eq!(
            std::fs::read(&destination).unwrap(),
            b"previous complete render",
            "a failed replace must leave the destination byte-for-byte intact"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the temp file must be removed after a failed replace"
        );
    }

    /// The same failure against a not-yet-existing destination must create
    /// nothing there: a truncated file would satisfy a later existence check
    /// and masquerade as the export.
    #[test]
    fn a_mid_write_failure_creates_nothing_at_a_missing_destination() {
        let dir = TempExportDir::create("failure-missing");
        let destination = dir.path("project.sourdaw");

        let error = replace_file_atomically(&destination, |file| {
            file.write_all(b"partial")
                .map_err(|e| format!("Write error: {e}"))?;
            Err("injected write failure".to_string())
        })
        .unwrap_err();

        assert!(matches!(error, AtomicWriteError::Write(_)));
        assert_eq!(error.to_string(), "injected write failure");
        assert!(
            !destination.exists(),
            "a failed replace must not leave a file at the destination"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the temp file must be removed after a failed replace"
        );
    }

    #[test]
    fn a_successful_replace_swaps_the_destination_completely_and_leaves_no_temp_file() {
        let dir = TempExportDir::create("success-existing");
        let destination = dir.path("mixdown.wav");
        std::fs::write(&destination, b"previous complete render")
            .expect("pre-existing export should be written");

        replace_file_atomically(&destination, |file| {
            file.write_all(b"new complete render")
                .map_err(|e| format!("Write error: {e}"))
        })
        .unwrap();

        assert_eq!(
            std::fs::read(&destination).unwrap(),
            b"new complete render",
            "a successful replace must land the new bytes in full"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the temp file must be renamed away on success"
        );
    }

    /// Rename-based replacement is also how a destination that does not exist
    /// yet appears: it either exists complete or not at all, never truncated.
    #[test]
    fn a_successful_replace_can_create_a_missing_destination() {
        let dir = TempExportDir::create("success-missing");
        let destination = dir.path("project.sourdaw");

        replace_file_atomically(&destination, |file| {
            file.write_all(b"fresh export")
                .map_err(|e| format!("Write error: {e}"))
        })
        .unwrap();

        assert_eq!(
            std::fs::read(&destination).unwrap(),
            b"fresh export",
            "a created destination must hold the written bytes in full"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the temp file must be renamed away on success"
        );
    }

    /// End to end through the command the renderer calls for every byte
    /// export: an existing destination is replaced, and one whose directory
    /// does not exist yet is still created.
    #[tokio::test]
    async fn write_file_bytes_replaces_an_existing_export_and_creates_missing_directories() {
        let dir = TempExportDir::create("command");
        let existing = dir.path("stem.wav");
        std::fs::write(&existing, b"previous stem").expect("pre-existing stem should be written");

        write_file_bytes(existing.to_string_lossy().into_owned(), b"new stem")
            .await
            .unwrap();

        assert_eq!(
            std::fs::read(&existing).unwrap(),
            b"new stem",
            "the command must replace an existing export with the new bytes"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the command must not leave temp files behind"
        );

        let nested = dir.root.join("new-folder").join("project.sourdaw");
        write_file_bytes(nested.to_string_lossy().into_owned(), b"fresh project")
            .await
            .unwrap();
        assert_eq!(
            std::fs::read(&nested).unwrap(),
            b"fresh project",
            "the command must create a missing destination directory and file"
        );
    }
    #[test]
    fn recording_stage_cleans_failures_and_preserves_substitution() {
        let dir = TempExportDir::create("recording-stage");
        let target = dir.path("recording.wav");
        let path = target.to_str().unwrap();
        let checked = new_recording_destination(path).unwrap();
        let error = publish_new_recording(path, &checked, |mut file| {
            file.write_all(b"partial").unwrap();
            Err("injected write failure".into())
        })
        .unwrap_err();
        assert_eq!(error, "injected write failure");
        assert!(!target.exists());
        assert!(temp_file_residue(&dir.root).is_empty());

        let error = publish_new_recording(path, &checked, |mut file| {
            file.write_all(b"staged").unwrap();
            std::fs::write(&target, b"other").unwrap();
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error, "Recording destination already exists");
        assert_eq!(std::fs::read(&target).unwrap(), b"other");
        assert!(temp_file_residue(&dir.root).is_empty());
        std::fs::remove_file(&target).unwrap();

        let error = publish_new_recording(path, &checked, |mut file| {
            file.write_all(b"owned").unwrap();
            let stage = temp_file_residue(&dir.root).pop().unwrap();
            std::fs::remove_file(&stage).unwrap();
            std::fs::write(stage, b"foreign").unwrap();
            Ok(())
        })
        .unwrap_err();
        assert!(error.contains("Recording stage identity changed"));
        assert!(error.contains("cleanup failed"));
        assert!(!target.exists());
        let residue = temp_file_residue(&dir.root);
        assert_eq!(residue.len(), 1);
        assert_eq!(std::fs::read(&residue[0]).unwrap(), b"foreign");
    }

    #[test]
    fn export_transactions_stage_seal_commit_and_reject_stale_or_oversized_writes() {
        let dir = TempExportDir::create("transactions");
        let target = dir.path("mix.wav");
        std::fs::write(&target, b"previous file").unwrap();
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 7)
            .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"previous file");
        assert!(registry
            .append(&token, b"bad generation", 8)
            .unwrap_err()
            .to_string()
            .contains("Stale"));
        assert!(registry
            .append("unknown", b"bytes", 7)
            .unwrap_err()
            .to_string()
            .contains("Unknown"));
        assert!(registry
            .append(&token, &vec![0; MAX_EXPORT_CHUNK_BYTES + 1], 7)
            .unwrap_err()
            .to_string()
            .contains("1 MiB"));
        registry.append(&token, b"new ", 7).unwrap();
        registry.append(&token, b"audio", 7).unwrap();
        assert!(registry
            .commit(std::slice::from_ref(&token), 7)
            .unwrap_err()
            .to_string()
            .contains("not sealed"));
        registry.seal(&token, 7).unwrap();
        assert!(registry.append(&token, b"late", 7).is_err());
        assert!(registry.commit(std::slice::from_ref(&token), 8).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"previous file");
        registry.commit(std::slice::from_ref(&token), 7).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new audio");
        registry.abort(std::slice::from_ref(&token)).unwrap();
        assert!(temp_file_residue(&dir.root).is_empty());
    }

    #[test]
    fn export_transactions_keep_staging_private_from_other_native_writers() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        for route in ["bytes", "audio", "atomic", "wav", "transaction"] {
            for sealed in [false, true] {
                let dir = TempExportDir::create("private-staging");
                let external = TempAuthorityDir::create_external_sibling();
                let target = external.path("picked.wav");
                std::fs::write(&target, b"old committed audio").unwrap();
                grant_registry::with_grants_for_test(
                    vec![FileGrant {
                        canonical: external.root.canonicalize().unwrap(),
                        mode: GrantMode::ReadWrite,
                        recursive: true,
                    }],
                    || {
                        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
                        let token = registry
                            .begin(target.to_string_lossy().into_owned(), 1)
                            .unwrap();
                        registry.append(&token, b"intended audio", 1).unwrap();
                        if sealed {
                            registry.seal(&token, 1).unwrap();
                        }
                        let temp = registry.transactions[&token].record.temp.clone();
                        let unrelated = b"unrelated concurrent file";
                        let result = match route {
                            "bytes" => runtime.block_on(write_file_bytes(
                                temp.to_string_lossy().into_owned(),
                                unrelated,
                            )),
                            "audio" => runtime.block_on(write_audio_file(
                                temp.to_string_lossy().into_owned(),
                                unrelated.to_vec(),
                            )),
                            "atomic" => {
                                write_bytes_atomically(&temp, unrelated).map_err(|e| e.to_string())
                            }
                            "wav" => write_wav_atomically(
                                &temp,
                                WavSpec {
                                    channels: 1,
                                    sample_rate: 44100,
                                    bits_per_sample: 16,
                                    sample_format: hound::SampleFormat::Int,
                                },
                                |writer| writer.write_sample(123_i16).map_err(|e| e.to_string()),
                            )
                            .map_err(|e| e.to_string()),
                            "transaction" => {
                                let mut other =
                                    ExportFileRegistry::open(&dir.path("other-private")).unwrap();
                                other
                                    .begin(temp.to_string_lossy().into_owned(), 1)
                                    .and_then(|other_token| {
                                        other.append(&other_token, unrelated, 1)?;
                                        other.seal(&other_token, 1)?;
                                        other.commit(&[other_token], 1)
                                    })
                                    .map_err(|e| e.to_string())
                            }
                            _ => unreachable!(),
                        };
                        assert_eq!(std::fs::read(&target).unwrap(), b"old committed audio");
                        if !sealed {
                            registry.seal(&token, 1).unwrap();
                        }
                        registry.commit(std::slice::from_ref(&token), 1).unwrap();
                        assert_eq!(
                            std::fs::read(&target).unwrap(),
                            b"intended audio",
                            "{route}, sealed={sealed}, write={result:?}"
                        );
                        assert!(
                            result.is_err(),
                            "{route} must refuse the native-only staging name"
                        );
                        assert!(temp_file_residue(&external.root).is_empty());
                    },
                );
            }
        }
    }

    #[test]
    fn export_transactions_reserve_staging_names_before_creation_and_through_aliases() {
        let dir = TempExportDir::create("staging-names");
        let token = uuid::Uuid::new_v4();
        let name = format!(".picked.wav.sourdaw-export-{token}.tmp");
        for spelling in [
            name.clone(),
            name.to_uppercase(),
            format!("{name}. "),
            name.replace("sourdaw", "ſourdaw"),
        ] {
            let path = dir.path(&spelling);
            assert!(
                resolve_writable_file_path(path.to_str().unwrap()).is_err(),
                "{spelling}"
            );
            assert!(
                write_bytes_atomically(&path, b"unowned").is_err(),
                "{spelling}"
            );
            assert!(resolve_writable_file_path(path.join("nested.wav").to_str().unwrap()).is_err());
            assert!(!path.exists());
        }
        // Ordinary atomic destinations remain usable beside the reserved namespace.
        for name in [
            "picked.wav",
            ".picked.wav.tmp",
            "picked.sourdaw-export-user.tmp",
        ] {
            let path = resolve_writable_file_path(dir.path(name).to_str().unwrap()).unwrap();
            write_bytes_atomically(&path, b"ordinary file").unwrap();
            assert_eq!(std::fs::read(path).unwrap(), b"ordinary file");
        }
        #[cfg(unix)]
        {
            let staging = dir.path(&name);
            std::fs::write(&staging, b"owned staging bytes").unwrap();
            let alias = dir.path("ordinary-alias.wav");
            std::os::unix::fs::symlink(&staging, &alias).unwrap();
            assert!(resolve_writable_file_path(alias.to_str().unwrap()).is_err());
            assert_eq!(std::fs::read(staging).unwrap(), b"owned staging bytes");
        }
    }

    #[test]
    fn export_transactions_refuse_substituted_regular_file_at_commit() {
        let dir = TempExportDir::create("substituted-stage");
        let target = dir.path("picked.wav");
        std::fs::write(&target, b"old committed audio").unwrap();
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry
            .append(&token, b"intended staged audio", 1)
            .unwrap();
        registry.seal(&token, 1).unwrap();
        let temp = registry.transactions[&token].record.temp.clone();
        std::fs::remove_file(&temp).unwrap();
        std::fs::write(&temp, b"unrelated replacement").unwrap();

        let result = registry.commit(std::slice::from_ref(&token), 1);
        assert!(
            result.is_err(),
            "Substitution must refuse commit; destination={:?}",
            std::fs::read(&target).unwrap()
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"old committed audio");
        assert_eq!(std::fs::read(&temp).unwrap(), b"unrelated replacement");
        drop(registry);
        assert_eq!(std::fs::read(temp).unwrap(), b"unrelated replacement");
    }

    #[test]
    fn export_transactions_preserve_substitutions_during_seal_abort_and_drop() {
        for sealed in [false, true] {
            let dir = TempExportDir::create("substitution-cleanup");
            let target = dir.path("picked.wav");
            std::fs::write(&target, b"original export").unwrap();
            let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
            let token = registry
                .begin(target.to_string_lossy().into_owned(), 1)
                .unwrap();
            registry.append(&token, b"intended export", 1).unwrap();
            if sealed {
                registry.seal(&token, 1).unwrap();
            }
            let temp = registry.transactions[&token].record.temp.clone();
            std::fs::remove_file(&temp).unwrap();
            std::fs::write(&temp, b"unrelated replacement").unwrap();
            if !sealed {
                // Appending remains bound to the retained created object, never the replacement.
                registry.append(&token, b"more intended audio", 1).unwrap();
                assert!(registry
                    .seal(&token, 1)
                    .unwrap_err()
                    .to_string()
                    .contains("identity changed"));
            }
            assert!(registry.commit(std::slice::from_ref(&token), 1).is_err());
            assert!(registry
                .abort(std::slice::from_ref(&token))
                .unwrap_err()
                .to_string()
                .contains("identity changed"));
            assert_eq!(std::fs::read(&target).unwrap(), b"original export");
            assert_eq!(std::fs::read(&temp).unwrap(), b"unrelated replacement");
            drop(registry);
            assert_eq!(std::fs::read(&temp).unwrap(), b"unrelated replacement");
            let manifest = std::fs::read(dir.path("private/export-files.json")).unwrap();
            assert!(ExportFileRegistry::open(&dir.path("private")).is_err());
            assert_eq!(
                std::fs::read(dir.path("private/export-files.json")).unwrap(),
                manifest
            );
            assert_eq!(std::fs::read(temp).unwrap(), b"unrelated replacement");
        }
    }

    #[test]
    fn export_transactions_missing_staging_never_commits_and_remains_cancellable() {
        for sealed in [false, true] {
            let dir = TempExportDir::create("missing-staging");
            let target = dir.path("picked.wav");
            std::fs::write(&target, b"original export").unwrap();
            let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
            let token = registry
                .begin(target.to_string_lossy().into_owned(), 1)
                .unwrap();
            registry.append(&token, b"intended export", 1).unwrap();
            if sealed {
                registry.seal(&token, 1).unwrap();
            }
            std::fs::remove_file(&registry.transactions[&token].record.temp).unwrap();
            if !sealed {
                assert!(registry
                    .seal(&token, 1)
                    .unwrap_err()
                    .to_string()
                    .contains("missing"));
            }
            assert!(registry.commit(std::slice::from_ref(&token), 1).is_err());
            registry.abort(std::slice::from_ref(&token)).unwrap();
            assert!(registry.transactions.is_empty());
            assert_eq!(std::fs::read(target).unwrap(), b"original export");
            drop(registry);
            assert!(ExportFileRegistry::open(&dir.path("private")).is_ok());
        }
    }

    #[test]
    fn export_transactions_live_identity_does_not_require_creation_metadata() {
        for commit in [false, true] {
            let dir = TempExportDir::create("optional-creation-time");
            let target = dir.path("picked.wav");
            std::fs::write(&target, b"original export").unwrap();
            let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
            let token = registry
                .begin(target.to_string_lossy().into_owned(), 1)
                .unwrap();
            registry
                .transactions
                .get_mut(&token)
                .unwrap()
                .record
                .identity
                .as_mut()
                .unwrap()
                .created = None;
            registry.persist().unwrap();
            registry.append(&token, b"intended export", 1).unwrap();
            registry.seal(&token, 1).unwrap();
            if commit {
                registry.commit(std::slice::from_ref(&token), 1).unwrap();
            } else {
                registry.abort(std::slice::from_ref(&token)).unwrap();
            }
            assert_eq!(
                std::fs::read(target).unwrap(),
                if commit {
                    b"intended export"
                } else {
                    b"original export"
                }
            );
            assert!(temp_file_residue(&dir.root).is_empty());
        }
    }

    #[cfg(unix)]
    #[test]
    fn export_transactions_preserve_a_substituted_symlink_and_its_target() {
        let dir = TempExportDir::create("symlink-substitution");
        let target = dir.path("picked.wav");
        let unrelated = dir.path("unrelated.wav");
        std::fs::write(&target, b"original export").unwrap();
        std::fs::write(&unrelated, b"unrelated audio").unwrap();
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry.append(&token, b"intended export", 1).unwrap();
        registry.seal(&token, 1).unwrap();
        let temp = registry.transactions[&token].record.temp.clone();
        std::fs::remove_file(&temp).unwrap();
        std::os::unix::fs::symlink(&unrelated, &temp).unwrap();
        assert!(registry
            .commit(std::slice::from_ref(&token), 1)
            .unwrap_err()
            .to_string()
            .contains("symlink"));
        assert!(registry
            .abort(std::slice::from_ref(&token))
            .unwrap_err()
            .to_string()
            .contains("symlink"));
        drop(registry);
        assert!(std::fs::symlink_metadata(temp)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(std::fs::read(target).unwrap(), b"original export");
        assert_eq!(std::fs::read(unrelated).unwrap(), b"unrelated audio");
    }

    #[test]
    fn export_transactions_migrate_only_authenticated_empty_legacy_manifests() {
        for empty in [false, true] {
            let dir = TempExportDir::create("legacy-identity");
            let private = dir.path("private");
            let registry = ExportFileRegistry::open(&private).unwrap();
            let key = registry.key;
            drop(registry);
            let target = dir.path("picked.wav");
            std::fs::write(&target, b"original export").unwrap();
            let token = uuid::Uuid::new_v4().to_string();
            let temp = dir.path(&format!(".picked.wav.sourdaw-export-{token}.tmp"));
            std::fs::write(&temp, b"unproved legacy entry").unwrap();
            let records = if empty {
                Vec::new()
            } else {
                vec![ExportTempRecord {
                    token,
                    target: target.clone(),
                    temp: temp.clone(),
                    identity: None,
                }]
            };
            let legacy = ExportManifest {
                version: 1,
                authentication: export_manifest_mac(&key, 1, &records).unwrap(),
                records,
            };
            let bytes = serde_json::to_vec(&legacy).unwrap();
            let path = private.join("export-files.json");
            std::fs::write(&path, &bytes).unwrap();
            let result = ExportFileRegistry::open(&private);
            if empty {
                drop(result.unwrap());
                let migrated: ExportManifest =
                    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                assert_eq!(migrated.version, EXPORT_MANIFEST_VERSION);
                assert!(ExportFileRegistry::open(&private).is_ok());
            } else {
                assert!(result.err().unwrap().to_string().contains("Legacy"));
                assert_eq!(std::fs::read(path).unwrap(), bytes);
            }
            assert_eq!(std::fs::read(target).unwrap(), b"original export");
            assert_eq!(std::fs::read(temp).unwrap(), b"unproved legacy entry");
        }
    }

    #[test]
    fn export_transactions_commit_report_before_audio_on_manifest_failure() {
        let dir = TempExportDir::create("report-before-audio");
        let audio = dir.path("stem.wav");
        let report = dir.path("stem.wav.loudness.json");
        std::fs::write(&audio, b"old audio").unwrap();
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let audio_token = registry
            .begin(audio.to_string_lossy().into_owned(), 7)
            .unwrap();
        registry.append(&audio_token, b"new audio", 7).unwrap();
        registry.seal(&audio_token, 7).unwrap();
        let report_token = registry
            .begin(report.to_string_lossy().into_owned(), 7)
            .unwrap();
        registry.append(&report_token, b"new report", 7).unwrap();
        registry.seal(&report_token, 7).unwrap();

        // The report's rename succeeds, then persisting the manifest after it fails.
        std::fs::remove_file(&registry.manifest_path).unwrap();
        std::fs::create_dir(&registry.manifest_path).unwrap();
        assert!(registry
            .commit(&[report_token, audio_token.clone()], 7)
            .is_err());

        // Renames are not one transaction: the report is already published, and the audio
        // it describes never replaced the old file, which keeps its old bytes.
        assert_eq!(std::fs::read(&report).unwrap(), b"new report");
        assert_eq!(std::fs::read(&audio).unwrap(), b"old audio");

        // The unpublished audio stays staged and aborts without touching the old file.
        std::fs::remove_dir(&registry.manifest_path).unwrap();
        registry.abort(&[audio_token]).unwrap();
        assert_eq!(std::fs::read(&audio).unwrap(), b"old audio");
        assert!(temp_file_residue(&dir.root).is_empty());
    }

    #[test]
    fn export_transactions_abort_and_drop_preserve_existing_files() {
        let dir = TempExportDir::create("abort");
        let target = dir.path("stem.flac");
        std::fs::write(&target, b"old stem").unwrap();
        {
            let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
            let token = registry
                .begin(target.to_string_lossy().into_owned(), 1)
                .unwrap();
            registry.append(&token, b"partial", 1).unwrap();
            registry.abort_all().unwrap(); // Trusted renderer-replacement and shutdown use this route.
            assert_eq!(std::fs::read(&target).unwrap(), b"old stem");
            assert!(temp_file_residue(&dir.root).is_empty());
            let token = registry
                .begin(target.to_string_lossy().into_owned(), 2)
                .unwrap();
            registry.append(&token, b"drop me", 2).unwrap();
        }
        assert_eq!(std::fs::read(&target).unwrap(), b"old stem");
        assert!(temp_file_residue(&dir.root).is_empty());
    }

    #[test]
    fn export_transactions_recheck_the_real_grant_before_commit() {
        let dir = TempExportDir::create("grant-state");
        let external = TempAuthorityDir::create_external_sibling();
        let target = external.path("picked.wav");
        std::fs::write(&target, b"old granted file").unwrap();
        let canonical = target.canonicalize().unwrap();
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let token = grant_registry::with_grants_for_test(
            vec![FileGrant {
                canonical,
                mode: GrantMode::ReadWrite,
                recursive: false,
            }],
            || {
                registry
                    .begin(target.to_string_lossy().into_owned(), 3)
                    .unwrap()
            },
        );
        registry.append(&token, b"staged file", 3).unwrap();
        registry.seal(&token, 3).unwrap();
        grant_registry::with_grants_for_test(Vec::new(), || {
            assert!(registry
                .commit(std::slice::from_ref(&token), 3)
                .unwrap_err()
                .to_string()
                .contains("outside allowed"));
            assert!(registry
                .begin(
                    external.path("unpicked.wav").to_string_lossy().into_owned(),
                    3
                )
                .is_err());
        });
        assert_eq!(std::fs::read(&target).unwrap(), b"old granted file");
        registry.abort_all().unwrap();
    }

    #[test]
    fn export_transactions_second_live_instance_cannot_recover_the_first() {
        let dir = TempExportDir::create("instance-lock");
        let private = dir.path("private");
        let mut first = ExportFileRegistry::open(&private).unwrap();
        let token = first
            .begin(dir.path("mix.mp3").to_string_lossy().into_owned(), 1)
            .unwrap();
        first.append(&token, b"live instance", 1).unwrap();
        let temp = first.transactions[&token].record.temp.clone();
        let error = ExportFileRegistry::open(&private).err().unwrap();
        assert!(error.to_string().contains("another live native host"));
        assert_eq!(std::fs::read(temp).unwrap(), b"live instance");
        first.abort_all().unwrap();
    }

    #[test]
    fn export_transactions_retained_lock_carrier_does_not_outlive_normal_disposal() {
        let dir = TempExportDir::create("retained-lock-disposal");
        let private = dir.path("private");
        let target = dir.path("picked.wav");
        std::fs::write(&target, b"original export").unwrap();
        let mut registry = ExportFileRegistry::open(&private).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry.append(&token, b"intended export", 1).unwrap();
        let temp = registry.transactions[&token].record.temp.clone();
        let path = private.join("export-files.json");
        let bytes = std::fs::read(&path).unwrap();
        let key = registry.key;
        let carrier = registry._lock.file.try_clone().unwrap();

        let error = ExportFileRegistry::open(&private).err().unwrap();
        assert_eq!(std::fs::read(&temp).unwrap(), b"intended export");
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(
            error.to_string(),
            "Streaming export is owned by another live native host"
        );

        drop(registry);
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert!(
            !temp.exists(),
            "normal disposal must remove its staged file"
        );
        let disposed_bytes = std::fs::read(&path).unwrap();
        let manifest: ExportManifest = serde_json::from_slice(&disposed_bytes).unwrap();
        assert_eq!(manifest.version, EXPORT_MANIFEST_VERSION);
        assert!(manifest.records.is_empty());
        assert_eq!(
            manifest.authentication,
            export_manifest_mac(&key, manifest.version, &manifest.records).unwrap()
        );
        let successor = ExportFileRegistry::open(&private)
            .unwrap_or_else(|error| panic!("passive carrier retained disposed ownership: {error}"));
        assert!(successor.transactions.is_empty());
        drop(carrier);
        let error = ExportFileRegistry::open(&private).err().unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert!(!temp.exists());
        assert_eq!(std::fs::read(&path).unwrap(), disposed_bytes);
        assert_eq!(
            error.to_string(),
            "Streaming export is owned by another live native host"
        );
        drop(successor);
        let next = ExportFileRegistry::open(&private).unwrap();
        assert!(next.transactions.is_empty());
    }

    #[test]
    fn export_transactions_retained_lock_carrier_does_not_hide_stale_creation_recovery() {
        let dir = TempExportDir::create("retained-lock-creation");
        let private = dir.path("private");
        let target = dir.path("picked.wav");
        std::fs::write(&target, b"original export").unwrap();
        let mut registry = ExportFileRegistry::open(&private).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry.append(&token, b"intended export", 1).unwrap();
        let mut record = registry.transactions[&token].record.clone();
        let temp = record.temp.clone();
        let path = private.join("export-files.json");
        let original_bytes = std::fs::read(&path).unwrap();
        let carrier = registry._lock.file.try_clone().unwrap();

        let error = ExportFileRegistry::open(&private).err().unwrap();
        assert_eq!(std::fs::read(&temp).unwrap(), b"intended export");
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert_eq!(std::fs::read(&path).unwrap(), original_bytes);
        assert_eq!(
            error.to_string(),
            "Streaming export is owned by another live native host"
        );

        record.identity.as_mut().unwrap().created = Some(ExportFileCreationTime {
            seconds: 1,
            nanos: 0,
        });
        let records = vec![record];
        let manifest = ExportManifest {
            version: EXPORT_MANIFEST_VERSION,
            authentication: export_manifest_mac(&registry.key, EXPORT_MANIFEST_VERSION, &records)
                .unwrap(),
            records,
        };
        let bytes = serde_json::to_vec(&manifest).unwrap();
        // Preserve the real crash record while handing off its original owner.
        registry.initializing = true;
        drop(registry);
        std::fs::write(&path, &bytes).unwrap();

        let error = ExportFileRegistry::open(&private).err().unwrap();
        assert_eq!(std::fs::read(&temp).unwrap(), b"intended export");
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(
            error.to_string(),
            "Cannot prove export temporary file identity after restart"
        );
        drop(carrier);
    }

    #[test]
    fn export_transactions_invalid_key_preserves_crash_state_until_key_restored() {
        let dir = TempExportDir::create("recovery-key-length");
        let private = dir.path("private");
        let target = dir.path("picked.wav");
        std::fs::write(&target, b"original export").unwrap();
        let mut registry = ExportFileRegistry::open(&private).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry.append(&token, b"intended export", 1).unwrap();
        let temp = registry.transactions[&token].record.temp.clone();
        let path = private.join("export-files.json");
        let bytes = std::fs::read(&path).unwrap();
        let key_path = private.join("export-files.key");
        let key = std::fs::read(&key_path).unwrap();
        assert_eq!(key.len(), 32);
        registry.initializing = true;
        drop(registry);
        std::fs::write(&key_path, &key[..31]).unwrap();

        let error = ExportFileRegistry::open(&private).err().unwrap();
        assert_eq!(std::fs::read(&temp).unwrap(), b"intended export");
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(std::fs::read(&key_path).unwrap(), key[..31]);
        assert!(matches!(error, ExportFileError::InvalidKey));
        assert_eq!(error.to_string(), "Invalid export authentication key");

        std::fs::write(&key_path, &key).unwrap();
        let recovered = ExportFileRegistry::open(&private).unwrap();
        assert!(recovered.transactions.is_empty());
        assert!(!temp.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"original export");
        assert_eq!(std::fs::read(&key_path).unwrap(), key);
        let manifest: ExportManifest =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(manifest.version, EXPORT_MANIFEST_VERSION);
        assert!(manifest.records.is_empty());
        assert_eq!(
            manifest.authentication,
            export_manifest_mac(&recovered.key, manifest.version, &manifest.records).unwrap()
        );
    }

    #[test]
    fn export_transactions_forged_manifest_is_refused_without_deleting_or_overwriting_it() {
        let dir = TempExportDir::create("forged");
        let private = dir.path("private");
        create_private_state_directory(&private).unwrap();
        let key: Vec<u8> = (0..32).collect();
        std::fs::write(private.join("export-files.key"), key).unwrap();
        let victim = dir.path("user.wav");
        std::fs::write(&victim, b"user file").unwrap();
        let record = ExportTempRecord {
            token: uuid::Uuid::new_v4().to_string(),
            target: victim.clone(),
            temp: victim.clone(),
            identity: None,
        };
        let forged = serde_json::to_vec(&ExportManifest {
            version: 1,
            records: vec![record],
            authentication: "0".repeat(64),
        })
        .unwrap();
        let manifest = private.join("export-files.json");
        std::fs::write(&manifest, &forged).unwrap();
        let error = ExportFileRegistry::open(&private).err().unwrap();
        assert!(error.to_string().contains("Unauthenticated"), "{error}");
        assert_eq!(std::fs::read(&victim).unwrap(), b"user file");
        assert_eq!(std::fs::read(&manifest).unwrap(), forged);
    }

    #[test]
    fn export_transactions_crash_child() {
        let Ok(root) = std::env::var("SOURDAW_EXPORT_TEST_ROOT") else {
            return;
        };
        let root = PathBuf::from(root);
        let stage = std::env::var("SOURDAW_EXPORT_TEST_STAGE").unwrap();
        let mut registry = ExportFileRegistry::open(&root.join("private")).unwrap();
        let target = root.join("destination.wav").canonicalize().unwrap();
        if stage == "before-create" || stage == "unproven-created" {
            let token = uuid::Uuid::new_v4().to_string();
            let temp =
                target.with_file_name(format!(".destination.wav.sourdaw-export-{token}.tmp"));
            registry.transactions.insert(
                token.to_string(),
                ExportFileTransaction {
                    record: ExportTempRecord {
                        token,
                        target,
                        temp,
                        identity: None,
                    },
                    generation: 1,
                    file: None,
                    sealed: false,
                },
            );
            registry.persist().unwrap();
            if stage == "unproven-created" {
                let record = registry.transactions.values().next().unwrap();
                std::fs::write(&record.record.temp, b"unproved created entry").unwrap();
            }
        } else {
            let token = registry
                .begin(target.to_string_lossy().into_owned(), 1)
                .unwrap();
            registry.append(&token, b"new completed audio", 1).unwrap();
            if stage == "no-created-time" {
                registry
                    .transactions
                    .get_mut(&token)
                    .unwrap()
                    .record
                    .identity
                    .as_mut()
                    .unwrap()
                    .created = None;
                registry.persist().unwrap();
            }
            if stage == "sealed" || stage == "renamed" {
                registry.seal(&token, 1).unwrap();
            }
            if stage == "renamed" {
                // The crash boundary between rename and removal of the exact manifest entry.
                let record = &registry.transactions[&token].record;
                std::fs::rename(&record.temp, &record.target).unwrap();
            }
        }
        std::process::exit(0); // Deliberately skips Drop, like a terminated native process.
    }

    #[test]
    fn export_transactions_recover_exact_crash_leftovers_at_every_commit_boundary() {
        for stage in ["before-create", "appending", "sealed", "renamed"] {
            let dir = TempExportDir::create(stage);
            let target = dir.path("destination.wav");
            std::fs::write(&target, b"old completed audio").unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "commands::filesystem::tests::export_transactions_crash_child",
                    "--nocapture",
                ])
                .env("SOURDAW_EXPORT_TEST_ROOT", &dir.root)
                .env("SOURDAW_EXPORT_TEST_STAGE", stage)
                .stdout(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
            let registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
            assert!(registry.transactions.is_empty());
            assert!(temp_file_residue(&dir.root).is_empty(), "{stage}");
            let expected: &[u8] = if stage == "renamed" {
                b"new completed audio"
            } else {
                b"old completed audio"
            };
            assert_eq!(std::fs::read(target).unwrap(), expected, "{stage}");
        }
    }

    #[test]
    fn export_transactions_crash_recovery_preserves_substituted_and_unproved_entries() {
        for stage in ["appending", "sealed", "unproven-created", "no-created-time"] {
            let dir = TempExportDir::create("recovery-identity");
            let target = dir.path("destination.wav");
            std::fs::write(&target, b"original export").unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "commands::filesystem::tests::export_transactions_crash_child",
                    "--nocapture",
                ])
                .env("SOURDAW_EXPORT_TEST_ROOT", &dir.root)
                .env("SOURDAW_EXPORT_TEST_STAGE", stage)
                .stdout(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
            let path = dir.path("private/export-files.json");
            let bytes = std::fs::read(&path).unwrap();
            let manifest: ExportManifest = serde_json::from_slice(&bytes).unwrap();
            let temp = &manifest.records[0].temp;
            let mut retained = None;
            if stage == "appending" || stage == "sealed" {
                // Ensure a different regular object even on filesystems that immediately reuse freed IDs.
                retained = Some(std::fs::File::open(temp).unwrap());
                std::fs::remove_file(temp).unwrap();
                std::fs::write(temp, b"unrelated replacement").unwrap();
            }
            let staged = std::fs::read(temp).unwrap();
            let error = ExportFileRegistry::open(&dir.path("private"))
                .err()
                .unwrap();
            assert!(error.to_string().contains("identity"), "{stage}: {error}");
            assert_eq!(std::fs::read(&target).unwrap(), b"original export");
            assert_eq!(std::fs::read(temp).unwrap(), staged);
            assert_eq!(std::fs::read(path).unwrap(), bytes);
            drop(retained);
        }
    }

    #[test]
    fn export_transactions_recovery_requires_matching_recorded_creation_time() {
        let dir = TempExportDir::create("reused-object-id");
        let private = dir.path("private");
        let target = dir.path("picked.wav");
        std::fs::write(&target, b"original export").unwrap();
        let mut registry = ExportFileRegistry::open(&private).unwrap();
        let token = registry
            .begin(target.to_string_lossy().into_owned(), 1)
            .unwrap();
        registry.append(&token, b"intended export", 1).unwrap();
        let mut record = registry.transactions[&token].record.clone();
        let temp = record.temp.clone();
        record.identity.as_mut().unwrap().created = Some(ExportFileCreationTime {
            seconds: 1,
            nanos: 0,
        });
        let records = vec![record];
        let manifest = ExportManifest {
            version: EXPORT_MANIFEST_VERSION,
            authentication: export_manifest_mac(&registry.key, EXPORT_MANIFEST_VERSION, &records)
                .unwrap(),
            records,
        };
        let bytes = serde_json::to_vec(&manifest).unwrap();
        // Transfer the exact recovery state without letting Drop clean it as a live export.
        registry.initializing = true;
        drop(registry);
        let path = private.join("export-files.json");
        std::fs::write(&path, &bytes).unwrap();
        let error = ExportFileRegistry::open(&private).err().unwrap();
        assert!(error.to_string().contains("after restart"), "{error}");
        assert_eq!(std::fs::read(temp).unwrap(), b"intended export");
        assert_eq!(std::fs::read(target).unwrap(), b"original export");
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn export_transactions_bind_the_trusted_app_state_generation() {
        let dir = TempExportDir::create("trusted-generation");
        let state = crate::state::AppState::default();
        state.begin_renderer_session();
        let mut registry = ExportFileRegistry::open(&dir.path("private")).unwrap();
        let token = registry
            .begin(
                dir.path("mix.wav").to_string_lossy().into_owned(),
                state.session_generation(),
            )
            .unwrap();
        state.begin_renderer_session();
        assert!(registry
            .append(&token, b"old renderer", state.session_generation())
            .unwrap_err()
            .to_string()
            .contains("Stale"));
        registry.abort_all().unwrap();
        assert!(registry.transactions.is_empty());
    }
}
