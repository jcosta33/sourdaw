//! The native file commands, and the grants that bound them.
//!
//! Every path the renderer names is resolved here and checked against a root
//! before any I/O happens. Two kinds of root exist and they are not
//! interchangeable: the built-in ones the application owns outright
//! ([`paths::built_in_roots`]), and the individual paths a user picked in a native
//! dialog, held in [`grant_registry`]. Nothing else is reachable, whatever the
//! renderer sends.

pub mod grant_registry;
mod refusals;

#[cfg(any(feature = "napi-addon", test))]
mod export_manifest;
#[cfg(any(feature = "napi-addon", test))]
mod export_registry;
mod granting;
mod io;
mod paths;

pub use self::granting::grant_path;
pub use self::io::{
    list_directory, read_audio_file, read_file_bytes, write_audio_file, write_file_bytes,
    AudioFileInfo, DirectoryEntry,
};
pub use self::refusals::FileRefusal;

pub(crate) use self::io::{ensure_parent_directory, replace_file_atomically, write_wav_atomically};
#[cfg(any(feature = "napi-addon", not(test)))]
pub(crate) use self::paths::ensure_private_state_directory;
pub(crate) use self::paths::{
    built_in_roots, canonicalize_through_missing_tail, ensure_file_ipc_size, ipc_temp_dir,
    private_state_directory, require_extension, resolve_existing_file_path,
    resolve_writable_file_path, APP_DIR_NAME,
};
pub(crate) use self::refusals::{AtomicWriteError, WavWriteError};

#[cfg(any(feature = "napi-addon", test))]
pub(crate) use self::export_registry::ExportFileRegistry;

#[cfg(test)]
pub(crate) use self::{export_manifest::*, export_registry::*, io::*, paths::*};

#[cfg(any(feature = "napi-addon", test))]
use refusals::ExportFileError;

#[cfg(test)]
use grant_registry::{FileGrant, GrantMode};

#[cfg(test)]
mod tests;
