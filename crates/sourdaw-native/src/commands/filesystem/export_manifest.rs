#[cfg(any(feature = "napi-addon", test))]
use super::paths::{native_stage_path, open_stage_no_follow};
#[cfg(any(feature = "napi-addon", test))]
use super::refusals::ExportFileError;
use serde::{Deserialize, Serialize};
#[cfg(any(feature = "napi-addon", test))]
use std::path::{Path, PathBuf};

#[cfg(any(feature = "napi-addon", test))]
pub(crate) const MAX_EXPORT_CHUNK_BYTES: usize = 1024 * 1024;
#[cfg(any(feature = "napi-addon", test))]
pub(crate) const MAX_EXPORT_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;
#[cfg(any(feature = "napi-addon", test))]
pub(crate) const EXPORT_MANIFEST_VERSION: u32 = 2;

#[cfg(any(feature = "napi-addon", test))]
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ExportTempRecord {
    pub(crate) token: String,
    pub(crate) target: PathBuf,
    pub(crate) temp: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) identity: Option<ExportFileIdentity>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "platform", deny_unknown_fields)]
pub(crate) enum ExportFileObjectId {
    Unix { device: u64, inode: u64 },
    Windows { volume: u64, file_id: [u8; 16] },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ExportFileCreationTime {
    pub(crate) seconds: u64,
    pub(crate) nanos: u32,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ExportFileIdentity {
    pub(crate) object: ExportFileObjectId,
    pub(crate) created: Option<ExportFileCreationTime>,
}

#[derive(Debug)]
pub(crate) enum LiveFileIdentityError {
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

pub(crate) fn same_live_object(actual: &ExportFileIdentity, expected: &ExportFileIdentity) -> bool {
    actual.object == expected.object
}

pub(crate) fn live_file_identity(
    file: &std::fs::File,
) -> Result<ExportFileIdentity, LiveFileIdentityError> {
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
pub(crate) fn live_file_object_id(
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
pub(crate) fn live_file_object_id(
    file: &std::fs::File,
    metadata: &std::fs::Metadata,
) -> Result<ExportFileObjectId, LiveFileIdentityError> {
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct FileIdInfo {
        pub(crate) volume: u64,
        pub(crate) file_id: [u8; 16],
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
pub(crate) fn live_file_object_id(
    _file: &std::fs::File,
    _metadata: &std::fs::Metadata,
) -> Result<ExportFileObjectId, LiveFileIdentityError> {
    Err(LiveFileIdentityError::IdentityUnavailable)
}

#[cfg(any(feature = "napi-addon", test))]
pub(crate) fn export_file_identity(
    file: &std::fs::File,
) -> Result<ExportFileIdentity, ExportFileError> {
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
pub(crate) struct ExportManifest {
    pub(crate) version: u32,
    pub(crate) records: Vec<ExportTempRecord>,
    pub(crate) authentication: String,
}

#[cfg(any(feature = "napi-addon", test))]
pub(crate) fn export_manifest_mac(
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
pub(crate) fn refuse_export_symlink(path: &Path) -> Result<(), ExportFileError> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(ExportFileError::StateIsSymlink),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(ExportFileError::StateUninspectable(error)),
    }
}

#[cfg(any(feature = "napi-addon", test))]
pub(crate) fn validate_export_temp(record: &ExportTempRecord) -> Result<(), ExportFileError> {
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
pub(crate) fn verified_export_temp(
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
