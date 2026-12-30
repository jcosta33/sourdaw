use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;

use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::SavedPcmError;

fn private_file() -> io::Result<File> {
    let path: PathBuf = std::env::temp_dir().join(format!("sourdaw-pcm-{}", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
        let file = options.open(&path)?;
        std::fs::remove_file(&path)?;
        Ok(file)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const GENERIC_READ: u32 = 0x8000_0000;
        const GENERIC_WRITE: u32 = 0x4000_0000;
        const DELETE: u32 = 0x0001_0000;
        const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;

        // FILE_FLAG_DELETE_ON_CLOSE requires DELETE in the desired access;
        // std's read+write access mode does not include it.
        options
            .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE)
            .share_mode(0)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE);
        options.open(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "private snapshots unavailable",
        ))
    }
}

pub(super) fn snapshot(
    mut input: File,
    expected: [u8; 32],
    bytes: u64,
    scratch: &mut [u8],
) -> Result<File, SavedPcmError> {
    let metadata = input.metadata()?;
    if !metadata.is_file() || metadata.len() != bytes {
        return Err(SavedPcmError::Length);
    }
    input.seek(SeekFrom::Start(0))?;
    let mut output = private_file()?;
    let mut digest = Sha256::new();
    let mut remaining = bytes;
    while remaining > 0 {
        let count = remaining.min(scratch.len() as u64) as usize;
        match input.read_exact(&mut scratch[..count]) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                return Err(SavedPcmError::Length)
            }
            Err(error) => return Err(error.into()),
        }
        digest.update(&scratch[..count]);
        output.write_all(&scratch[..count])?;
        remaining -= count as u64;
    }
    let mut trailing = [0u8; 1];
    let trailing_bytes = loop {
        match input.read(&mut trailing) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            result => break result?,
        }
    };
    if trailing_bytes != 0 || input.metadata()?.len() != bytes {
        return Err(SavedPcmError::Length);
    }
    if digest.finalize().as_slice() != expected {
        return Err(SavedPcmError::Identity);
    }
    Ok(output)
}
