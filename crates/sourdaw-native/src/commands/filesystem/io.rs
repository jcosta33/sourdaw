use super::export_manifest::{live_file_identity, same_live_object, ExportFileIdentity};
use super::paths::{
    ensure_file_ipc_size, native_stage_path, open_stage_no_follow, refuse_export_staging_path,
    require_extension, resolve_existing_directory_path, resolve_existing_file_path,
    resolve_writable_file_path,
};
use super::refusals::{AtomicWriteError, FileRefusal, WavWriteError};
use hound::{WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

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

pub(crate) fn read_existing_file(path: &str) -> Result<Vec<u8>, FileRefusal> {
    let file_path = resolve_existing_file_path(path)?;
    std::fs::read(&file_path).map_err(FileRefusal::FileUnreadable)
}

pub async fn write_audio_file(path: String, data: Vec<u8>) -> Result<(), String> {
    write_writable_file(&path, &data).map_err(|e| e.to_string())
}

pub(crate) fn write_writable_file(path: &str, data: &[u8]) -> Result<(), FileRefusal> {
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

pub(crate) fn write_bytes_atomically(file_path: &Path, data: &[u8]) -> Result<(), FileRefusal> {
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
pub(crate) fn sync_parent_directory_best_effort(path: &Path) {
    if let Some(parent) = path.parent() {
        if let Ok(directory) = std::fs::File::open(parent) {
            let _ = directory.sync_all();
        }
    }
}

#[cfg(not(unix))]
pub(crate) fn sync_parent_directory_best_effort(_path: &Path) {}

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
        write(output)?;
        file.sync_all()
            .map_err(|error| format!("Cannot sync recording stage: {error}"))?;
        if new_recording_destination(path)? != target {
            return Err("Recording destination changed".into());
        }
        let inspected = verify_recording_stage(&temp, &file, &identity)?;
        std::fs::hard_link(&temp, target)
            .map_err(|error| format!("Cannot publish recording without replacement: {error}"))?;
        drop(inspected);
        sync_parent_directory_best_effort(target);
        Ok(())
    })();
    let cleanup = (|| {
        let inspected = verify_recording_stage(&temp, &file, &identity)?;
        std::fs::remove_file(&temp)
            .map_err(|error| format!("Cannot remove recording stage: {error}"))?;
        drop(inspected);
        sync_parent_directory_best_effort(target);
        Ok::<(), String>(())
    })();
    match (result, cleanup) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), Ok(())) => Err(error),
        (Ok(()), Err(cleanup)) => Err(format!(
            "Recording published, but stage cleanup failed: {cleanup}"
        )),
        (Err(error), Err(cleanup)) => Err(format!("{error}; cleanup failed: {cleanup}")),
    }
}

/// Read a file's bytes, returned verbatim rather than as a JSON number array.
///
/// Path resolution matches `read_audio_file` exactly; only the transport of the
/// result differs, and the shell decides that.
pub async fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
    read_bounded_file(&path).map_err(|e| e.to_string())
}

pub(crate) fn read_bounded_file(path: &str) -> Result<Vec<u8>, FileRefusal> {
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

pub(crate) fn read_directory_entries(path: &str) -> Result<Vec<DirectoryEntry>, FileRefusal> {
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
