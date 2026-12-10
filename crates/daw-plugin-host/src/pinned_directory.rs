//! A directory the plugin walk holds open, reached without following any link.
//!
//! Authorization decides on a path; a walk that then reopens that path by name
//! at every step resolves it again, and a component swapped for a link in
//! between is followed. The walk instead opens the authorized root once,
//! refusing a link at every component, lists entries from the open directory
//! itself, and descends only through children opened relative to it. Nothing
//! below the root is ever resolved by name again, so a swap after the root is
//! open changes nothing the walk reaches.
//!
//! The candidate paths the walk reports are still names: the scan helper opens
//! a plugin by path, because the formats' loaders take one.

use std::ffi::OsString;
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

/// Why a directory could not be pinned.
#[derive(Debug)]
pub enum PinRefusal {
    /// A component of the path, or the directory itself, is a link.
    Link,
    /// The path names something that is not a directory.
    NotADirectory,
    /// Nothing exists at the path.
    NotFound,
    /// The directory opened is not the one the path named when the decision
    /// was made: a component above it resolved somewhere else.
    Moved,
    /// The path is not absolute, or holds a `.` or `..` component.
    NotCanonical,
    Io(io::Error),
}

impl fmt::Display for PinRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Link => f.write_str("a path component is a link"),
            Self::NotADirectory => f.write_str("not a directory"),
            Self::NotFound => f.write_str("not found"),
            Self::Moved => f.write_str("it no longer resolves to the authorized folder"),
            Self::NotCanonical => f.write_str("not a canonical absolute path"),
            Self::Io(error) => error.fmt(f),
        }
    }
}

/// What a directory entry is, read without following it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    Directory,
    Link,
    Other,
}

/// One entry of a pinned directory.
#[derive(Debug)]
pub struct PinnedEntry {
    pub name: OsString,
    /// The entry's kind, or why it could not be read.
    pub kind: io::Result<EntryKind>,
    #[cfg(windows)]
    file_id: [u8; 16],
}

/// A directory held open for the walk.
#[derive(Debug)]
pub struct PinnedDirectory {
    path: PathBuf,
    #[cfg(unix)]
    handle: std::os::fd::OwnedFd,
    #[cfg(windows)]
    handle: std::os::windows::io::OwnedHandle,
}

impl PinnedDirectory {
    /// The path the directory was reached by, for naming what is under it.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(unix)]
mod platform {
    use super::{EntryKind, PinRefusal, PinnedDirectory, PinnedEntry};
    use std::ffi::{CStr, CString, OsStr};
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Component, Path};

    const DIRECTORY_FLAGS: libc::c_int =
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;

    impl PinnedDirectory {
        /// Open `path` one component at a time from `/`, each relative to the
        /// last and none followed if it is a link.
        pub fn open(path: &Path) -> Result<Self, PinRefusal> {
            let mut components = path.components();
            if components.next() != Some(Component::RootDir) {
                return Err(PinRefusal::NotCanonical);
            }
            let mut handle = open_filesystem_root()?;
            for component in components {
                let Component::Normal(name) = component else {
                    return Err(PinRefusal::NotCanonical);
                };
                handle = open_directory_at(&handle, name)?;
            }
            Ok(Self {
                path: path.to_path_buf(),
                handle,
            })
        }

        /// Every entry except `.` and `..`, listed from the open directory.
        pub fn entries(&self) -> io::Result<Vec<PinnedEntry>> {
            let stream = DirectoryStream::open(&self.handle)?;
            let mut entries = Vec::new();
            while let Some(name) = stream.next_name()? {
                if name.as_bytes() == b"." || name.as_bytes() == b".." {
                    continue;
                }
                let kind = entry_kind_at(&self.handle, &name);
                entries.push(PinnedEntry {
                    name: OsStr::from_bytes(name.as_bytes()).to_os_string(),
                    kind,
                });
            }
            Ok(entries)
        }

        /// Open a directory entry relative to this directory, refusing a link.
        pub fn open_child(&self, entry: &PinnedEntry) -> Result<Self, PinRefusal> {
            Ok(Self {
                path: self.path.join(&entry.name),
                handle: open_directory_at(&self.handle, &entry.name)?,
            })
        }
    }

    fn open_filesystem_root() -> Result<OwnedFd, PinRefusal> {
        // SAFETY: the path is a NUL-terminated literal and the flags open no
        // file for writing.
        let fd = unsafe { libc::open(c"/".as_ptr(), DIRECTORY_FLAGS) };
        owned_fd(fd).map_err(PinRefusal::Io)
    }

    fn open_directory_at(parent: &OwnedFd, name: &OsStr) -> Result<OwnedFd, PinRefusal> {
        let name = c_name(name).map_err(PinRefusal::Io)?;
        // SAFETY: `parent` is an open descriptor this process owns and `name`
        // is NUL-terminated.
        let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), DIRECTORY_FLAGS) };
        owned_fd(fd).map_err(|error| refusal_for(parent, &name, error))
    }

    /// `O_NOFOLLOW` reports a link as `ELOOP`, but a link refused by
    /// `O_DIRECTORY` first is `ENOTDIR`, so that one is looked at again.
    fn refusal_for(parent: &OwnedFd, name: &CStr, error: io::Error) -> PinRefusal {
        match error.raw_os_error() {
            Some(libc::ELOOP) => PinRefusal::Link,
            Some(libc::ENOENT) => PinRefusal::NotFound,
            Some(libc::ENOTDIR) => match entry_kind_at(parent, name) {
                Ok(EntryKind::Link) => PinRefusal::Link,
                _ => PinRefusal::NotADirectory,
            },
            _ => PinRefusal::Io(error),
        }
    }

    fn entry_kind_at(parent: &OwnedFd, name: &CStr) -> io::Result<EntryKind> {
        // SAFETY: an all-zero `stat` is a valid value for the call to fill.
        let mut status: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: `parent` is open, `name` is NUL-terminated and `status` is
        // a writable `stat`.
        let result = unsafe {
            libc::fstatat(
                parent.as_raw_fd(),
                name.as_ptr(),
                &mut status,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(match status.st_mode & libc::S_IFMT {
            libc::S_IFLNK => EntryKind::Link,
            libc::S_IFDIR => EntryKind::Directory,
            _ => EntryKind::Other,
        })
    }

    fn c_name(name: &OsStr) -> io::Result<CString> {
        CString::new(name.as_bytes()).map_err(|_| io::ErrorKind::InvalidInput.into())
    }

    fn owned_fd(fd: libc::c_int) -> io::Result<OwnedFd> {
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `fd` was just returned open by the OS and nothing else owns it.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    /// A `readdir` stream over a duplicate of a pinned descriptor, closed on
    /// drop. The duplicate shares the original's offset, so it is rewound.
    struct DirectoryStream(std::ptr::NonNull<libc::DIR>);

    impl DirectoryStream {
        fn open(directory: &OwnedFd) -> io::Result<Self> {
            let duplicate = directory.try_clone()?.into_raw_fd();
            // SAFETY: `duplicate` is open and owned here; `fdopendir` takes
            // ownership of it on success.
            let stream = unsafe { libc::fdopendir(duplicate) };
            let Some(stream) = std::ptr::NonNull::new(stream) else {
                let error = io::Error::last_os_error();
                // SAFETY: on failure the descriptor is still ours to close.
                drop(unsafe { OwnedFd::from_raw_fd(duplicate) });
                return Err(error);
            };
            // SAFETY: `stream` is the open stream just created.
            unsafe { libc::rewinddir(stream.as_ptr()) };
            Ok(Self(stream))
        }

        fn next_name(&self) -> io::Result<Option<CString>> {
            clear_errno();
            // SAFETY: the stream is open until drop.
            let entry = unsafe { libc::readdir(self.0.as_ptr()) };
            if entry.is_null() {
                let error = io::Error::last_os_error();
                return match error.raw_os_error() {
                    Some(0) => Ok(None),
                    _ => Err(error),
                };
            }
            // SAFETY: a non-null `readdir` result points at an entry whose
            // `d_name` is NUL-terminated and valid until the next call.
            let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
            Ok(Some(name.to_owned()))
        }
    }

    impl Drop for DirectoryStream {
        fn drop(&mut self) {
            // SAFETY: the stream is open and closed exactly once, here.
            unsafe { libc::closedir(self.0.as_ptr()) };
        }
    }

    /// `readdir` signals its end and its failure both with null, told apart
    /// only by `errno`, so `errno` is cleared before each call.
    fn clear_errno() {
        // SAFETY: the location is this thread's own `errno`.
        unsafe { *errno_location() = 0 };
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn errno_location() -> *mut libc::c_int {
        // SAFETY: always valid for the calling thread.
        unsafe { libc::__errno_location() }
    }

    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    fn errno_location() -> *mut libc::c_int {
        // SAFETY: always valid for the calling thread.
        unsafe { libc::__error() }
    }
}

#[cfg(windows)]
mod platform {
    use super::{EntryKind, PinRefusal, PinnedDirectory, PinnedEntry};
    use std::ffi::OsString;
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::path::Path;

    const FILE_LIST_DIRECTORY: u32 = 0x0001;
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    /// Synchronous listing on the handle needs it.
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const DIRECTORY_ACCESS: u32 = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
    const FILE_SHARE_ALL: u32 = 0x1 | 0x2 | 0x4;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    /// A reparse tag with this bit names another file: symlinks, junctions
    /// and mount points. Other reparse points (cloud placeholders,
    /// deduplicated files) are the file itself.
    const NAME_SURROGATE_BIT: u32 = 0x2000_0000;
    const FILE_ID_EXTD_DIRECTORY_INFO: i32 = 19;
    const FILE_ID_EXTD_DIRECTORY_RESTART_INFO: i32 = 20;
    const EXTENDED_FILE_ID_TYPE: i32 = 2;
    const VOLUME_NAME_DOS: u32 = 0;
    const ERROR_NO_MORE_FILES: i32 = 18;
    const LISTING_BUFFER_WORDS: usize = 8 * 1024;

    /// `FILE_ID_EXTD_DIR_INFO`, one record of a by-handle directory listing.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct FileIdExtdDirInfo {
        next_entry_offset: u32,
        file_index: u32,
        creation_time: i64,
        last_access_time: i64,
        last_write_time: i64,
        change_time: i64,
        end_of_file: i64,
        allocation_size: i64,
        file_attributes: u32,
        file_name_length: u32,
        ea_size: u32,
        reparse_point_tag: u32,
        file_id: [u8; 16],
        file_name: [u16; 1],
    }

    /// `FILE_ID_DESCRIPTOR` with its union read as the 128-bit extended ID;
    /// the union's widest member is that ID, so the layout is the same.
    #[repr(C)]
    struct FileIdDescriptor {
        size: u32,
        kind: i32,
        extended_file_id: [u8; 16],
    }

    // The three calls the standard library does not expose. Declared here
    // rather than through the `windows` bindings, which this crate does not
    // depend on.
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            file: RawHandle,
            information_class: i32,
            information: *mut std::ffi::c_void,
            buffer_size: u32,
        ) -> i32;
        fn GetFinalPathNameByHandleW(
            file: RawHandle,
            path: *mut u16,
            path_length: u32,
            flags: u32,
        ) -> u32;
        fn OpenFileById(
            volume_hint: RawHandle,
            file_id: *const FileIdDescriptor,
            desired_access: u32,
            share_mode: u32,
            security_attributes: *const std::ffi::c_void,
            flags_and_attributes: u32,
        ) -> RawHandle;
    }

    impl PinnedDirectory {
        /// Open `path` without following its last component, then confirm the
        /// directory opened is the one `path` names: a link anywhere above it
        /// would make the handle's own final path differ.
        pub fn open(path: &Path) -> Result<Self, PinRefusal> {
            if !path.is_absolute() {
                return Err(PinRefusal::NotCanonical);
            }
            let file = OpenOptions::new()
                .access_mode(DIRECTORY_ACCESS)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)
                .map_err(|error| match error.kind() {
                    io::ErrorKind::NotFound => PinRefusal::NotFound,
                    _ => PinRefusal::Io(error),
                })?;
            check_is_plain_directory(&file)?;
            if final_path(&file).map_err(PinRefusal::Io)? != path.as_os_str() {
                return Err(PinRefusal::Moved);
            }
            Ok(Self {
                path: path.to_path_buf(),
                handle: OwnedHandle::from(file),
            })
        }

        /// Every entry except `.` and `..`, listed from the open handle.
        pub fn entries(&self) -> io::Result<Vec<PinnedEntry>> {
            let mut buffer = vec![0u64; LISTING_BUFFER_WORDS];
            let buffer_bytes = u32::try_from(std::mem::size_of_val(buffer.as_slice()))
                .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
            let mut entries = Vec::new();
            let mut class = FILE_ID_EXTD_DIRECTORY_RESTART_INFO;
            loop {
                // SAFETY: the handle is open for listing and the buffer is
                // writable for `buffer_bytes`, 8-byte aligned as records are.
                let listed = unsafe {
                    GetFileInformationByHandleEx(
                        self.handle.as_raw_handle(),
                        class,
                        buffer.as_mut_ptr().cast(),
                        buffer_bytes,
                    )
                };
                if listed == 0 {
                    let error = io::Error::last_os_error();
                    if error.raw_os_error() == Some(ERROR_NO_MORE_FILES) {
                        return Ok(entries);
                    }
                    return Err(error);
                }
                read_records(&buffer, &mut entries)?;
                class = FILE_ID_EXTD_DIRECTORY_INFO;
            }
        }

        /// Open a listed entry by its file ID on this volume, so no name is
        /// resolved; a link is refused rather than followed.
        pub fn open_child(&self, entry: &PinnedEntry) -> Result<Self, PinRefusal> {
            let descriptor = FileIdDescriptor {
                size: std::mem::size_of::<FileIdDescriptor>() as u32,
                kind: EXTENDED_FILE_ID_TYPE,
                extended_file_id: entry.file_id,
            };
            // SAFETY: the hint handle is open on the volume the ID belongs to
            // and the descriptor is fully initialized.
            let handle = unsafe {
                OpenFileById(
                    self.handle.as_raw_handle(),
                    &descriptor,
                    DIRECTORY_ACCESS,
                    FILE_SHARE_ALL,
                    std::ptr::null(),
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                )
            };
            if handle.is_null() || handle as isize == -1 {
                return Err(PinRefusal::Io(io::Error::last_os_error()));
            }
            // SAFETY: the handle was just opened and nothing else owns it.
            let file = File::from(unsafe { OwnedHandle::from_raw_handle(handle) });
            check_is_plain_directory(&file)?;
            Ok(Self {
                path: self.path.join(&entry.name),
                handle: OwnedHandle::from(file),
            })
        }
    }

    fn check_is_plain_directory(file: &File) -> Result<(), PinRefusal> {
        let metadata = file.metadata().map_err(PinRefusal::Io)?;
        if metadata.file_type().is_symlink() {
            return Err(PinRefusal::Link);
        }
        if !metadata.is_dir() {
            return Err(PinRefusal::NotADirectory);
        }
        Ok(())
    }

    /// The handle's path in the form `fs::canonicalize` produces.
    fn final_path(file: &File) -> io::Result<OsString> {
        let mut buffer = vec![0u16; 512];
        loop {
            let capacity = u32::try_from(buffer.len())
                .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
            // SAFETY: the handle is open and the buffer is writable for
            // `capacity` UTF-16 units.
            let length = unsafe {
                GetFinalPathNameByHandleW(
                    file.as_raw_handle(),
                    buffer.as_mut_ptr(),
                    capacity,
                    VOLUME_NAME_DOS,
                )
            } as usize;
            if length == 0 {
                return Err(io::Error::last_os_error());
            }
            if length < buffer.len() {
                return Ok(OsString::from_wide(&buffer[..length]));
            }
            buffer.resize(length + 1, 0);
        }
    }

    /// Append each record in one listing buffer, refusing a record chain that
    /// would run past the buffer.
    fn read_records(buffer: &[u64], entries: &mut Vec<PinnedEntry>) -> io::Result<()> {
        // SAFETY: the bytes are the buffer's own initialized `u64`s.
        let bytes = unsafe {
            std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), std::mem::size_of_val(buffer))
        };
        let name_offset = std::mem::offset_of!(FileIdExtdDirInfo, file_name);
        let mut offset = 0usize;
        loop {
            let header = bytes
                .get(offset..offset + std::mem::size_of::<FileIdExtdDirInfo>())
                .ok_or_else(malformed_listing)?;
            // SAFETY: `header` holds exactly one record's bytes, and the read
            // assumes no alignment.
            let record = unsafe { header.as_ptr().cast::<FileIdExtdDirInfo>().read_unaligned() };
            let name_start = offset + name_offset;
            let name_units: Vec<u16> = bytes
                .get(name_start..name_start + record.file_name_length as usize)
                .ok_or_else(malformed_listing)?
                .as_chunks::<2>()
                .0
                .iter()
                .map(|unit| u16::from_ne_bytes(*unit))
                .collect();
            let name = OsString::from_wide(&name_units);
            if name != "." && name != ".." {
                entries.push(PinnedEntry {
                    name,
                    kind: Ok(record_kind(&record)),
                    file_id: record.file_id,
                });
            }
            if record.next_entry_offset == 0 {
                return Ok(());
            }
            offset += record.next_entry_offset as usize;
        }
    }

    fn record_kind(record: &FileIdExtdDirInfo) -> EntryKind {
        if record.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            && record.reparse_point_tag & NAME_SURROGATE_BIT != 0
        {
            return EntryKind::Link;
        }
        if record.file_attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
            return EntryKind::Directory;
        }
        EntryKind::Other
    }

    fn malformed_listing() -> io::Error {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "directory listing record runs past its buffer",
        )
    }
}
