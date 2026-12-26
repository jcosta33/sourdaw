use super::grant_registry::{self, FileGrant, GrantMode};
use super::paths::normalize_absolute_path;
use super::refusals::FileRefusal;
use std::path::Path;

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

pub(crate) fn grant_picked_path(
    path: &str,
    mode: &str,
    recursive: bool,
) -> Result<(), FileRefusal> {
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

pub(crate) fn parse_grant_mode(mode: &str) -> Result<GrantMode, FileRefusal> {
    match mode {
        "read" => Ok(GrantMode::Read),
        "readwrite" => Ok(GrantMode::ReadWrite),
        other => Err(FileRefusal::UnknownGrantMode {
            mode: other.to_string(),
        }),
    }
}
